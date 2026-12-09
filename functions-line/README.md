# แจ้งเตือนใบแจ้งซ่อมใหม่เข้า LINE กลุ่ม

เมื่อมีคนส่งใบแจ้งซ่อมจากหน้าเว็บ หน้าเว็บจะเรียก Cloud Function `lineNotifyNewJob` ซึ่งอ่านใบงานจาก Firestore แล้วส่งข้อความเข้า LINE กลุ่มทันที ผ่าน **LINE Messaging API** (LINE Notify ปิดบริการไปแล้ว)

ข้อความประกอบด้วย เลขที่ใบงาน ผู้แจ้ง/แผนก เบอร์โทร อุปกรณ์/สถานที่ อาการ ความเร่งด่วน (และเหตุผล ถ้าเป็นด่วนมาก) เวลาแจ้ง ลิงก์เข้าระบบ และรูปแรกที่แนบ

- ฐานข้อมูลอยู่ asia-southeast3 (กรุงเทพฯ) ซึ่ง Google ยังไม่รองรับ Firestore trigger จึงใช้วิธีให้หน้าเว็บเรียกแทน
- มี `lineNotifySweep` ตรวจทุก 2 นาที ส่งใบงานใหม่ (ไม่เกิน 30 นาที) ที่หน้าเว็บไม่ได้สั่งส่ง เช่นเครื่องที่เปิดเว็บรุ่นเก่าค้างไว้ (ใช้ Cloud Scheduler 1 งาน อยู่ในโควตาฟรี)
- กันสแปม: ส่งได้เฉพาะผู้ที่สร้างใบงานนั้นเอง ภายใน 30 นาที และครั้งเดียวต่อใบ (จดไว้ใน `_lineNotified/{jobId}` ซึ่งเขียนได้เฉพาะ Function)
- ใบงานที่ Admin นำเข้าจาก Excel จะ **ไม่** แจ้งเตือน (กันข้อความท่วมกลุ่ม)
- Token / Secret / Group ID เก็บใน Secret Manager ของ Firebase ไม่อยู่ในโค้ด
- โค้ดนี้แยกเป็น codebase ชื่อ `line-notify` การ deploy จะไม่ไปแตะ Function เดิม (`maintenanceAdminLogin`, `maintenanceAdminSession`)

## ขั้นตอนตั้งค่า (ทำครั้งเดียว)

### 1. สร้าง LINE Official Account และเปิด Messaging API
1. เข้า https://manager.line.biz ล็อกอินด้วย LINE แล้วกด **สร้างบัญชี LINE OA** (แผนฟรีก็ได้)
2. ในบัญชีที่สร้าง ไปที่ **ตั้งค่า (Settings) > Messaging API** กด **เปิดใช้ Messaging API** แล้วเลือก/สร้าง Provider
3. ไปที่ **ตั้งค่า > การตั้งค่าบัญชี** เปิด **อนุญาตให้บัญชีเข้าร่วมกลุ่มแชทและแชทหลายคน**
4. ไปที่ **ตั้งค่า > การตั้งค่าการตอบกลับ** ปิด **ข้อความตอบกลับอัตโนมัติ** และ **ข้อความทักทาย** และเปิด **Webhook**

### 2. เอา Channel secret และ Channel access token
1. เข้า https://developers.line.biz/console/ เลือก Provider และ Channel ของ OA
2. แท็บ **Basic settings** คัดลอก **Channel secret**
3. แท็บ **Messaging API** เลื่อนลงล่าง กด **Issue** ที่ **Channel access token (long-lived)** แล้วคัดลอกไว้

### 3. ตั้งค่า Secret ใน Firebase
ต้องมี Node.js และ Firebase CLI (`npm install -g firebase-tools`) แล้วรันในโฟลเดอร์ repo:

```bash
firebase login
firebase use maintenance-system-e6ed7
firebase functions:secrets:set LINE_CHANNEL_ACCESS_TOKEN   # วาง Channel access token
firebase functions:secrets:set LINE_CHANNEL_SECRET         # วาง Channel secret
firebase functions:secrets:set LINE_TARGET_ID              # ตอนนี้ยังไม่มี Group ID ใส่ pending ไปก่อน
```

### 4. Deploy
```bash
cd functions-line && npm install && cd ..
firebase deploy --only functions:line-notify
```
เมื่อเสร็จ CLI จะแสดง URL ของ `lineWebhook` เช่น `https://asia-southeast1-maintenance-system-e6ed7.cloudfunctions.net/lineWebhook`


### 5. ผูก Webhook และหา Group ID
1. ใน LINE Developers แท็บ **Messaging API** ใส่ URL ข้างบนใน **Webhook URL** กด **Verify** (ต้องขึ้น Success) และเปิด **Use webhook**
2. เปิด LINE ในมือถือ เพิ่มบอทเป็นเพื่อน (สแกน QR ในแท็บ Messaging API) แล้ว **เชิญบอทเข้ากลุ่ม** ที่ต้องการรับแจ้งเตือน
3. บอทจะตอบในกลุ่มว่า `ID ของกลุ่มนี้คือ Cxxxxxxxx...` (ถ้าไม่ตอบ พิมพ์ `groupid` ในกลุ่ม)
4. ตั้งค่า Group ID แล้ว deploy อีกครั้ง (Function จะใช้ค่าใหม่หลัง deploy):
```bash
firebase functions:secrets:set LINE_TARGET_ID   # วาง Cxxxxxxxx...
firebase deploy --only functions:line-notify
```

### 6. ทดสอบ
ส่งใบแจ้งซ่อมจากหน้าเว็บ 1 ใบ ข้อความควรเข้ากลุ่มภายในไม่กี่วินาที ถ้าไม่เข้า ดู log ที่ Firebase Console > Functions > `lineNotifyNewJob` > Logs

## โควตาข้อความ
LINE นับข้อความแบบ push ตาม **จำนวนคนในกลุ่ม** เช่น กลุ่ม 10 คน แจ้งซ่อม 1 ใบ = 10 ข้อความ แผนฟรีของไทยได้ 300 ข้อความ/เดือน (ประมาณ 30 ใบ/เดือน สำหรับกลุ่ม 10 คน) ถ้าไม่พอ ให้ใช้กลุ่มเล็กเฉพาะช่าง หรืออัปเกรดแผน OA
การตอบ Group ID ของบอท (reply) ไม่นับโควตานี้

## ทดสอบโค้ด
```bash
cd functions-line && npm test
```
