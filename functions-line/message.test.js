'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const m = require('./message');

const job = {
  jobID: 'MTN-2026-0150', requesterUid: 'anon1', requesterName: 'สมชาย ใจดี', positionDept: 'ช่างเทคนิค / ผลิต',
  phoneNumber: '0812345678', equipId: 'EQ-001', equipmentLocation: 'เครื่องปั๊มน้ำ อาคาร 2', problemDetails: 'มอเตอร์ไม่หมุน มีเสียงดัง',
  urgency: 'High', urgencyReason: 'ไลน์ผลิตหยุด', requestDate: '2026-12-07T03:15:00.000Z',
  beforePhotos: ['https://firebasestorage.googleapis.com/a.jpg', 'https://firebasestorage.googleapis.com/b.jpg']
};

test('only requester-submitted jobs notify', () => {
  assert.equal(m.shouldNotify(job), true);
  assert.equal(m.shouldNotify({ ...job, requesterUid: undefined }), false);
  assert.equal(m.shouldNotify(undefined), false);
});

test('text has all key fields', () => {
  const t = m.buildText(job, 'x');
  console.log(t);
  for (const s of ['[ด่วนมาก]', 'MTN-2026-0150', 'สมชาย ใจดี (ช่างเทคนิค / ผลิต)', 'โทร 0812345678', 'รหัส EQ-001', 'มอเตอร์ไม่หมุน', 'ความเร่งด่วน\n🔴 ด่วนมาก\nเหตุผล: ไลน์ผลิตหยุด', '🔴 [ด่วนมาก] ใบแจ้งซ่อมใหม่', '10:15', m.SITE_URL, 'รูปประกอบ 2 รูป'])
    assert.ok(t.includes(s), s);
  assert.ok(t.includes('\n\nอาการที่พบ\nมอเตอร์'));
});

test('normal urgency hides reason and empty lines', () => {
  const t = m.buildText({ ...job, urgency: 'Low', urgencyReason: 'x', phoneNumber: '', beforePhotos: [] }, 'x');
  assert.ok(!t.includes('เหตุผล'));
  assert.ok(!t.includes('โทร'));
  assert.ok(t.startsWith('🟢 [ปกติ] ใบแจ้งซ่อมใหม่\n'));
  assert.ok(m.buildText({ ...job, urgency: 'Medium' }, 'x').startsWith('🟡 [ด่วน] ใบแจ้งซ่อมใหม่\n'));
  assert.ok(!t.includes('\n\n\n'));
  assert.ok(m.buildText({ ...job, urgencyReason: '' }, 'x').includes('เหตุผล: -'));
});

test('photo message attached only for https', () => {
  assert.equal(m.buildMessages(job, 'x').length, 2);
  assert.equal(m.buildMessages(job, 'x', false).length, 1);
  assert.equal(m.buildMessages({ ...job, beforePhotos: [], imageBefore: 'data:x' }, 'x').length, 1);
});

test('long problem text is clipped', () => {
  const t = m.buildText({ ...job, problemDetails: 'ก'.repeat(3000) }, 'x');
  assert.ok(t.length < 1500);
});

test('signature check', () => {
  const body = Buffer.from('{"events":[]}');
  const sig = crypto.createHmac('sha256', 'sec').update(body).digest('base64');
  assert.equal(m.validSignature(body, sig, 'sec'), true);
  assert.equal(m.validSignature(body, sig, 'other'), false);
  assert.equal(m.validSignature(body, '', 'sec'), false);
  assert.equal(m.validSignature(body, 'abc', 'sec'), false);
});

test('webhook replies group id on join and on "groupid"', () => {
  const src = { type: 'group', groupId: 'Cabc123' };
  assert.ok(m.replyForEvent({ type: 'join', replyToken: 'r', source: src }).messages[0].text.includes('Cabc123'));
  assert.ok(m.replyForEvent({ type: 'message', replyToken: 'r', source: src, message: { type: 'text', text: ' GroupID ' } }));
  assert.equal(m.replyForEvent({ type: 'message', replyToken: 'r', source: src, message: { type: 'text', text: 'สวัสดี' } }), null);
});
