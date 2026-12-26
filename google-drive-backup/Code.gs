/**
 * ที่เก็บรูปสำรองใน Google Drive สำหรับระบบแจ้งซ่อม (Maintenance-Repair-System)
 *
 * Firebase Storage ยังเป็นที่เก็บรูปหลัก สคริปต์นี้ทำ 2 อย่าง
 *   1) เก็บสำเนารูปที่อยู่ใน Firebase ไว้ใน Drive ล่วงหน้า (โฟลเดอร์ "สำรองจาก Firebase")
 *      ถ้า Firebase เปิดรูปไม่ได้ หน้าเว็บจะดึงรูปจากที่นี่มาแสดงแทน
 *   2) รับรูปใหม่แทน Firebase ตอนที่ Firebase ไม่รับรูป (โฟลเดอร์ "รอย้ายกลับ Firebase")
 *      เมื่อ Firebase กลับมาปกติ หน้า Admin จะย้ายรูปกลับไป Firebase เอง
 *
 *   3) ล็อกอิน Admin สำรอง: ถ้า Cloud Functions ของ Firebase ล่ม หน้าเว็บจะมาขอล็อกอินที่นี่แทน
 *      ใช้รหัสสำรองที่ตั้งไว้ใน Script Properties (ดูหัวข้อ "ล็อกอิน Admin สำรอง" ใน README.md)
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
    const handlers = { upload: upload_, get: get_, list: list_, backup: backup_, migrated: migrated_, status: status_, adminLogin: adminLogin_ };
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

// ---------------------------------------------------------------- ล็อกอิน Admin สำรอง
//
// ใช้ตอน Cloud Functions (maintenanceAdminLogin) ล่ม เช่น ตอนบัญชีจ่ายเงินของ Google มีปัญหา
// ทำงานเหมือนระบบหลัก: ตรวจรหัส แล้วออก Firebase custom token ให้ uid เดิม (maintenance-super / maintenance-limited)
// พร้อม adminRole และ adminVersion จาก _adminAccess ทำให้ Firestore Rules ยอมรับเหมือนล็อกอินปกติ
//
// Script Properties ที่ต้องตั้ง (Project Settings > Script Properties):
//   FIREBASE_SERVICE_ACCOUNT  เนื้อหาไฟล์ .json จาก Firebase Console > Project settings > Service accounts
//   BACKUP_ADMIN_PASSWORD     รหัสสำรองของ Admin ใหญ่ (อย่างน้อย 10 ตัว)
//   BACKUP_LIMITED_PASSWORD   (ไม่บังคับ) รหัสสำรองของ Admin รอง
// รหัสที่พิมพ์ไว้จะถูกแปลงเป็นค่า hash ให้เองในการใช้ครั้งแรก (ข้อความรหัสจริงจะหายไปจากหน้าตั้งค่า)

const LOGIN = {
  PASSWORD_PROPS: { super: 'BACKUP_ADMIN_PASSWORD', limited: 'BACKUP_LIMITED_PASSWORD' },
  MIN_LENGTH: 10,
  HASH_ROUNDS: 2000,
  FAILS_PER_LOCK: 5,                 // ผิดติดกัน 5 ครั้ง
  LOCK_MS: 15 * 60 * 1000,           // ล็อก 15 นาที
  FAILS_PER_DAY: 20,                 // ผิดรวม 20 ครั้งใน 24 ชม. -> ล็อกจนครบ 24 ชม.
  DAY_MS: 24 * 60 * 60 * 1000,
  STATE_PROP: 'BACKUP_LOGIN_STATE',
};

/** หน้าเว็บส่งรหัสมา -> ตรวจ -> ออก custom token */
function adminLogin_(req, user) {
  const password = String(req.password || '');
  if (!password || password.length > 128) throw new Error('รหัสสำรองไม่ถูกต้อง');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let role = null;
  try {
    checkLoginLock_();
    role = ['super', 'limited'].find(r => passwordMatches_(r, password)) || null;
    recordLoginResult_(!!role);
  } finally {
    lock.releaseLock();
  }
  if (!role) {
    Utilities.sleep(1500);
    throw new Error('รหัสสำรองไม่ถูกต้อง');
  }
  const access = readAdminAccess_(role);
  const token = mintCustomToken_('maintenance-' + role, { adminRole: role, adminVersion: access.version, loginVia: 'google-backup' });
  return { token: token, actor: { uid: 'maintenance-' + role, role: role, name: role === 'super' ? 'Admin ใหญ่' : 'Admin รอง' } };
}

function loginState_() {
  try { return JSON.parse(PROP.getProperty(LOGIN.STATE_PROP) || '{}'); } catch (e) { return {}; }
}

function checkLoginLock_() {
  const st = loginState_(), now = Date.now();
  if (st.lockedUntil && st.lockedUntil > now) {
    const min = Math.ceil((st.lockedUntil - now) / 60000);
    throw new Error('ใส่รหัสสำรองผิดหลายครั้ง ระบบสำรองล็อกไว้ชั่วคราว ลองใหม่ในอีก ' + min + ' นาที');
  }
}

function recordLoginResult_(ok) {
  const st = loginState_(), now = Date.now();
  if (!st.dayStart || now - st.dayStart > LOGIN.DAY_MS) { st.dayStart = now; st.dayFails = 0; }
  if (ok) {
    st.fails = 0;
  } else {
    st.fails = (st.fails || 0) + 1;
    st.dayFails = (st.dayFails || 0) + 1;
    if (st.dayFails >= LOGIN.FAILS_PER_DAY) { st.lockedUntil = st.dayStart + LOGIN.DAY_MS; st.fails = 0; }
    else if (st.fails >= LOGIN.FAILS_PER_LOCK) { st.lockedUntil = now + LOGIN.LOCK_MS; st.fails = 0; }
  }
  PROP.setProperty(LOGIN.STATE_PROP, JSON.stringify(st));
}

function hashPassword_(password, salt) {
  let h = Utilities.computeHmacSha256Signature(password, salt);
  for (let i = 1; i < LOGIN.HASH_ROUNDS; i++) h = Utilities.computeHmacSha256Signature(h, Utilities.newBlob(salt).getBytes());
  return hex_(h);
}

/** อ่านรหัสสำรองของ role นั้น ถ้ายังเป็นข้อความธรรมดา จะแปลงเป็น hash แล้วเก็บแทน */
function storedPassword_(role) {
  const name = LOGIN.PASSWORD_PROPS[role];
  const raw = PROP.getProperty(name);
  if (!raw) return null;
  if (raw.indexOf('hash$') === 0) {
    const parts = raw.split('$');
    return { salt: parts[1], hash: parts[2] };
  }
  const password = raw.trim();
  if (password.length < LOGIN.MIN_LENGTH) throw new Error('ระบบสำรองยังตั้งค่าไม่ครบ: รหัส ' + name + ' ต้องยาวอย่างน้อย ' + LOGIN.MIN_LENGTH + ' ตัว');
  const salt = Utilities.getUuid();
  const stored = { salt: salt, hash: hashPassword_(password, salt) };
  PROP.setProperty(name, 'hash$' + salt + '$' + stored.hash);
  return stored;
}

function passwordMatches_(role, password) {
  const stored = storedPassword_(role);
  return !!stored && hashPassword_(password, stored.salt) === stored.hash;
}

function serviceAccount_() {
  const raw = PROP.getProperty('FIREBASE_SERVICE_ACCOUNT');
  if (!raw) throw new Error('ระบบสำรองยังตั้งค่าไม่ครบ: ไม่มี FIREBASE_SERVICE_ACCOUNT');
  let sa;
  try { sa = JSON.parse(raw); } catch (e) { throw new Error('ระบบสำรองตั้งค่าผิด: FIREBASE_SERVICE_ACCOUNT ต้องเป็นเนื้อหาไฟล์ .json ทั้งไฟล์'); }
  if (sa.project_id !== CONFIG.FIREBASE_PROJECT_ID || !sa.client_email || !sa.private_key)
    throw new Error('ระบบสำรองตั้งค่าผิด: ไฟล์ .json ไม่ใช่ของโปรเจกต์ ' + CONFIG.FIREBASE_PROJECT_ID);
  return sa;
}

function b64url_(v) {
  const bytes = typeof v === 'string' ? Utilities.newBlob(v).getBytes() : v;
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function signJwt_(sa, payload) {
  const input = b64url_(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64url_(JSON.stringify(payload));
  return input + '.' + b64url_(Utilities.computeRsaSha256Signature(input, sa.private_key));
}

/** custom token แบบเดียวกับ Firebase Admin SDK createCustomToken() */
function mintCustomToken_(uid, claims) {
  const sa = serviceAccount_(), now = Math.floor(Date.now() / 1000);
  return signJwt_(sa, {
    iss: sa.client_email, sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now, exp: now + 3600, uid: uid, claims: claims,
  });
}

/** access token ของ service account สำหรับอ่าน Firestore */
function firestoreAccessToken_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('sa_access_token');
  if (hit) return hit;
  const sa = serviceAccount_(), now = Math.floor(Date.now() / 1000);
  const assertion = signJwt_(sa, { iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post', payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion }, muteHttpExceptions: true,
  });
  const body = JSON.parse(res.getContentText() || '{}');
  if (res.getResponseCode() !== 200 || !body.access_token) throw new Error('ระบบสำรองขอสิทธิ์จาก Google ไม่สำเร็จ (' + res.getResponseCode() + ')');
  cache.put('sa_access_token', body.access_token, 3000);
  return body.access_token;
}

function fsValue_(v) {
  if (!v) return undefined;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  return undefined;
}

/** อ่าน _adminAccess/maintenance-<role> (บัญชีต้องเปิดใช้งาน และใช้ version เดียวกับระบบหลัก) */
function readAdminAccess_(role) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/_adminAccess/maintenance-' + role;
  const res = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + firestoreAccessToken_() }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('ระบบสำรองอ่านข้อมูลบัญชีแอดมินไม่ได้ (' + res.getResponseCode() + ')');
  const f = JSON.parse(res.getContentText()).fields || {};
  const access = { enabled: fsValue_(f.enabled), role: fsValue_(f.role), version: fsValue_(f.version) };
  if (access.enabled !== true || access.role !== role || access.version === undefined) throw new Error('บัญชีแอดมินนี้ถูกปิดใช้งาน');
  return access;
}

/**
 * กด Run ฟังก์ชันนี้หลังตั้ง Script Properties เพื่อตรวจว่าระบบสำรองพร้อมใช้
 * (ตรวจไฟล์ .json, รหัสสำรอง, อ่าน Firestore และลองล็อกอิน Firebase จริงหนึ่งครั้ง)
 */
function testAdminLogin() {
  serviceAccount_();
  const roles = ['super', 'limited'].filter(r => storedPassword_(r));
  if (roles.indexOf('super') < 0) throw new Error('ยังไม่ได้ตั้ง BACKUP_ADMIN_PASSWORD');
  roles.forEach(role => {
    const access = readAdminAccess_(role);
    const token = mintCustomToken_('maintenance-' + role, { adminRole: role, adminVersion: access.version, loginVia: 'google-backup' });
    const res = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=' + CONFIG.FIREBASE_API_KEY, {
      method: 'post', contentType: 'application/json', payload: JSON.stringify({ token: token, returnSecureToken: true }), muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) throw new Error('Firebase ไม่รับ token ของ ' + role + ': ' + res.getContentText().slice(0, 300));
    Logger.log('ล็อกอินสำรอง ' + (role === 'super' ? 'Admin ใหญ่' : 'Admin รอง') + ' พร้อมใช้งาน');
  });
  PROP.deleteProperty(LOGIN.STATE_PROP);
  Logger.log('เสร็จแล้ว ระบบล็อกอินสำรองพร้อมใช้');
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
