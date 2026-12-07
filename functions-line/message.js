'use strict';
// สร้างข้อความ LINE จากใบแจ้งซ่อม แยกจาก index.js เพื่อทดสอบได้โดยไม่ต้องใช้ Firebase
const crypto = require('node:crypto');

const SITE_URL = 'https://mtvschem1970.github.io/Maintenance-Repair-System/';
const URGENCY = { High: 'ด่วนมาก', Medium: 'ด่วน', Low: 'ปกติ' };

function clip(value, max) {
  const text = String(value == null ? '' : value).trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function bangkokTime(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('th-TH', {
    timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', year: '2-digit',
    hour: '2-digit', minute: '2-digit'
  }).format(date) + ' น.';
}

// ใบงานที่ผู้แจ้งส่งจากหน้าแจ้งซ่อมมี requesterUid เสมอ
// ใบงานที่ Admin นำเข้าจาก Excel ไม่มี จึงไม่แจ้งเตือน (กันข้อความท่วมกลุ่ม)
function shouldNotify(job) {
  return !!(job && job.requesterUid);
}

function buildText(job, jobId) {
  const urgency = URGENCY[job.urgency] || 'ปกติ';
  const head = job.urgency === 'High' ? '[ด่วนมาก] ใบแจ้งซ่อมใหม่'
    : job.urgency === 'Medium' ? '[ด่วน] ใบแจ้งซ่อมใหม่' : 'ใบแจ้งซ่อมใหม่';
  const equipment = [clip(job.equipmentLocation, 150), job.equipId ? `(รหัส ${clip(job.equipId, 50)})` : '']
    .filter(Boolean).join(' ');
  const requester = [clip(job.requesterName, 80), clip(job.positionDept, 80)].filter(Boolean).join(' / ');
  const lines = [
    head,
    `เลขที่: ${job.jobID || jobId}`,
    `ผู้แจ้ง: ${requester || '-'}`,
    job.phoneNumber ? `โทร: ${clip(job.phoneNumber, 30)}` : '',
    `อุปกรณ์/สถานที่: ${equipment || '-'}`,
    `อาการ: ${clip(job.problemDetails, 500) || '-'}`,
    `ความเร่งด่วน: ${urgency}`,
    job.urgency === 'High' && job.urgencyReason ? `เหตุผลที่ด่วนมาก: ${clip(job.urgencyReason, 300)}` : '',
    `เวลาแจ้ง: ${bangkokTime(job.requestDate)}`,
    Array.isArray(job.beforePhotos) && job.beforePhotos.length > 1 ? `รูปประกอบ: ${job.beforePhotos.length} รูป` : '',
    '',
    `ดูรายละเอียด: ${SITE_URL}`
  ];
  return lines.filter((line, i) => line !== '' || i === lines.length - 2).join('\n');
}

function firstPhoto(job) {
  const url = (Array.isArray(job.beforePhotos) && job.beforePhotos[0]) || job.imageBefore || '';
  return /^https:\/\//.test(url) ? url : '';
}

// ข้อความที่จะส่ง: ข้อความรายละเอียด + รูปแรก (ถ้ามี)
// การ push 1 ครั้งนับโควตาตามจำนวนคนในกลุ่ม ไม่ว่าจะมีกี่ข้อความย่อย จึงแนบรูปได้โดยไม่เสียเพิ่ม
function buildMessages(job, jobId, withPhoto = true) {
  const messages = [{ type: 'text', text: buildText(job, jobId) }];
  const photo = withPhoto ? firstPhoto(job) : '';
  if (photo) messages.push({ type: 'image', originalContentUrl: photo, previewImageUrl: photo });
  return messages;
}

// ตรวจลายเซ็น X-Line-Signature (HMAC-SHA256 ของ body ดิบ ด้วย Channel secret)
function validSignature(rawBody, signature, channelSecret) {
  if (!rawBody || !signature || !channelSecret) return false;
  const expected = crypto.createHmac('sha256', channelSecret).update(rawBody).digest();
  let given;
  try { given = Buffer.from(String(signature), 'base64'); } catch { return false; }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const ID_COMMAND = /^(groupid|group id|ไอดีกลุ่ม|id กลุ่ม)$/i;

// คืนข้อความตอบกลับเมื่อบอทถูกเชิญเข้ากลุ่ม หรือมีคนพิมพ์ "groupid" ในกลุ่ม
function replyForEvent(event) {
  const source = event && event.source || {};
  const id = source.groupId || source.roomId || source.userId;
  if (!id || !event.replyToken) return null;
  const isJoin = event.type === 'join';
  const isAsk = event.type === 'message' && event.message && event.message.type === 'text'
    && ID_COMMAND.test(String(event.message.text || '').trim());
  if (!isJoin && !isAsk) return null;
  const kind = source.groupId ? 'กลุ่ม' : source.roomId ? 'ห้องแชต' : 'ผู้ใช้';
  return {
    replyToken: event.replyToken,
    messages: [{ type: 'text', text: `ID ของ${kind}นี้คือ\n${id}\n\nนำค่านี้ไปตั้งเป็น LINE_TARGET_ID เพื่อรับแจ้งเตือนใบแจ้งซ่อมใหม่` }]
  };
}

module.exports = { SITE_URL, shouldNotify, buildText, buildMessages, validSignature, replyForEvent };
