/* ที่เก็บรูปสำรองใน Google Drive (Firebase Storage ยังเป็นที่เก็บหลัก)
 *  - อัปโหลดรูป: ส่งเข้า Firebase ก่อนเสมอ ถ้า Firebase ไม่รับ จะส่งไป Google Drive แทน งานยังบันทึกได้
 *  - รูปที่ส่งเข้า Firebase สำเร็จ จะถูกเก็บสำเนาไว้ใน Drive ด้วย (เบื้องหลัง ไม่ต้องรอ)
 *  - ถ้ารูปจาก Firebase เปิดไม่ขึ้น หน้าเว็บจะดึงสำเนาจาก Drive มาแสดงแทน
 *  - ล็อกอิน Admin: ถ้า Cloud Functions ล่ม data-store.js จะมาขอล็อกอินด้วยรหัสสำรองที่ Apps Script แทน
 *  - หน้า Admin: สำรองรูปเก่าไป Drive และย้ายรูปที่ค้างใน Drive กลับ Firebase เมื่อ Firebase กลับมา
 * ตั้งค่า: วาง URL ของ Google Apps Script (ดู google-drive-backup/README.md) ที่ DRIVE_BACKUP_URL
 */
'use strict';

const DRIVE_BACKUP_URL = 'https://script.google.com/macros/s/AKfycbwO_RCsW1J92G3RWshZNtuanKRURUoMmtR1n31VRea_HaVooqA4PYoZvZYUOcmiVMtERw/exec';

globalThis.driveBackup = (() => {
  const STORAGE_PREFIX = 'https://firebasestorage.googleapis.com/v0/b/maintenance-system-e6ed7.firebasestorage.app/o/';
  const DRIVE_RE = /^https:\/\/lh3\.googleusercontent\.com\/d\/([A-Za-z0-9_-]{10,100})/;
  const MAP_CACHE = 'driveBackupMap';
  const enabled = () => !!DRIVE_BACKUP_URL;
  const viewUrl = id => 'https://lh3.googleusercontent.com/d/' + id;
  const thumbUrl = id => `https://drive.google.com/thumbnail?id=${id}&sz=w1600`;
  const driveId = url => (String(url || '').match(DRIVE_RE) || [])[1] || '';
  const isDriveUrl = url => !!driveId(url);
  function storagePath(url) {
    const s = String(url || '');
    if (!s.startsWith(STORAGE_PREFIX)) return '';
    try { return decodeURIComponent(s.slice(STORAGE_PREFIX.length).split('?')[0]); } catch { return ''; }
  }

  // รูปเข้า Firebase ช้าหรือค้าง -> ไม่ต้องรอนาน (ค่าเริ่มต้นของ Firebase คือ 10 นาที)
  try { storage.setMaxUploadRetryTime(60000); storage.setMaxOperationRetryTime(60000); } catch { /* ไม่มี storage */ }

  function signedIn() {
    if (auth.currentUser) return Promise.resolve(auth.currentUser);
    return new Promise(resolve => {
      const stop = auth.onAuthStateChanged(u => { if (u) { stop(); resolve(u); } });
    });
  }

  async function call(action, data = {}) {
    if (!enabled()) throw new Error('ยังไม่ได้ตั้งค่า Google Drive สำรอง');
    const idToken = await (await signedIn()).getIdToken();
    // text/plain: Apps Script ไม่รองรับ CORS preflight
    const res = await fetch(DRIVE_BACKUP_URL, {
      method: 'POST', redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...data, action, idToken }),
    });
    const out = await res.json().catch(() => ({ ok: false, error: 'Google Drive ตอบกลับไม่ถูกต้อง (' + res.status + ')' }));
    if (!out.ok) throw new Error(out.error || 'Google Drive ทำรายการไม่สำเร็จ');
    return out;
  }

  // ---------------------------------------------------------------- รายการรูปสำรอง (path ใน Firebase -> ไฟล์ใน Drive)
  let map = null, mapLoading = null;
  try {
    const c = JSON.parse(sessionStorage.getItem(MAP_CACHE) || 'null');
    if (c && Date.now() - c.at < 10 * 60 * 1000) map = c.files;
  } catch { /* ไม่มี sessionStorage */ }

  function saveMap() {
    try { sessionStorage.setItem(MAP_CACHE, JSON.stringify({ at: Date.now(), files: map })); } catch { /* เต็ม */ }
  }
  function loadMap(fresh = false) {
    if (map && !fresh) return Promise.resolve(map);
    if (!mapLoading) {
      mapLoading = call('list')
        .then(r => { map = r.files || {}; saveMap(); return map; })
        .finally(() => { mapLoading = null; });
    }
    return mapLoading;
  }
  function remember(path, id) {
    if (!map) return;
    map[path] = id;
    saveMap();
  }
  const backupIdFor = url => (map && map[storagePath(url)]) || '';

  // ---------------------------------------------------------------- อัปโหลด
  let fallbackCount = 0;

  async function uploadPhoto(path, dataUrl) {
    try {
      const ref = storage.ref(path);
      await ref.putString(dataUrl, 'data_url');
      const url = await ref.getDownloadURL();
      globalThis.systemMode?.set('photos', 'firebase');
      if (enabled()) {
        call('upload', { path, dataUrl, mode: 'copy' })
          .then(r => { if (r.id) remember(path, r.id); })
          .catch(e => console.warn('Drive backup copy failed', e));
      }
      return url;
    } catch (err) {
      if (!enabled() || err?.code === 'storage/canceled') throw err;
      console.warn('Firebase Storage ไม่รับรูป ส่งไป Google Drive แทน', err);
      try {
        const r = await call('upload', { path, dataUrl, mode: 'pending' });
        fallbackCount++;
        globalThis.systemMode?.set('photos', 'google');
        return r.url;
      } catch (e2) {
        throw new Error(`${err?.message || err}\n(ส่งรูปไป Google Drive สำรองก็ไม่สำเร็จ: ${e2.message})`);
      }
    }
  }
  /** จำนวนรูปที่ต้องส่งไป Drive แทน ตั้งแต่เรียกครั้งก่อน (ใช้แจ้งผู้ใช้) */
  function takeFallbackCount() { const n = fallbackCount; fallbackCount = 0; return n; }

  // ---------------------------------------------------------------- แสดงรูป: Firebase เปิดไม่ขึ้น -> ใช้สำเนาใน Drive
  document.addEventListener('error', async e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !enabled()) return;
    const src = img.getAttribute('src') || '';
    const tried = img.dataset.driveTried || '';
    const id = driveId(src);
    if (id) {
      // lh3 เปิดไม่ขึ้น ลองลิงก์รูปย่อของ Drive อีกแบบ
      if (!tried.includes('thumb')) { img.dataset.driveTried = tried + ' thumb'; img.src = thumbUrl(id); }
      return;
    }
    if (!storagePath(src) || tried.includes('map')) return;
    img.dataset.driveTried = tried + ' map';
    try {
      await loadMap();
      const backupId = backupIdFor(src);
      if (backupId && img.getAttribute('src') === src) img.src = viewUrl(backupId);
    } catch (err) { console.warn('Drive backup lookup failed', err); }
  }, true);

  // ---------------------------------------------------------------- รายงาน Excel: ดึงรูปเป็น base64
  async function fetchBase64(url) {
    let id = driveId(url);
    if (!id && storagePath(url)) { await loadMap(); id = backupIdFor(url); }
    if (!id) return null;
    return (await call('get', { id })).base64 || null;
  }

  // ---------------------------------------------------------------- งานของแอดมิน
  const allPhotoUrls = r => {
    const list = [r.imageBefore, r.imageAfter, ...(Array.isArray(r.beforePhotos) ? r.beforePhotos : [])];
    (Array.isArray(r.afterPhotos) ? r.afterPhotos : []).forEach(p => list.push(typeof p === 'string' ? p : p?.url));
    return list.filter(u => typeof u === 'string' && u);
  };
  const pendingJobs = () => (appData.reqs || []).filter(r => allPhotoUrls(r).some(isDriveUrl));
  const swap = (v, m) => (typeof v === 'string' && m[v]) || v;

  let busy = false;
  const stamp = (key, ms) => {
    const last = Number(localStorage.getItem(key) || 0);
    if (Date.now() - last < ms) return false;
    localStorage.setItem(key, String(Date.now()));
    return true;
  };

  /** ย้ายรูปที่ค้างใน Drive กลับ Firebase ถ้า Firebase ยังไม่รับ จะหยุดแล้วลองใหม่รอบหน้า */
  async function migratePending(onProgress = () => {}) {
    const jobs = pendingJobs();
    let moved = 0, done = 0;
    for (const job of jobs) {
      const fresh = (await db.collection('repairJobs').doc(job.jobID).get()).data();
      if (!fresh) continue;
      const before = new Set([fresh.imageBefore, ...(Array.isArray(fresh.beforePhotos) ? fresh.beforePhotos : [])]);
      const urlMap = {}, movedFiles = [];
      for (const url of [...new Set(allPhotoUrls(fresh).filter(isDriveUrl))]) {
        const { base64 } = await call('get', { id: driveId(url) });
        const path = `jobs/${fresh.jobID}_${before.has(url) ? 'BEFORE' : 'AFTER'}_${photoId()}.jpg`;
        const ref = storage.ref(path);
        await ref.putString('data:image/jpeg;base64,' + base64, 'data_url'); // Firebase ยังไม่รับ -> หยุดตรงนี้
        urlMap[url] = await ref.getDownloadURL();
        movedFiles.push({ id: driveId(url), path });
      }
      const patch = {};
      ['imageBefore', 'imageAfter'].forEach(k => { if (urlMap[fresh[k]]) patch[k] = urlMap[fresh[k]]; });
      if (Array.isArray(fresh.beforePhotos) && fresh.beforePhotos.some(u => urlMap[u])) patch.beforePhotos = fresh.beforePhotos.map(u => swap(u, urlMap));
      if (Array.isArray(fresh.afterPhotos) && fresh.afterPhotos.some(p => urlMap[typeof p === 'string' ? p : p?.url] || urlMap[p?.pairWith]))
        patch.afterPhotos = fresh.afterPhotos.map(p => typeof p === 'string' ? swap(p, urlMap) : { ...p, url: swap(p.url, urlMap), pairWith: swap(p.pairWith || '', urlMap) });
      if (Object.keys(patch).length) {
        await callBackend('adminJobWrite', { jobId: fresh.jobID, patch, mode: 'update', action: 'ย้ายรูปจาก Google Drive กลับ Firebase' });
        Object.assign(job, patch);
        if (typeof syncJobById === 'function') await syncJobById(fresh.jobID); // ประวัติซ่อมในทะเบียนอุปกรณ์ใช้ลิงก์ใหม่
      }
      // ไฟล์ใน Drive เก็บไว้เป็นสำเนาสำรองของรูปใหม่ใน Firebase ต่อ
      movedFiles.forEach(f => call('migrated', f).then(() => remember(f.path, f.id)).catch(e => console.warn('Drive mark migrated failed', e)));
      moved += movedFiles.length;
      onProgress(++done, jobs.length);
    }
    return { moved, jobs: jobs.length };
  }

  /** สำเนารูปเก่าใน Firebase ไป Drive (ทำทีละ 8 รูป) */
  async function backupExisting(onProgress = () => {}) {
    const have = await loadMap(true);
    const urls = [...new Set((appData.reqs || []).flatMap(allPhotoUrls))].filter(u => storagePath(u) && !have[storagePath(u)]);
    let saved = 0, failed = 0;
    for (let i = 0; i < urls.length; i += 8) {
      const batch = urls.slice(i, i + 8);
      const r = await call('backup', { items: batch.map(url => ({ url })) });
      saved += r.saved; failed += r.failed.length;
      if (r.failed.length) console.warn('Drive backup failed for', r.failed);
      onProgress(Math.min(i + 8, urls.length), urls.length);
      if (!r.saved && r.failed.length === batch.length) break; // Firebase เปิดรูปไม่ได้เลย -> ลองใหม่รอบหน้า
    }
    if (saved) await loadMap(true);
    return { saved, failed, total: urls.length };
  }

  /** เรียกทุกครั้งที่แอดมินโหลดข้อมูล ทำงานเบื้องหลังแบบเงียบ ๆ */
  async function autoRun() {
    if (!enabled() || !appData.isAdmin || busy) return;
    busy = true;
    try {
      if (pendingJobs().length && stamp('driveMigrateAt', 10 * 60 * 1000)) {
        const r = await migratePending().catch(e => (console.warn('ย้ายรูปกลับ Firebase ยังไม่ได้', e), null));
        if (r?.moved) { console.info('ย้ายรูปกลับ Firebase แล้ว', r); renderAdmin?.(); }
      }
      if (stamp('driveBackupAt', 6 * 60 * 60 * 1000)) {
        const r = await backupExisting().catch(e => (console.warn('สำรองรูปไป Drive ไม่สำเร็จ', e), null));
        if (r?.saved) console.info('สำรองรูปไป Drive แล้ว', r);
      }
    } finally { busy = false; }
  }

  // ---------------------------------------------------------------- การ์ดในหน้า "ตั้งค่าระบบ"
  const el = id => document.getElementById(id);
  const mb = n => (n / 1024 / 1024).toFixed(0);

  async function renderStatus() {
    const box = el('drive-backup-status');
    if (!box) return;
    ['drive-backup-run', 'drive-backup-migrate'].forEach(id => { if (el(id)) el(id).disabled = !enabled(); });
    if (!enabled()) { box.textContent = 'ยังไม่ได้เชื่อม Google Drive (ดูขั้นตอนในโฟลเดอร์ google-drive-backup)'; return; }
    box.textContent = 'กำลังตรวจสถานะ...';
    try {
      const s = await call('status');
      const waiting = pendingJobs().length;
      box.innerHTML = '';
      [
        `สำรองไว้แล้ว ${s.backupCount.toLocaleString()} รูป`,
        waiting ? `มี ${waiting} ใบงานที่รูปยังอยู่ใน Drive (รอย้ายกลับ Firebase)` : 'ไม่มีรูปค้างใน Drive',
        `พื้นที่ Google Drive ใช้ไป ${mb(s.driveUsed)} MB จาก ${mb(s.driveLimit)} MB`,
      ].forEach(t => { const p = document.createElement('p'); p.textContent = t; box.appendChild(p); });
      const link = el('drive-backup-folder');
      if (link && /^https:\/\/drive\.google\.com\//.test(s.folderUrl)) { link.href = s.folderUrl; link.classList.remove('hidden'); }
    } catch (e) { box.textContent = 'เชื่อม Google Drive ไม่สำเร็จ: ' + e.message; }
  }

  async function runFromSettings(kind) {
    if (busy) return Swal.fire('กำลังทำงานอยู่', 'ระบบกำลังสำรอง/ย้ายรูปอยู่เบื้องหลัง กรุณารอสักครู่', 'info');
    busy = true;
    const label = kind === 'migrate' ? 'กำลังย้ายรูปกลับ Firebase' : 'กำลังสำรองรูปไป Google Drive';
    Swal.fire({ title: label, html: '<span id="drive-progress">เริ่มต้น...</span>', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    const progress = (a, b) => { const p = el('drive-progress'); if (p) p.textContent = `${a} / ${b}`; };
    try {
      if (kind === 'migrate') {
        const r = await migratePending(progress);
        await Swal.fire('เสร็จแล้ว', r.jobs ? `ย้ายรูปกลับ Firebase แล้ว ${r.moved} รูป` : 'ไม่มีรูปค้างใน Google Drive', 'success');
        if (r.moved) refreshData(true);
      } else {
        const r = await backupExisting(progress);
        const msg = r.total ? `สำรองเพิ่ม ${r.saved} รูป` + (r.failed ? ` (ยังไม่สำเร็จ ${r.failed} รูป ระบบจะลองใหม่ภายหลัง)` : '') : 'รูปทั้งหมดสำรองไว้แล้ว';
        await Swal.fire('เสร็จแล้ว', msg, r.failed ? 'warning' : 'success');
      }
    } catch (e) {
      const hint = kind === 'migrate' ? '\nถ้า Firebase ยังไม่รับรูป ให้รอให้กลับมาปกติก่อน ระบบจะลองย้ายให้เองอีกครั้ง' : '';
      await Swal.fire('ยังไม่สำเร็จ', e.message + hint, 'error');
    } finally { busy = false; renderStatus(); }
  }

  // ---------------------------------------------------------------- ล็อกอิน Admin สำรอง (ใช้ตอน Cloud Functions ล่ม)
  const adminLogin = password => call('adminLogin', { password });

  return { enabled, adminLogin, isDriveUrl, uploadPhoto, takeFallbackCount, fetchBase64, autoRun, renderStatus, runFromSettings, migratePending, backupExisting };
})();

/* ป้ายบอกระบบที่เว็บใช้อยู่ตอนนี้ (มุมขวาบน เห็นเฉพาะแอดมิน)
 *  - ระบบหลัก = Firebase ทั้งหมด
 *  - ระบบสำรอง = ล็อกอิน Admin และ/หรือการเก็บรูป กำลังใช้ Google (Apps Script / Google Drive) แทน
 */
globalThis.systemMode = (() => {
  const KEY = 'systemMode';
  let state = { login: 'firebase', photos: 'firebase' };
  try { state = { ...state, ...JSON.parse(sessionStorage.getItem(KEY) || '{}') }; } catch { /* ไม่มี sessionStorage */ }
  const LABEL = { login: 'ล็อกอิน Admin', photos: 'การเก็บรูป' };
  const onBackup = () => Object.keys(LABEL).filter(k => state[k] === 'google');

  function render() {
    const el = document.getElementById('systemModeBadge');
    if (!el) return;
    const backup = onBackup().length > 0;
    // เห็นเฉพาะแอดมิน
    el.className = (typeof appData !== 'undefined' && appData.isAdmin ? '' : 'hidden ') + 'h-7 px-2 rounded-full border text-xs flex items-center gap-1.5 ' +
      (backup ? 'border-amber-300/60 text-amber-100 bg-amber-500/20' : 'border-emerald-300/40 text-emerald-100 bg-emerald-500/10');
    el.innerHTML = `<span class="h-2 w-2 rounded-full ${backup ? 'bg-amber-400' : 'bg-emerald-400'}"></span>${backup ? '<span class="sm:hidden">ระบบสำรอง</span><span class="hidden sm:inline">ระบบสำรอง (Google)</span>' : '<span>ระบบหลัก</span>'}`;
    el.title = backup ? 'กำลังใช้ระบบสำรองของ Google: ' + onBackup().map(k => LABEL[k]).join(', ') : 'ใช้ระบบหลัก (Firebase) ตามปกติ';
  }
  function set(part, mode) {
    if (!(part in LABEL) || state[part] === mode) return;
    state[part] = mode;
    try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch { /* เต็ม */ }
    render();
  }
  function explain() {
    const row = k => `<tr><td class="py-1 pr-4 text-left">${LABEL[k]}</td><td class="py-1 text-left font-semibold ${state[k] === 'google' ? 'text-amber-700' : 'text-emerald-700'}">${state[k] === 'google' ? 'ระบบสำรอง (Google)' : 'ระบบหลัก (Firebase)'}</td></tr>`;
    const note = onBackup().length
      ? 'Firebase ขัดข้องบางส่วน ระบบจึงใช้ Google แทนชั่วคราว ใช้งานได้ตามปกติ เมื่อ Firebase กลับมา ระบบจะกลับไปใช้ระบบหลักเอง'
      : 'ทุกอย่างทำงานบน Firebase ตามปกติ ถ้า Firebase ขัดข้อง ระบบจะสลับไปใช้ Google ให้เอง และป้ายนี้จะเปลี่ยนเป็นสีส้ม';
    Swal.fire({ title: 'ระบบที่ใช้อยู่ตอนนี้', html: `<table class="mx-auto text-sm">${row('login')}${row('photos')}</table><p class="mt-3 text-sm text-slate-600">${note}</p>`, confirmButtonText: 'ปิด' });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render); else render();
  return { set, explain, render, get: () => ({ ...state }) };
})();
