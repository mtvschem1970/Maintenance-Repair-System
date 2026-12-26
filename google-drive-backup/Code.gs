/**
 * ที่เก็บรูปสำรองใน Google Drive สำหรับระบบแจ้งซ่อม (Maintenance-Repair-System)
 *
 * Firebase Storage ยังเป็นที่เก็บรูปหลัก สคริปต์นี้ทำ 2 อย่าง
 *   1) เก็บสำเนารูปที่อยู่ใน Firebase ไว้ใน Drive ล่วงหน้า (โฟลเดอร์ "สำรองจาก Firebase")
 *      ถ้า Firebase เปิดรูปไม่ได้ หน้าเว็บจะดึงรูปจากที่นี่มาแสดงแทน
 *   2) รับรูปใหม่แทน Firebase ตอนที่ Firebase ไม่รับรูป (โฟลเดอร์ "รอย้ายกลับ Firebase")
 *      เมื่อ Firebase กลับมาปกติ หน้า Admin จะย้ายรูปกลับไป Firebase เอง
 *
 * วิธีติดตั้ง: ดู README.md ในโฟลเดอร์เดียวกัน
 * ถ้ามีการแก้ไฟล์นี้: Deploy > Manage deployments > แก้ (รูปดินสอ) > Version: New version > Deploy
 */

const CONFIG = {
  FIREBASE_PROJECT_ID: 'maintenance-system-e6ed7',
  FIREBASE_API_KEY: 'AIzaSyAQ6zJ7_s__e3iLpQE8bSCuXUgVVGbYOAU', // คีย์สาธารณะเดียวกับในหน้าเว็บ
  STORAGE_BUCKET: 'maintenance-system-e6ed7.firebasestorage.app',
  ROOT_FOLDER_NAME: 'ระบบแจ้งซ่อม - รูปสำรอง (ห้ามลบ)',
  MAX_BYTES: 5 * 1024 * 1024,      // เท่ากับ Storage Rules
  USER_UPLOADS_PER_HOUR: 60,       // จำกัดผู้แจ้งทั่วไป (กันคนส่งรูปมารัว ๆ)
  BACKUP_BATCH_MAX: 10,
};

const PROP = PropertiesService.getScriptProperties();

/** กด Run ฟังก์ชันนี้ 1 ครั้งตอนติดตั้ง เพื่ออนุญาตสิทธิ์และสร้างโฟลเดอร์ */
function setup() {
  const f = folders_();
  Logger.log('พร้อมใช้งาน โฟลเดอร์: ' + f.root.getUrl());
}

function doGet() {
  return json_({ ok: true, service: 'maintenance-drive-backup', message: 'ระบบสำรองรูปทำงานอยู่' });
}

function doPost(e) {
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const user = verifyUser_(req.idToken);
    const handlers = { upload: upload_, get: get_, list: list_, backup: backup_, migrated: migrated_, status: status_ };
    const fn = handlers[req.action];
    if (!fn) throw new Error('unknown action');
    return json_(Object.assign({ ok: true }, fn(req, user)));
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

// ---------------------------------------------------------------- ผู้ใช้

/** ตรวจ Firebase ID token กับ Google แล้วอ่านสิทธิ์ (adminRole) จาก token */
function verifyUser_(idToken) {
  if (!idToken || typeof idToken !== 'string' || idToken.length > 4096) throw new Error('กรุณาเข้าสู่ระบบ');
  const cache = CacheService.getScriptCache();
  const key = 'tok_' + hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken));
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);

  const res = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + CONFIG.FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: idToken }), muteHttpExceptions: true,
  });
  const body = JSON.parse(res.getContentText() || '{}');
  const account = body.users && body.users[0];
  if (res.getResponseCode() !== 200 || !account) throw new Error('กรุณาเข้าสู่ระบบใหม่');

  // token ผ่านการตรวจของ Google แล้ว จึงอ่านข้อมูลข้างในได้
  const claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(padB64_(idToken.split('.')[1]))).getDataAsString());
  if (claims.aud !== CONFIG.FIREBASE_PROJECT_ID || claims.sub !== account.localId || claims.exp * 1000 < Date.now())
    throw new Error('กรุณาเข้าสู่ระบบใหม่');
  const role = claims.adminRole;
  const isAdmin = (role === 'super' || role === 'limited') && account.localId === 'maintenance-' + role;
  const user = { uid: account.localId, isAdmin: isAdmin };
  const ttl = Math.max(1, Math.min(300, Math.floor(claims.exp - Date.now() / 1000)));
  cache.put(key, JSON.stringify(user), ttl);
  return user;
}

function requireAdmin_(user) {
  if (!user.isAdmin) throw new Error('ทำได้เฉพาะแอดมิน');
}

// ---------------------------------------------------------------- รูป

const PATH_USER = /^request-uploads\/([A-Za-z0-9_-]{1,128})\/[A-Za-z0-9-]{1,80}\.jpg$/;
const PATH_JOB = /^jobs\/[A-Za-z0-9-]{1,80}_(BEFORE|AFTER)(_[A-Za-z0-9-]{1,80})?\.jpg$/;

/** path เดียวกับที่ Storage Rules อนุญาต: ผู้แจ้งเขียนได้เฉพาะโฟลเดอร์ของตัวเอง, jobs/ เฉพาะแอดมิน */
function checkPath_(path, user) {
  if (typeof path !== 'string') throw new Error('ชื่อไฟล์ไม่ถูกต้อง');
  const m = path.match(PATH_USER);
  if (m) { if (m[1] !== user.uid) throw new Error('ไม่มีสิทธิ์'); return; }
  if (PATH_JOB.test(path)) { requireAdmin_(user); return; }
  throw new Error('ชื่อไฟล์ไม่ถูกต้อง');
}

const fileName_ = path => path.replace(/\//g, '__');
const viewUrl_ = id => 'https://lh3.googleusercontent.com/d/' + id;

/**
 * รับรูปจากหน้าเว็บ
 *   mode 'pending': Firebase ไม่รับรูป -> เก็บไว้รอย้ายกลับ
 *   mode 'copy'   : Firebase รับแล้ว -> เก็บสำเนาไว้สำรอง
 */
function upload_(req, user) {
  checkPath_(req.path, user);
  const mode = req.mode === 'copy' ? 'copy' : 'pending';
  const m = String(req.dataUrl || '').match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error('รองรับเฉพาะรูป JPEG');
  const bytes = Utilities.base64Decode(m[1]);
  if (!bytes.length || bytes.length > CONFIG.MAX_BYTES) throw new Error('รูปใหญ่เกินไป');
  if (!user.isAdmin) rateLimit_(user.uid);

  const f = folders_();
  if (mode === 'copy' && readIndex_()[req.path]) return { skipped: true };
  const file = (mode === 'copy' ? f.backup : f.pending).createFile(Utilities.newBlob(bytes, 'image/jpeg', fileName_(req.path)));
  file.setDescription(req.path);
  share_(file);
  if (mode === 'copy') addToIndex_({ [req.path]: file.getId() });
  return { id: file.getId(), url: viewUrl_(file.getId()) };
}

function rateLimit_(uid) {
  const cache = CacheService.getScriptCache();
  const key = 'rl_' + uid + '_' + Math.floor(Date.now() / 3600000);
  const n = Number(cache.get(key) || 0) + 1;
  if (n > CONFIG.USER_UPLOADS_PER_HOUR) throw new Error('ส่งรูปมากเกินไป กรุณารอสักครู่');
  cache.put(key, String(n), 3600);
}

/** ส่งรูปกลับเป็น base64 (ใช้ตอนย้ายกลับ Firebase และตอนทำรายงาน Excel) */
function get_(req, user) {
  const file = ownFile_(req.id);
  return { mime: file.getMimeType(), base64: Utilities.base64Encode(file.getBlob().getBytes()) };
}

/** รายการรูปสำรอง: { 'jobs/xxx.jpg': '<Drive file id>' } */
function list_(req, user) {
  return { files: readIndex_() };
}

/** แอดมินส่งรายการรูปใน Firebase มาให้สคริปต์ดาวน์โหลดเก็บไว้ (ครั้งละไม่เกิน 10 รูป) */
function backup_(req, user) {
  requireAdmin_(user);
  const items = Array.isArray(req.items) ? req.items.slice(0, CONFIG.BACKUP_BATCH_MAX) : [];
  const index = readIndex_(), f = folders_(), added = {}, failed = [];
  const prefix = 'https://firebasestorage.googleapis.com/v0/b/' + CONFIG.STORAGE_BUCKET + '/o/';
  items.forEach(it => {
    try {
      const url = String(it && it.url || '');
      if (url.indexOf(prefix) !== 0) throw new Error('ไม่ใช่รูปจาก Firebase ของระบบนี้');
      const path = decodeURIComponent(url.slice(prefix.length).split('?')[0]);
      if (!PATH_USER.test(path) && !PATH_JOB.test(path) && !/^[A-Za-z0-9_\/.-]{1,300}$/.test(path)) throw new Error('ชื่อไฟล์ไม่ถูกต้อง');
      if (index[path]) return;
      const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) throw new Error('Firebase ตอบ ' + res.getResponseCode());
      const blob = res.getBlob();
      if (!/^image\//.test(blob.getContentType() || '') || blob.getBytes().length > CONFIG.MAX_BYTES) throw new Error('ไม่ใช่ไฟล์รูป');
      const file = f.backup.createFile(blob.setName(fileName_(path)));
      file.setDescription(path);
      share_(file);
      added[path] = file.getId();
    } catch (err) {
      failed.push({ url: String(it && it.url || '').slice(0, 200), error: String(err.message || err) });
    }
  });
  if (Object.keys(added).length) addToIndex_(added);
  return { saved: Object.keys(added).length, failed: failed };
}

/** หลังย้ายรูปกลับ Firebase แล้ว: เก็บไฟล์ใน Drive ไว้เป็นสำเนาสำรองของรูปใน Firebase ต่อ */
function migrated_(req, user) {
  requireAdmin_(user);
  checkPath_(req.path, user);
  const file = ownFile_(req.id), f = folders_();
  file.moveTo(f.backup);
  file.setName(fileName_(req.path));
  file.setDescription(req.path);
  addToIndex_({ [req.path]: file.getId() });
  return {};
}

function status_(req, user) {
  requireAdmin_(user);
  const f = folders_();
  let pending = 0;
  const it = f.pending.getFiles();
  while (it.hasNext()) { it.next(); pending++; }
  return {
    backupCount: Object.keys(readIndex_()).length,
    pendingCount: pending,
    driveUsed: DriveApp.getStorageUsed(),
    driveLimit: DriveApp.getStorageLimit(),
    folderUrl: f.root.getUrl(),
  };
}

// ---------------------------------------------------------------- Drive

function folders_() {
  const get = (key, name, parent) => {
    const id = PROP.getProperty(key);
    if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* ถูกลบ -> สร้างใหม่ */ } }
    const folder = parent ? parent.createFolder(name) : DriveApp.createFolder(name);
    PROP.setProperty(key, folder.getId());
    return folder;
  };
  const root = get('ROOT_ID', CONFIG.ROOT_FOLDER_NAME, null);
  return {
    root: root,
    backup: get('BACKUP_ID', 'สำรองจาก Firebase', root),
    pending: get('PENDING_ID', 'รอย้ายกลับ Firebase', root),
  };
}

/** เปิดดูได้ทุกคนที่มีลิงก์ เพื่อให้รูปแสดงในหน้าเว็บ */
function share_(file) {
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
  catch (e) { /* บัญชีองค์กรบางแห่งปิดการแชร์ลิงก์สาธารณะ */ }
}

/** ใช้ได้เฉพาะไฟล์ในโฟลเดอร์ของระบบนี้ */
function ownFile_(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{10,100}$/.test(id)) throw new Error('ไม่พบไฟล์');
  const f = folders_(), allowed = [f.backup.getId(), f.pending.getId()];
  const file = DriveApp.getFileById(id);
  const parents = file.getParents();
  while (parents.hasNext()) if (allowed.indexOf(parents.next().getId()) >= 0) return file;
  throw new Error('ไม่พบไฟล์');
}

function indexFile_() {
  const id = PROP.getProperty('INDEX_ID');
  if (id) { try { return DriveApp.getFileById(id); } catch (e) { /* สร้างใหม่ */ } }
  const file = folders_().root.createFile('_รายการรูปสำรอง.json', '{}', 'application/json');
  PROP.setProperty('INDEX_ID', file.getId());
  return file;
}

function readIndex_() {
  try { return JSON.parse(indexFile_().getBlob().getDataAsString() || '{}'); } catch (e) { return {}; }
}

function addToIndex_(entries) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const file = indexFile_();
    const index = readIndex_();
    Object.assign(index, entries);
    file.setContent(JSON.stringify(index));
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- อื่น ๆ

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function hex_(bytes) {
  return bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}
function padB64_(s) {
  return s + '==='.slice((s.length + 3) % 4);
}
