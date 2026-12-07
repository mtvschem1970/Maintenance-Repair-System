'use strict';
// แจ้งเตือนใบแจ้งซ่อมใหม่เข้า LINE กลุ่ม ผ่าน LINE Messaging API
// ความลับทั้งหมดเก็บใน Secret Manager (firebase functions:secrets:set ...) ไม่เก็บในโค้ด
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const { shouldNotify, buildMessages, validSignature, replyForEvent } = require('./message');

// ต้องตรงกับ location ของฐานข้อมูล Firestore (ดูได้ที่ Firebase Console > Firestore)
const REGION = 'asia-southeast1';

const LINE_CHANNEL_ACCESS_TOKEN = defineSecret('LINE_CHANNEL_ACCESS_TOKEN');
const LINE_CHANNEL_SECRET = defineSecret('LINE_CHANNEL_SECRET');
const LINE_TARGET_ID = defineSecret('LINE_TARGET_ID');

async function lineApi(path, token, body) {
  const res = await fetch('https://api.line.me/v2/bot/message/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const err = new Error(`LINE ${path} ${res.status}: ${detail.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
}

exports.notifyLineNewRepairJob = onDocumentCreated(
  {
    document: 'repairJobs/{jobId}',
    region: REGION,
    secrets: [LINE_CHANNEL_ACCESS_TOKEN, LINE_TARGET_ID],
    retry: false,
    maxInstances: 2
  },
  async (event) => {
    const job = event.data && event.data.data();
    const jobId = event.params.jobId;
    if (!shouldNotify(job)) {
      logger.info('ข้ามการแจ้งเตือน (ไม่ใช่ใบงานจากหน้าแจ้งซ่อม)', { jobId });
      return;
    }
    const token = LINE_CHANNEL_ACCESS_TOKEN.value().trim();
    const to = LINE_TARGET_ID.value().trim();
    try {
      await lineApi('push', token, { to, messages: buildMessages(job, jobId) });
    } catch (err) {
      // ถ้ารูปมีปัญหา (LINE ตอบ 400) ลองส่งเฉพาะข้อความอีกครั้ง
      if (err.status !== 400 || buildMessages(job, jobId).length < 2) throw err;
      logger.warn('ส่งพร้อมรูปไม่สำเร็จ ส่งเฉพาะข้อความแทน', { jobId, error: err.message });
      await lineApi('push', token, { to, messages: buildMessages(job, jobId, false) });
    }
    logger.info('ส่งแจ้งเตือน LINE แล้ว', { jobId });
  }
);

// Webhook ของบอท: ใช้หา Group ID (บอทตอบกลับเมื่อถูกเชิญเข้ากลุ่ม หรือมีคนพิมพ์ "groupid")
exports.lineWebhook = onRequest(
  { region: REGION, secrets: [LINE_CHANNEL_ACCESS_TOKEN, LINE_CHANNEL_SECRET], maxInstances: 2 },
  async (req, res) => {
    if (req.method !== 'POST') { res.status(200).send('ok'); return; }
    if (!validSignature(req.rawBody, req.get('x-line-signature'), LINE_CHANNEL_SECRET.value().trim())) {
      res.status(401).send('invalid signature');
      return;
    }
    const token = LINE_CHANNEL_ACCESS_TOKEN.value().trim();
    const events = (req.body && req.body.events) || [];
    for (const ev of events) {
      const reply = replyForEvent(ev);
      if (!reply) continue;
      try {
        await lineApi('reply', token, reply);
        logger.info('ตอบ ID ให้กลุ่มแล้ว', { source: ev.source });
      } catch (err) {
        logger.error('ตอบกลับ LINE ไม่สำเร็จ', { error: err.message });
      }
    }
    res.status(200).send('ok');
  }
);
