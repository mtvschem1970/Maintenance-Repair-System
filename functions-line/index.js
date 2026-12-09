'use strict';
// แจ้งเตือนใบแจ้งซ่อมใหม่เข้า LINE กลุ่ม ผ่าน LINE Messaging API
// ความลับทั้งหมดเก็บใน Secret Manager (firebase functions:secrets:set ...) ไม่เก็บในโค้ด
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const { shouldNotify, buildMessages, validSignature, replyForEvent } = require('./message');

// ฐานข้อมูลอยู่ asia-southeast3 (กรุงเทพฯ) ซึ่งยังไม่รองรับ Firestore trigger
// จึงให้หน้าเว็บเรียก Function หลังสร้างใบงาน (ส่งทันที) และมีตัวตรวจทุก 2 นาทีเก็บใบที่หลุด
// (เช่นเครื่องที่เปิดเว็บรุ่นเก่าค้างไว้) ทั้งสองทางกันส่งซ้ำด้วย _lineNotified/{jobId}
const REGION = 'asia-southeast1';
const MAX_AGE_MS = 30 * 60 * 1000;

initializeApp();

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

// ส่งใบงานเข้า LINE ครั้งเดียวต่อใบ คืนค่า 'sent' | 'duplicate'
async function sendJob(db, jobId, job, by) {
  const marker = db.collection('_lineNotified').doc(jobId);
  try {
    await marker.create({ by, at: FieldValue.serverTimestamp() });
  } catch (err) {
    if (err.code === 6) return 'duplicate'; // ALREADY_EXISTS
    throw err;
  }
  const token = LINE_CHANNEL_ACCESS_TOKEN.value().trim();
  const to = LINE_TARGET_ID.value().trim();
  try {
    try {
      await lineApi('push', token, { to, messages: buildMessages(job, jobId) });
    } catch (err) {
      // ถ้ารูปมีปัญหา (LINE ตอบ 400) ลองส่งเฉพาะข้อความอีกครั้ง
      if (err.status !== 400 || buildMessages(job, jobId).length < 2) throw err;
      logger.warn('ส่งพร้อมรูปไม่สำเร็จ ส่งเฉพาะข้อความแทน', { jobId, error: err.message });
      await lineApi('push', token, { to, messages: buildMessages(job, jobId, false) });
    }
  } catch (err) {
    logger.error('ส่ง LINE ไม่สำเร็จ', { jobId, by, error: err.message });
    await marker.delete().catch(() => {});
    throw err;
  }
  logger.info('ส่งแจ้งเตือน LINE แล้ว', { jobId, by });
  return 'sent';
}

const isFresh = (job) => Date.now() - Date.parse((job && job.requestDate) || '') < MAX_AGE_MS;

// หน้าเว็บเรียกทันทีหลังแจ้งซ่อม
exports.lineNotifyNewJob = onCall(
  { region: REGION, secrets: [LINE_CHANNEL_ACCESS_TOKEN, LINE_TARGET_ID], maxInstances: 2 },
  async (request) => {
    const uid = request.auth && request.auth.uid;
    const jobId = String((request.data && request.data.jobId) || '');
    if (!uid) throw new HttpsError('unauthenticated', 'กรุณาเข้าสู่ระบบ');
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(jobId)) throw new HttpsError('invalid-argument', 'เลขใบงานไม่ถูกต้อง');
    const db = getFirestore();
    const job = (await db.collection('repairJobs').doc(jobId).get()).data();
    // ส่งได้เฉพาะคนที่สร้างใบงานนั้นเอง ใบงานยังใหม่ และส่งได้ครั้งเดียวต่อใบ
    if (!shouldNotify(job) || job.requesterUid !== uid) throw new HttpsError('permission-denied', 'ไม่มีสิทธิ์');
    if (!isFresh(job)) return { sent: false, reason: 'old' };
    try {
      const result = await sendJob(db, jobId, job, 'web');
      return result === 'sent' ? { sent: true } : { sent: false, reason: result };
    } catch (err) {
      throw new HttpsError('internal', 'ส่ง LINE ไม่สำเร็จ');
    }
  }
);

// ตัวตรวจทุก 2 นาที: ส่งใบงานใหม่ (ไม่เกิน 30 นาที) ที่ยังไม่ได้แจ้ง
exports.lineNotifySweep = onSchedule(
  { region: REGION, schedule: 'every 2 minutes', timeZone: 'Asia/Bangkok',
    secrets: [LINE_CHANNEL_ACCESS_TOKEN, LINE_TARGET_ID], maxInstances: 1, retryCount: 0 },
  async () => {
    const db = getFirestore();
    const since = new Date(Date.now() - MAX_AGE_MS).toISOString();
    const snap = await db.collection('repairJobs').where('requestDate', '>=', since).limit(50).get();
    for (const doc of snap.docs) {
      const job = doc.data();
      if (!shouldNotify(job) || !isFresh(job)) continue;
      try { await sendJob(db, doc.id, job, 'sweep'); }
      catch (err) { /* logged in sendJob; ลองใหม่รอบหน้า */ }
    }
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
