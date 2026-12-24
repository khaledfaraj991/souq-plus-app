'use strict';
/* خياري-Mychoice — خادم بدون أي مكتبات خارجية. يحتاج Node.js 22.5 أو أحدث (يستخدم SQLite المدمج). */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks'), { openDb } = require('./db');
const push = require('./push');
let VAPID = null;
const PUSH_SUBJECT = process.env.VAPID_SUBJECT || 'https://souq-plus.onrender.com';

const PORT = Number(process.env.PORT) || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const MOCK_PAY = process.env.MOCK_PAY !== '0';
const CASH_ON = process.env.CASH !== '0';   // 0 = إيقاف الدفع كاش (فيزا فقط) بعد ربط بوابة حقيقية   // 1 = بوابة دفع تجريبية، 0 = إيقاف الفيزا (كاش فقط) إلى أن تربط بوابة حقيقية
const COMM_BPS = 1000, AUTO_DAYS = 7, SESSION_DAYS = 30, MAX_BODY = 6e6;
const AMMAN = ['وسط البلد','جبل عمان','جبل الحسين','الشميساني','عبدون','الدوار السابع','دير غبار','الصويفية','خلدا','تلاع العلي','الجبيهة','صويلح','شفا بدران','طبربور','ماركا','النزهة','الهاشمي الشمالي','أبو نصير','مرج الحمام','أم أذينة','منطقة أخرى داخل عمان'];
const STORES = ['clothes', 'home', 'books', 'food', 'courses', 'other'];
// أيام التوصيل حسب المنطقة (0 = الأحد ... 6 = السبت)، والطلب بعد ٦ مساءً يُرحَّل لليوم التالي
const ZONE_GROUP = { 'جبل عمان': 'west', 'الشميساني': 'west', 'الدوار السابع': 'west', 'عبدون': 'west', 'خلدا': 'west', 'تلاع العلي': 'west', 'الصويفية': 'west', 'دير غبار': 'west',
  'وسط البلد': 'east', 'جبل الحسين': 'east', 'صويلح': 'east', 'ماركا': 'east', 'النزهة': 'east', 'الهاشمي الشمالي': 'east', 'أبو نصير': 'east', 'مرج الحمام': 'east', 'منطقة أخرى داخل عمان': 'east',
  'الجبيهة': 'north', 'أم أذينة': 'north', 'طبربور': 'north', 'شفا بدران': 'north' };
const GROUP_DAYS = { west: [0, 3], east: [1, 4], north: [2, 6] }, GROUP_NAME = { west: 'غرب عمّان', east: 'شرق عمّان', north: 'شمال عمّان' };
const DAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'], CUTOFF_HOUR = 18;
function deliverySlot(zone, now = Date.now()) {
  const g = ZONE_GROUP[zone] || 'east';
  const a = new Date(now + 3 * 3600e3);   // توقيت عمّان UTC+3 (بدون توقيت صيفي)
  const afterCut = a.getUTCHours() >= CUTOFF_HOUR;
  for (let i = afterCut ? 1 : 0; i < 15; i++) {
    const d = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate() + i));
    if (GROUP_DAYS[g].includes(d.getUTCDay())) return { group: GROUP_NAME[g], date: d.toISOString().slice(0, 10), label: DAY_AR[d.getUTCDay()] + ' ' + d.getUTCDate() + '/' + (d.getUTCMonth() + 1) };
  }
  return null;
}

const DB = openDb(process.env, DATA);
const als = new AsyncLocalStorage();
const SCHEMA = [
"CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)",
"CREATE TABLE IF NOT EXISTS color_images(product_id TEXT NOT NULL, idx INTEGER NOT NULL, image TEXT, PRIMARY KEY(product_id, idx))",
"CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT UNIQUE, username TEXT UNIQUE,\n  salt TEXT NOT NULL, pw TEXT NOT NULL, payout_to TEXT DEFAULT '', store_name TEXT DEFAULT '',\n  admin INTEGER DEFAULT 0, merchant INTEGER DEFAULT 0, created INTEGER)",
"CREATE TABLE IF NOT EXISTS sessions(th TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER)",
"CREATE TABLE IF NOT EXISTS products(id TEXT PRIMARY KEY, seller TEXT NOT NULL, store TEXT, name TEXT, descr TEXT, cat TEXT,\n  price INTEGER, was INTEGER DEFAULT 0, emoji TEXT, phys INTEGER, grp TEXT DEFAULT '', image TEXT, created INTEGER, stock INTEGER)",
"CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, buyer TEXT, seller TEXT, items TEXT, delivery TEXT, total INTEGER,\n  shipping INTEGER, status TEXT, pay_ref TEXT, method TEXT, created INTEGER, shipped_at INTEGER, received_at INTEGER, released_at INTEGER)",
"CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, account TEXT, amount INTEGER, kind TEXT, ts INTEGER,\n  UNIQUE(order_id, account, kind))",
"CREATE TABLE IF NOT EXISTS payouts(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, seller TEXT, amount INTEGER, status TEXT, ref TEXT)",
"CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, who TEXT, msg TEXT, ts INTEGER)",
"CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, first INTEGER, last INTEGER, visits INTEGER DEFAULT 0, standalone INTEGER DEFAULT 0)",
"CREATE INDEX IF NOT EXISTS ix_orders_buyer ON orders(buyer)",
"CREATE INDEX IF NOT EXISTS ix_orders_seller ON orders(seller)",
"CREATE INDEX IF NOT EXISTS ix_events_who ON events(who)",
"CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id)",
"CREATE TABLE IF NOT EXISTS reviews(id INTEGER PRIMARY KEY AUTOINCREMENT, product_id TEXT NOT NULL, user_id TEXT NOT NULL, user_name TEXT, rating INTEGER NOT NULL, comment TEXT DEFAULT '', verified INTEGER DEFAULT 0, created INTEGER, UNIQUE(product_id, user_id))",
"CREATE INDEX IF NOT EXISTS ix_reviews_product ON reviews(product_id)",
"CREATE TABLE IF NOT EXISTS support_msgs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, from_who TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL, read_admin INTEGER DEFAULT 0)",
"CREATE INDEX IF NOT EXISTS ix_support_user ON support_msgs(user_id, id)"
];

/* ---------- أدوات ---------- */
const q = (s, a) => { const c = als.getStore(); return c ? c.q(s, a) : DB.q(s, a) };
const all = (s, ...a) => q(s, a);
const one = async (s, ...a) => (await q(s, a))[0];
const run = async (s, ...a) => { await q(s, a) };
let chain = Promise.resolve();
function tx(f) {   // معاملة واحدة في كل مرة (خادم واحد)، وإذا كنا داخل معاملة نكمل فيها
  if (als.getStore()) return f();
  const job = chain.then(async () => {
    const c = DB.stream();
    try { await c.q('BEGIN IMMEDIATE', []); const r = await als.run(c, f); await c.q('COMMIT', []); await c.close(); return r }
    catch (e) { try { await c.q('ROLLBACK', []) } catch (_) {} try { await c.close() } catch (_) {} throw e }
  });
  chain = job.catch(() => {}); return job;
}
function bad(m, s) { const e = new Error(m); e.status = s || 400; return e }
const uid = () => crypto.randomUUID();
const rnd = n => crypto.randomBytes(n).toString('hex');
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const hp = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y) };
const dg = s => String(s || '').replace(/[٠-٩]/g, c => c.charCodeAt(0) - 1632).replace(/[۰-۹]/g, c => c.charCodeAt(0) - 1776);
const M = f => f / 1000 + ' د.أ';
const split = (total, ship, bps) => { const c = Math.round((total - (ship || 0)) * (bps ?? COMM_BPS) / 10000); return { commission: c, seller: total - c } };
function emo(s, c) { return ({ 'أحذية': '👟', 'إكسسوارات': '🕶️', 'ملابس': '👕', 'كتب': '📚', 'قرطاسية': '✏️', 'مطبخ': '🍳', 'تنظيف': '🧽', 'مفروشات': '🛏️', 'ديكور': '🏺', 'أجهزة منزلية': '🔌' })[c] || ({ home: '🏠', books: '📚', food: '🍽️', courses: '🎓', clothes: '👕' })[s] || '📦' }

/* ---------- المستخدمون والجلسات ---------- */
async function sinfo(id) { const u = await one('SELECT name,store_name FROM users WHERE id=?', id); return u ? { name: u.store_name || u.name } : { name: 'خياري-Mychoice' } }
function pub(u) { return { id: u.id, name: u.name, phone: u.phone || '', username: u.username || '', admin: !!u.admin, merchant: !!(u.merchant || u.admin), staff: !!u.staff, payout_to: u.payout_to || '', store_name: u.store_name || '', commission_pct: (u.commission_bps ?? COMM_BPS) / 100 } }
function auth(u) { if (!u) throw bad('سجّل الدخول أولاً', 401); return u }
function adm(u) { if (!auth(u).admin) throw bad('للمسؤول فقط', 403) }
function staffOrAdmin(u) { if (!(auth(u).admin || u.staff)) throw bad('لموظف المراجعة أو المسؤول فقط', 403) }
function mrc(u) { if (!(auth(u).merchant || u.admin)) throw bad('هذا الحساب غير مخصص لرفع المنتجات', 403) }
async function mkSession(userId) { const t = rnd(32); await run('INSERT INTO sessions(th,user_id,created) VALUES(?,?,?)', sha(t), userId, Date.now()); return t }
async function userByToken(t) { if (!t) return null; return await one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.th=? AND s.created>?', sha(t), Date.now() - SESSION_DAYS * 864e5) || null }

/* ---------- الطلبات والضمان ---------- */
const rowOrd = r => r && Object.assign({}, r, { items: JSON.parse(r.items), delivery: JSON.parse(r.delivery) });
async function ord(id) { const o = rowOrd(await one('SELECT * FROM orders WHERE id=?', id)); if (!o) throw bad('الطلب غير موجود', 404); return o }
function saveOrd(o) { return run('UPDATE orders SET status=?,shipped_at=?,received_at=?,released_at=?,pay_ref=? WHERE id=?', o.status, o.shipped_at ?? null, o.received_at ?? null, o.released_at ?? null, o.pay_ref ?? null, o.id) }
function log(oid, who, msg) { return run('INSERT INTO events(order_id,who,msg,ts) VALUES(?,?,?,?)', oid, who, msg, Date.now()).then(() => { notifyPush(who, msg).catch(() => {}) }) }
// إشعار على الهاتف: يُرسل بعد الحفظ، ولا يُنتظر، ولا يوقف الطلب إن فشل
async function notifyPush(who, msg, only) {
  if (!VAPID) return;
  const subs = who === 'admin'
    ? await DB.q('SELECT s.* FROM push_subs s JOIN users u ON u.id=s.user_id WHERE u.admin=1', [])
    : /^(buyer|seller):/.test(who) ? await DB.q('SELECT * FROM push_subs WHERE user_id=?', [who.split(':')[1]]) : [];
  const text = JSON.stringify({ title: 'خياري', body: String(msg).slice(0, 180), url: '/' });
  for (const s of subs) {
    if (only && s.endpoint !== only) continue;
    try {
      const st = await push.sendPush(s, text, VAPID, PUSH_SUBJECT);
      if (st === 404 || st === 410) await DB.q('DELETE FROM push_subs WHERE endpoint=?', [s.endpoint]);
    } catch (e) { console.error('push failed', e.message) }
  }
}
async function post(oid, acc, amt, kind) { if (await one('SELECT 1 x FROM ledger WHERE order_id=? AND account=? AND kind=?', oid, acc, kind)) throw bad('قيد مكرر', 409); await run('INSERT INTO ledger(order_id,account,amount,kind,ts) VALUES(?,?,?,?,?)', oid, acc, amt, kind, Date.now()) }
function st(o, from, to, col) { if (o.status != from) throw bad('لا تسمح حالة الطلب بهذه العملية', 409); o.status = to; if (col) o[col] = Date.now() }
async function announce(o) {
  const d = o.delivery, it = o.items, s = o.id.slice(0, 6);
  await log(o.id, 'seller:' + o.seller, '🛎️ طلب جديد #' + s + ': ' + it.map(x => x.qty + '×' + x.name).join('، ') + ' | الإجمالي ' + M(o.total) + ' | ' + (o.method == 'card' ? 'فيزا (محجوز بالضمان)' : 'كاش عند الاستلام') + ' | ' + (d.mode == 'pick' ? 'استلام من المتجر' : 'توصيل') + ' | ' + (d.name || '') + ' ' + (d.phone || '') + ' | العنوان: ' + (d.address || '-') + ' | الموقع: ' + (d.location || '-') + ' | ملاحظات: ' + (d.note || '-'));
  await log(o.id, 'buyer:' + o.buyer, '✅ تم استلام طلبك #' + s + ' وهو قيد المعالجة');
  if (it.every(x => !x.phys)) { st(o, 'FUNDED', 'SHIPPED', 'shipped_at'); await log(o.id, 'buyer:' + o.buyer, '⬇️ منتجك الرقمي جاهز (#' + s + '). اضغط «تأكيد الاستلام» بعد التحقق منه') }
}
async function fund(o) { if (o.status != 'PENDING') return; st(o, 'PENDING', 'FUNDED'); await post(o.id, 'external:buyer', -o.total, 'fund'); await post(o.id, 'escrow', o.total, 'fund'); await announce(o) }
async function release(id, from) {
  from = from || ['SHIPPED']; const o = await ord(id); if (!from.includes(o.status)) throw bad('لا تسمح حالة الطلب بهذه العملية', 409);
  const r = split(o.total, o.shipping, o.comm_bps), s = id.slice(0, 6);
  if (o.method == 'card') {
    await post(id, 'escrow', -o.total, 'release'); await post(id, 'platform:commission', r.commission, 'commission'); await post(id, 'seller:' + o.seller, r.seller, 'seller_net');
    await run('INSERT INTO payouts(order_id,seller,amount,status,ref) VALUES(?,?,?,?,?)', id, o.seller, r.seller, 'PENDING', 'po_' + uid());
  } else { await post(id, 'platform:commission', r.commission, 'commission'); await post(id, 'seller:' + o.seller, -r.commission, 'commission_due') }
  o.status = 'RELEASED'; o.received_at = o.received_at || Date.now(); o.released_at = Date.now(); await saveOrd(o);
  await log(id, 'buyer:' + o.buyer, '📦 تم تأكيد استلام طلبك #' + s + ' وحُفظ في النظام');
  await log(id, 'seller:' + o.seller, '📦 أكّد الزبون استلام #' + s + '. ' + (o.method == 'card' ? 'مستحقاتك المعلّقة للتحويل: ' + M(r.seller) : 'الدفع كاش، وعمولة المنصة ' + M(r.commission) + ' مسجّلة عليك'));
  await log(id, 'admin', '🏦 عمولة المنصة ' + M(r.commission) + ' من الطلب #' + s);
  if (o.method == 'card') await log(id, 'seller:' + o.seller, '💰 سيُحوَّل لك ' + M(r.seller) + ' (ثمن البضاعة بعد خصم العمولة)');
  return { commission: r.commission, seller: r.seller };
}
async function autoRelease() { const lim = Date.now() - AUTO_DAYS * 864e5; for (const r of await all("SELECT id FROM orders WHERE status='SHIPPED' AND shipped_at<?", lim)) { try { await tx(() => release(r.id)) } catch (e) { console.error('auto-release', e.message) } } }

/* ---------- بيانات تجريبية (تُضاف مرة واحدة فقط) ---------- */
async function seed() {
  var S = async function (s, rows) { for (const r of rows) { await run('INSERT INTO products(id,seller,store,name,descr,cat,price,was,emoji,phys,grp,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', uid(), 'demo', s, r[0], r[1], r[4], r[2] * 1000, (r[5] || 0) * 1000, r[3], s == 'courses' ? 0 : 1, r[6] || '', Date.now()) } };
 await S('clothes',[['تيشرت قطن رجالي','أبيض ناعم',12,'👕','ملابس',0,'رجالي'],['جاكيت جينز ستاتي','شتوي مع بطانة',38,'🧥','ملابس',45,'ستاتي'],['فستان سهرة','قماش فاخر',48,'👗','ملابس',0,'ستاتي'],['بنطلون كارغو','جيوب جانبية',27,'👖','ملابس',0,'رجالي'],['طقم أطفال قطن','قطعتان ناعمتان',14,'👶','ملابس',0,'أطفال'],['حذاء رياضي رجالي','خفيف ومريح',45,'👟','أحذية',55,'رجالي'],['صندل نسائي','مريح للصيف',18,'👡','أحذية',0,'ستاتي'],['حذاء مدرسي أطفال','متين ومريح',22,'🥾','أحذية',0,'أطفال'],['شنطة ظهر','مقاومة للماء',24,'🎒','إكسسوارات',30],['نظارة شمس','حماية UV400',16,'🕶️','إكسسوارات'],['ساعة يد','ستانلس ستيل',35,'⌚','إكسسوارات']]);
 await S('home',[['طقم قدور ستانلس','٥ قطع',42,'🍲','مطبخ',55],['مكنسة كهربائية','قوة شفط عالية',65,'🧹','أجهزة منزلية'],['طقم أغطية سرير','قطن ١٠٠٪',30,'🛏️','مفروشات',38],['مزهرية ديكور','سيراميك',12,'🏺','ديكور'],['طقم صحون','١٨ قطعة',28,'🍽️','مطبخ'],['مجموعة تنظيف','ممسحة ودلو',15,'🧽','تنظيف']]);
 await S('books',[['رواية عربية','غلاف فني',9,'📖','كتب'],['كتاب تطوير الذات','طبعة جديدة',11,'📚','كتب',14],['طقم أقلام ملونة','١٢ لون',4,'🖍️','قرطاسية'],['دفتر ملاحظات','٢٠٠ ورقة',3,'📓','قرطاسية'],['حقيبة مدرسية','مريحة للظهر',20,'🎒','مستلزمات مدرسية',26]]);
 await S('courses',[['كورس انستقرام','من الصفر للاحتراف',29,'📱','تسويق',39],['مونتاج فيديو','على الجوال',19,'🎬','تصميم'],['أساسيات التصميم','خطوط وألوان',24,'🎨','تصميم'],['إنجليزي للمبتدئين','٣٠ درس قصير',15,'🔤','لغات'],['تداول للمبتدئين','إدارة مخاطر',35,'📈','مالية',49],['إدارة المشاريع','أدوات وخطط',32,'🗂️','مالية'],['كتاب إلكتروني','دليل البدء PDF',8,'📘','تسويق'],['بودكاست مسجّل','١٢ حلقة',11,'🎧','لغات']]);
 await S('other',[['علبة هدية','تغليف لأي مناسبة',10,'🎁','عام']])}

// [cat, store, emoji, base names, grp]
const BULK_CATS = [
  ["لأجلكم فقط", "other", "🎁", ["باقة هدايا", "عرض خاص", "صندوق مفاجآت"], ""],
  ["جديد في", "other", "✨", ["منتج جديد", "إصدار جديد", "تشكيلة جديدة"], ""],
  ["ملابس نسائية", "clothes", "👗", ["فستان صيفي", "بلوزة كاجوال", "تنورة أنيقة"], "ستاتي"],
  ["مقاسات كبيرة", "clothes", "👚", ["قميص مقاسات كبيرة", "بنطلون واسع", "تيشيرت مقاس كبير"], ""],
  ["الأطفال", "clothes", "🧸", ["بدلة أطفال", "تيشيرت أطفال", "فستان بناتي"], "أطفال"],
  ["الملابس الرجالية", "clothes", "👔", ["قميص رجالي", "بنطلون جينز", "جاكيت رجالي"], "رجالي"],
  ["ملابس داخلية وملابس نوم", "clothes", "🩲", ["طقم نوم قطن", "بيجامة ناعمة", "شورت داخلي"], ""],
  ["المنزل والمعيشة", "home", "🛋️", ["وسادة ديكور", "شمعة معطرة", "سجادة صغيرة"], ""],
  ["أحذية", "clothes", "👟", ["حذاء رياضي", "صندل صيفي", "حذاء رسمي"], ""],
  ["الصحة و الجمال", "other", "💄", ["كريم ترطيب", "عطر فاخر", "شامبو طبيعي"], ""],
  ["الأطفال والأمومة", "other", "🍼", ["زجاجة رضاعة", "عربة أطفال صغيرة", "مناشف أطفال"], ""],
  ["مجوهرات واكسسوارات", "other", "💍", ["خاتم فضة", "سلسال ذهبي", "أقراط أنيقة"], ""],
  ["الحقائب والأمتعة", "other", "🎒", ["حقيبة ظهر", "حقيبة سفر", "محفظة جلد"], ""],
  ["الرياضة والأنشطة الخارجية", "other", "⚽", ["كرة قدم", "حبل قفز", "خيمة تخييم"], ""],
  ["منسوجات منزلية", "home", "🛏️", ["مفرش سرير", "منشفة حمام", "ستارة غرفة"], ""],
  ["هواتف خلوية و إكسسوارات", "other", "📱", ["غطاء هاتف", "سماعة لاسلكية", "شاحن سريع"], ""],
  ["إلكترونيات", "other", "🔌", ["سماعة بلوتوث", "ساعة ذكية", "مكبر صوت"], ""],
  ["الألعاب", "other", "🧩", ["مكعبات تركيب", "دمية ناعمة", "لعبة تعليمية"], ""],
  ["أدوات وتحسين المنزل", "home", "🔧", ["مجموعة أدوات", "مصباح LED", "خزانة تنظيم"], ""],
  ["لوازم مدرسية ومكتبية", "books", "✏️", ["دفتر ملاحظات", "أقلام ملونة", "حقيبة مدرسية"], ""],
  ["أجهزة", "home", "🔌", ["خلاط كهربائي", "مكواة بخار", "مروحة صغيرة"], ""],
  ["السيارات", "other", "🚗", ["معطر سيارة", "غطاء مقعد", "كاميرا ركن"], ""],
  ["مستلزمات الحيوانات الأليفة", "other", "🐾", ["طعام قطط", "مقود كلاب", "سرير حيوانات"], ""],
];
const DEMO50 = [["clothes", "قميص رسمي أزرق", "ياقة كلاسيك", 16, "👔", "ملابس", 0, "رجالي"], ["clothes", "بلوزة صيفية", "قماش خفيف", 13, "👚", "ملابس", 0, "ستاتي"], ["clothes", "عباية مطرّزة", "تطريز ناعم", 55, "🥻", "ملابس", 70, "ستاتي"], ["clothes", "جوارب قطن", "٥ أزواج", 4, "🧦", "ملابس", 0, "رجالي"], ["clothes", "وشاح صوف", "ناعم ودافئ", 9, "🧣", "إكسسوارات", 0, "ستاتي"], ["clothes", "قفازات شتوية", "بطانة فرو", 6, "🧤", "إكسسوارات", 0, "رجالي"], ["clothes", "كاب رياضي", "قابل للتعديل", 7, "🧢", "إكسسوارات", 0, "رجالي"], ["clothes", "قبعة قش", "للصيف والبحر", 11, "👒", "إكسسوارات", 0, "ستاتي"], ["clothes", "حذاء كعب", "أنيق للمناسبات", 32, "👠", "أحذية", 0, "ستاتي"], ["clothes", "حذاء مسطح", "مريح طوال اليوم", 19, "🥿", "أحذية", 0, "ستاتي"], ["clothes", "حذاء رسمي جلد", "جلد طبيعي", 40, "👞", "أحذية", 50, "رجالي"], ["clothes", "شنطة يد جلد", "مع حزام كتف", 35, "👜", "إكسسوارات", 42, "ستاتي"], ["clothes", "ساعة يد", "مقاومة للماء", 48, "⌚", "إكسسوارات", 60, "رجالي"], ["home", "طقم سكاكين", "٦ قطع ستانلس", 18, "🔪", "مطبخ", 0, ""], ["home", "ركوة قهوة", "نحاس تقليدي", 12, "☕", "مطبخ", 0, ""], ["home", "إبريق شاي", "سيراميك مع غطاء", 10, "🫖", "مطبخ", 0, ""], ["home", "مقلاة غير لاصقة", "٢٨ سم", 17, "🍳", "مطبخ", 22, ""], ["home", "خلاط كهربائي", "١٥٠٠ واط", 34, "🔌", "أجهزة منزلية", 40, ""], ["home", "مصباح ليد", "إضاءة دافئة", 8, "💡", "ديكور", 0, ""], ["home", "كرسي خشب", "متين وأنيق", 45, "🪑", "عام", 55, ""], ["home", "طقم مخدات", "٤ قطع مزخرفة", 15, "🛋️", "مفروشات", 0, ""], ["home", "مرآة جدارية", "إطار ذهبي", 26, "🪞", "ديكور", 0, ""], ["home", "شموع معطرة", "٣ روائح", 9, "🕯️", "ديكور", 0, ""], ["home", "سلة غسيل", "قابلة للطي", 11, "🧺", "تنظيف", 0, ""], ["home", "سائل جلي", "ليمون ١ لتر", 3, "🧴", "تنظيف", 0, ""], ["books", "رواية تاريخية", "غلاف مقوى", 8, "📕", "كتب", 0, ""], ["books", "كتاب طبخ", "٢٠٠ وصفة", 12, "📗", "كتب", 15, ""], ["books", "أقلام رصاص", "علبة ١٢ قلم", 2, "✏️", "قرطاسية", 0, ""], ["books", "قلم حبر", "فاخر مع علبة", 6, "🖊️", "قرطاسية", 0, ""], ["books", "طقم هندسة", "مسطرة ومنقلة وفرجار", 5, "📐", "أدوات مكتبية", 0, ""], ["books", "مفكرة", "غلاف جلدي", 4, "🗒️", "أدوات مكتبية", 0, ""], ["books", "آلة حاسبة", "علمية للطلاب", 9, "🧮", "مستلزمات مدرسية", 0, ""], ["food", "كرواسون", "بالزبدة ٤ قطع", 3, "🥐", "مخبوزات", 0, ""], ["food", "خبز صاج", "طازج ١ كيلو", 1, "🥖", "مخبوزات", 0, ""], ["food", "كيكة شوكولاتة", "حجم عائلي", 15, "🍰", "حلا", 18, ""], ["food", "دونات", "٦ قطع بنكهات", 6, "🍩", "حلا", 0, ""], ["food", "بطاطا مقلية", "حصة كبيرة", 3, "🍟", "وجبات", 0, ""], ["food", "تاكو لحم", "٣ قطع", 6, "🌮", "وجبات", 0, ""], ["food", "معكرونة بالصلصة", "مع جبنة", 8, "🍝", "وجبات", 0, ""], ["food", "مسحب دجاج", "مع صوص", 8, "🍗", "وجبات", 0, ""], ["food", "مشروب غازي", "٦ علب", 4, "🥤", "مشروبات", 0, ""], ["food", "شاي أخضر", "٢٠ كيس", 3, "🍵", "مشروبات", 0, ""], ["food", "عصير فراولة", "طبيعي", 3, "🍓", "مشروبات", 0, ""], ["courses", "برمجة بايثون", "للمبتدئين", 39, "💻", "عام", 49, ""], ["courses", "تصوير بالجوال", "احترف صورك", 21, "📸", "تصميم", 0, ""], ["courses", "فرنسي للمبتدئين", "٢٠ درس", 17, "🇫🇷", "لغات", 0, ""], ["courses", "ادخار واستثمار", "خطوة بخطوة", 27, "💰", "مالية", 35, ""], ["courses", "مهارات التواصل", "للعمل والحياة", 18, "🧠", "عام", 0, ""], ["courses", "كتابة محتوى", "للسوشيال ميديا", 22, "✍️", "تسويق", 0, ""], ["other", "بالونات حفلات", "٥٠ بالون ملون", 6, "🎈", "عام", 0, ""]];
async function init() {
  await DB.batch(SCHEMA);
  try { await run('ALTER TABLE products ADD COLUMN stock INTEGER') } catch (_) {}
  try { await run("ALTER TABLE products ADD COLUMN colors TEXT DEFAULT ''") } catch (_) {}
  try { await run("ALTER TABLE products ADD COLUMN approved INTEGER DEFAULT 1") } catch (_) {}
  try { await run("ALTER TABLE users ADD COLUMN staff INTEGER DEFAULT 0") } catch (_) {}
  try { await run("ALTER TABLE products ADD COLUMN reject_note TEXT DEFAULT ''") } catch (_) {}
  try { await run("ALTER TABLE products ADD COLUMN flash_price INTEGER DEFAULT 0") } catch (_) {}
  try { await run("ALTER TABLE products ADD COLUMN flash_end INTEGER DEFAULT 0") } catch (_) {}
  try { await run("ALTER TABLE users ADD COLUMN commission_bps INTEGER") } catch (_) {}
  try { await run("ALTER TABLE orders ADD COLUMN comm_bps INTEGER") } catch (_) {}
  await run("CREATE TABLE IF NOT EXISTS push_subs(endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created INTEGER)");
  await run("CREATE INDEX IF NOT EXISTS ix_push_user ON push_subs(user_id)");
  {
    let vr = await one("SELECT v FROM meta WHERE k='vapid'");
    if (!vr) { await run("INSERT INTO meta(k,v) VALUES('vapid',?)", JSON.stringify(push.genVapid())); vr = await one("SELECT v FROM meta WHERE k='vapid'") }
    VAPID = JSON.parse(vr.v);
  }
  if (!(await one("SELECT v FROM meta WHERE k='seeded'"))) await tx(async () => { await seed(); await run("INSERT INTO meta(k,v) VALUES('seeded','1')") });
  await run("UPDATE users SET name='صاحب المنصة' WHERE admin=1 AND name='المسؤول'");
  if (!(await one('SELECT 1 x FROM users WHERE admin=1'))) {
    const pw = process.env.ADMIN_PASSWORD || rnd(5), salt = rnd(8), h = await hp(pw, salt);
    await run('INSERT INTO users(id,name,username,salt,pw,admin,merchant,created) VALUES(?,?,?,?,?,1,1,?)', uid(), 'المسؤول', 'admin', salt, h, Date.now());
    console.log('\n=== تم إنشاء حساب المسؤول ===\nاسم المستخدم: admin\nكلمة السر: ' + pw + (process.env.ADMIN_PASSWORD ? '' : '\n(احفظها الآن، لن تظهر مرة أخرى)') + '\n');
  }
}

/* ---------- حماية من التخمين ---------- */
const tries = new Map();
function limit(key, max, ms) { const now = Date.now(), t = (tries.get(key) || []).filter(x => now - x < ms); if (t.length >= max) throw bad('محاولات كثيرة، انتظر قليلاً ثم أعد المحاولة', 429); t.push(now); tries.set(key, t) }
setInterval(() => { const now = Date.now(); for (const [k, v] of tries) if (!v.some(x => now - x < 36e5)) tries.delete(k); run('DELETE FROM sessions WHERE created<?', now - SESSION_DAYS * 864e5).catch(e => console.error('cleanup', e.message)) }, 36e5).unref();

/* ---------- البانرات المجدولة ---------- */
function effective(x) {
  if (x.flash_end && x.flash_end > Date.now() && x.flash_price > 0 && x.flash_price < x.price) return { price: x.flash_price, was: x.price, deal_end: x.flash_end };
  return { price: x.price, was: x.was, deal_end: 0 };
}
function amanToday() { return new Date(Date.now() + 3 * 36e5).toISOString().slice(0, 10) }
async function readBanners() {
  const r = await one("SELECT v FROM meta WHERE k='banners'"), all = r ? JSON.parse(r.v) : [], t = amanToday();
  const kept = all.filter(b => !(b.to && t > b.to));
  if (kept.length !== all.length) await run("INSERT OR REPLACE INTO meta(k,v) VALUES('banners',?)", JSON.stringify(kept));
  return kept;
}

/* ---------- خدمة العملاء (شات + رد آلي) ---------- */
const SUP_ACTIONS = { track: 'وين طلبي؟', damaged: 'المنتج وصل غلط أو تالف', payment: 'مشكلة بالدفع', human: 'كلمني أحد من الفريق' };
const SUP_OPEN = 'وسيتم الرد عليك من قبل الفريق لما يكون متاحاً.';
const SUP_CLOSED = 'سيتم الرد عليك من قبل فريق خدمة العملاء من الساعة 8 إلى الساعة 4.';
// الدوام بتوقيت عمّان (UTC+3): من ٨ الصباح حتى ٤ العصر، ما عدا الجمعة
function supIsOpen() { const d = new Date(Date.now() + 3 * 36e5), day = d.getUTCDay(), h = d.getUTCHours(); return day !== 5 && h >= 8 && h < 16 }
function supTail() { return supIsOpen() ? SUP_OPEN : SUP_CLOSED }
async function supThread(uid) { return (await all('SELECT id,from_who,body,ts FROM support_msgs WHERE user_id=? ORDER BY id DESC LIMIT 60', uid)).reverse() }
async function supBot(u, act) {
  if (act == 'track') {
    const rows = await all('SELECT id,status FROM orders WHERE buyer=? ORDER BY created DESC LIMIT 3', u.id);
    if (!rows.length) return 'لم يتم العثور على طلبات في حسابك. في حال تم الطلب من حساب آخر، يُرجى تسجيل الدخول إليه.';
    const L = { PENDING: 'بانتظار الدفع', FUNDED: 'مدفوع وبانتظار الشحن', SHIPPED: 'تم الشحن', RELEASED: 'تم الاستلام', DISPUTED: 'نزاع مفتوح', REFUNDED: 'أُعيد المبلغ' };
    return 'آخر طلباتك:\n' + rows.map(r => '• #' + r.id.slice(0, 6) + ': ' + (L[r.status] || r.status)).join('\n') + '\n\nتفاصيل كل طلب متوفرة في صفحة "طلباتي" داخل حسابك.';
  }
  if (act == 'damaged') return 'نأسف لذلك. من صفحة "طلباتي"، افتح الطلب واضغط «⚠️ لم أستلمه / مشكلة بالطلب»، وسيتم مراجعة الموضوع من قبل الفريق. إذا لم يصل الطلب بعد، يُرجى الضغط على «كلمني أحد من الفريق». ' + supTail();
  if (act == 'payment') return 'إذا كان الدفع نقداً عند الاستلام، فلا يوجد مبلغ يُدفع إلكترونياً الآن. إذا كانت هناك مشكلة في المبلغ، يُرجى الضغط على «كلمني أحد من الفريق». ' + supTail();
  if (act == 'human') return 'تم تحويل رسالتك إلى فريق خدمة العملاء. ' + supTail();
  return 'تم استلام رسالتك. ' + supTail();
}

/* ---------- واجهة API ---------- */
async function api(m, url, p, b, u, ip) {
  const q = url.searchParams; let mt;
  if (p == '/api/config') return { zones: AMMAN, mock: MOCK_PAY, card: MOCK_PAY, cash: CASH_ON, commissionPct: COMM_BPS / 100 };

  if (m == 'POST' && p == '/api/ping') {
    const id = String(b.id || '');
    if (/^[\w-]{8,40}$/.test(id)) await run('INSERT INTO devices(id,first,last,visits,standalone) VALUES(?,?,?,1,?) ON CONFLICT(id) DO UPDATE SET last=excluded.last, visits=visits+1, standalone=MAX(standalone,excluded.standalone)', id, Date.now(), Date.now(), b.standalone ? 1 : 0);
    return { ok: true };
  }
  if (m == 'POST' && p == '/api/register') {
    limit('reg:' + ip, 20, 36e5);
    const name = String(b.name || '').trim().slice(0, 60), phone = dg(b.phone).replace(/\D/g, ''), pw = String(b.password || '');
    if (!name || phone.length < 8 || phone.length > 15 || pw.length < 6 || pw.length > 200) throw bad('اكتب الاسم ورقم جوال صحيح وكلمة سر لا تقل عن ٦ أحرف');
    if (await one('SELECT 1 x FROM users WHERE phone=?', phone)) throw bad('الرقم مسجّل، سجّل الدخول', 409);
    const salt = rnd(8), h = await hp(pw, salt), id = uid();
    await run('INSERT INTO users(id,name,phone,salt,pw,admin,merchant,created) VALUES(?,?,?,?,?,0,0,?)', id, name, phone, salt, h, Date.now());
    return { token: await mkSession(id), user: pub(await one('SELECT * FROM users WHERE id=?', id)) };
  }
  if (m == 'POST' && p == '/api/login') {
    const idr = dg(String(b.phone || '').trim()).toLowerCase().slice(0, 60), isnum = /^[\d\s+\-()]+$/.test(idr), key = isnum ? idr.replace(/\D/g, '') : idr;
    if (!key) throw bad('الرقم أو كلمة السر غير صحيحة', 401);
    limit('login:' + key, 10, 9e5); limit('loginip:' + ip, 60, 9e5);
    const lu = await one(isnum ? 'SELECT * FROM users WHERE phone=?' : 'SELECT * FROM users WHERE username=?', key);
    const h = await hp(String(b.password || '').slice(0, 200), lu ? lu.salt : '0000000000000000');
    if (!lu || !same(h, lu.pw)) throw bad('الرقم أو كلمة السر غير صحيحة', 401);
    tries.delete('login:' + key);
    return { token: await mkSession(lu.id), user: pub(lu) };
  }
  if (m == 'POST' && p == '/api/logout') { await run('DELETE FROM sessions WHERE th=?', sha(b._tok || '')); return { ok: true } }
  if (p == '/api/me') {
    auth(u);
    if (m == 'PUT') { await run('UPDATE users SET payout_to=?,store_name=? WHERE id=?', String(b.payout_to || '').trim().slice(0, 80), String(b.store_name || '').trim().slice(0, 60), u.id); return { ok: true } }
    return { user: pub(await one('SELECT * FROM users WHERE id=?', u.id)) };
  }
  if (m == 'GET' && p == '/api/products') {
    const MI = q.get('mine') === '1' && u && u.merchant ? 1 : 0, ADM = u && u.admin ? 1 : 0, UID = u ? u.id : '';
    return { products: (await all("SELECT p.id,p.seller,p.store,p.name,p.descr,p.cat,p.price,p.was,p.emoji,p.phys,p.grp,p.created,p.stock,p.colors,p.approved,p.reject_note,p.flash_price,p.flash_end,(p.image IS NOT NULL) AS hasImg,(SELECT COUNT(*) FROM reviews r WHERE r.product_id=p.id) AS rcount,(SELECT ROUND(AVG(r.rating),1) FROM reviews r WHERE r.product_id=p.id) AS ravg,COALESCE(NULLIF(u.store_name,''),u.name,'خياري-Mychoice') AS sname FROM products p LEFT JOIN users u ON u.id=p.seller WHERE ((?=1 AND p.seller=?) OR (?=0 AND (p.approved=1 OR ?=1) AND (p.stock IS NULL OR p.stock>0 OR p.seller=? OR ?=1))) ORDER BY p.created DESC, p.rowid DESC", MI, UID, MI, ADM, UID, ADM)).map(x => { const e = effective(x); return Object.assign(x, { hasImg: !!x.hasImg, colors: colorsOf(x.colors), price: e.price, was: e.was, deal_end: e.deal_end }); }) };
  }
  if (m == 'POST' && (mt = /^\/api\/products\/([^/]+)\/flash$/.exec(p))) {
    auth(u);
    const row = await one('SELECT id,seller,price FROM products WHERE id=?', mt[1]);
    if (!row) throw bad('المنتج غير موجود', 404);
    if (row.seller != u.id && !u.admin) throw bad('غير مسموح', 403);
    const pct = Math.round(Number(b.pct));
    if (!(pct >= 0 && pct <= 90)) throw bad('نسبة الخصم بين ٠ و٩٠');
    if (pct === 0) { await run('UPDATE products SET flash_price=0, flash_end=0 WHERE id=?', row.id); return { ok: true, deal_end: 0 }; }
    const hrs = Math.round(Number(b.hours) || 1);
    if (!(hrs >= 1 && hrs <= 720)) throw bad('مدة العرض بين ساعة و٣٠ يوم');
    const end = Date.now() + hrs * 36e5, fp = Math.round(row.price * (100 - pct) / 100);
    await run('UPDATE products SET flash_price=?, flash_end=? WHERE id=?', fp, end, row.id);
    return { ok: true, deal_end: end };
  }
  if (m == 'POST' && p == '/api/products') {
    mrc(u);
    const pn = String(b.name || '').trim().slice(0, 80), price = Number(b.price), was = Number(b.was) || 0, store = b.store;
    if (!pn || !Number.isInteger(price) || price < 100 || price > 1e8 || !STORES.includes(store)) throw bad('بيانات المنتج غير صحيحة');
    const stock = store == 'courses' ? null : Number(b.stock);
    if (store != 'courses' && (!Number.isInteger(stock) || stock < 1 || stock > 9999)) throw bad('اكتب الكمية المتوفرة من المنتج (من 1 إلى 9999)');
    const colIn = (Array.isArray(b.colors) ? b.colors : []).slice(0, 12).map(c => ({ n: String(c && c.n || '').replace(/[|]/g, '').trim().slice(0, 20), h: c && /^#[0-9a-f]{6}$/i.test(c.h) ? c.h : '#999999', img: c && typeof c.img == 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(c.img) && c.img.length < 2e5 ? c.img : null })).filter(c => c.n);
    const cols = colIn.map(c => ({ n: c.n, h: c.h, hasImg: !!c.img }));
    const img = typeof b.image == 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(b.image) && b.image.length < 7e5 ? b.image : null, id = uid();
    await run('INSERT INTO products(id,seller,store,name,descr,cat,price,was,emoji,phys,grp,image,created,stock,colors,approved) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, u.id, store, pn, String(b.descr || '').slice(0, 160), String(b.cat || 'عام').slice(0, 30), price, was > price ? was : 0, emo(store, b.cat), store == 'courses' ? 0 : 1, String(b.grp || '').slice(0, 12), img, Date.now(), stock, JSON.stringify(cols), u.admin ? 1 : 0);
    for (let ci = 0; ci < colIn.length; ci++) if (colIn[ci].img) await run('INSERT INTO color_images(product_id,idx,image) VALUES(?,?,?)', id, ci, colIn[ci].img);
    return { id, pending: !u.admin };
  }
  if (m == 'POST' && (mt = /^\/api\/staff\/products\/([^/]+)\/reject$/.exec(p))) {
    staffOrAdmin(u);
    const note = String(b.note || '').trim().slice(0, 200);
    if (!note) throw bad('اكتب سبب الرفض');
    const rp = await one('SELECT seller,name FROM products WHERE id=?', mt[1]);
    if (!rp) throw bad('المنتج غير موجود', 404);
    await run('UPDATE products SET approved=2, reject_note=? WHERE id=?', note, mt[1]);
    await log('product:' + mt[1], 'seller:' + rp.seller, '❌ رُفض منتجك «' + rp.name + '»: ' + note + ' (عدّله وأعد إرساله)');
    return { ok: true };
  }
  if (m == 'GET' && p == '/api/staff/pending') {
    staffOrAdmin(u);
    return { products: await all('SELECT id,name,price,cat FROM products WHERE approved=0 ORDER BY created DESC LIMIT 50') };
  }
  if (m == 'POST' && (mt = /^\/api\/admin\/products\/([^/]+)\/approve$/.exec(p))) {
    staffOrAdmin(u);
    const ap = await one('SELECT seller,name FROM products WHERE id=?', mt[1]);
    if (!ap) throw bad('المنتج غير موجود', 404);
    await run("UPDATE products SET approved=1, reject_note='' WHERE id=?", mt[1]);
    await log('product:' + mt[1], 'seller:' + ap.seller, '✅ تمت الموافقة على منتجك «' + ap.name + '» ونُشر في المتجر');
    return { ok: true };
  }
  if (m == 'PUT' && (mt = /^\/api\/products\/([^/]+)\/stock$/.exec(p))) {
    const pr = await one('SELECT seller,store FROM products WHERE id=?', mt[1]); if (!pr || (pr.seller != auth(u).id && !u.admin)) throw bad('غير مسموح', 403);
    const n = Number(b.stock); if (pr.store == 'courses') throw bad('المنتجات الرقمية بدون كمية');
    if (!Number.isInteger(n) || n < 0 || n > 9999) throw bad('اكتب كمية صحيحة (0 إلى 9999)');
    await run('UPDATE products SET stock=? WHERE id=?', n, mt[1]); return { ok: true, stock: n };
  }
  if (m == 'DELETE' && (mt = /^\/api\/products\/([^/]+)$/.exec(p))) {
    const pr = await one('SELECT seller FROM products WHERE id=?', mt[1]); if (!pr || (pr.seller != auth(u).id && !u.admin)) throw bad('غير مسموح', 403);
    await run('DELETE FROM products WHERE id=?', mt[1]); await run('DELETE FROM color_images WHERE product_id=?', mt[1]); return { ok: true };
  }
  if (m == 'GET' && p == '/api/reviews') {
    const pid = String(q.get('product') || '');
    const rows = await all('SELECT id,user_id,user_name,rating,comment,verified,created FROM reviews WHERE product_id=? ORDER BY created DESC LIMIT 100', pid);
    const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const r of await all('SELECT rating,COUNT(*) AS c FROM reviews WHERE product_id=? GROUP BY rating', pid)) dist[r.rating] = Number(r.c);
    const count = Object.values(dist).reduce((a, c) => a + c, 0), avg = count ? Math.round(Object.entries(dist).reduce((a, [k, c]) => a + k * c, 0) / count * 10) / 10 : 0;
    return { count, avg, dist, reviews: rows.map(r => ({ id: r.id, name: r.user_name || 'زبون', rating: r.rating, comment: r.comment || '', verified: !!r.verified, created: r.created, mine: !!(u && u.id == r.user_id) })) };
  }
  if (m == 'POST' && p == '/api/reviews') {
    auth(u); limit('rv:' + u.id, 20, 36e5);
    const pid = String(b.product || ''), rating = Number(b.rating), comment = String(b.comment || '').trim().slice(0, 500);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw bad('اختر عدد النجوم من 1 إلى 5');
    const pp = await one('SELECT id,seller FROM products WHERE id=?', pid);
    if (!pp) throw bad('المنتج غير موجود', 404);
    if (pp.seller == u.id) throw bad('لا يمكنك تقييم منتجك');
    const ver = (await one("SELECT 1 x FROM orders WHERE buyer=? AND items LIKE ?", u.id, '%"id":"' + pid + '"%')) ? 1 : 0;
    await run('INSERT INTO reviews(product_id,user_id,user_name,rating,comment,verified,created) VALUES(?,?,?,?,?,?,?) ON CONFLICT(product_id,user_id) DO UPDATE SET rating=excluded.rating,comment=excluded.comment,verified=excluded.verified,user_name=excluded.user_name,created=excluded.created', pid, u.id, String(u.name || 'زبون').slice(0, 40), rating, comment, ver, Date.now());
    return { ok: true };
  }
  if (m == 'DELETE' && (mt = /^\/api\/reviews\/(\d+)$/.exec(p))) {
    auth(u);
    const r = await one('SELECT user_id FROM reviews WHERE id=?', Number(mt[1]));
    if (!r) throw bad('التقييم غير موجود', 404);
    if (r.user_id != u.id && !u.admin) throw bad('غير مسموح', 403);
    await run('DELETE FROM reviews WHERE id=?', Number(mt[1]));
    return { ok: true };
  }
  if (m == 'POST' && p == '/api/orders') {
    auth(u);
    const d = b.delivery || {}, method = b.pay == 'cash' ? 'cash' : 'card', groups = {};
    if (method == 'card' && !MOCK_PAY) throw bad('الدفع بالفيزا غير مفعّل حالياً، اختر الدفع كاش');
    if (method == 'cash' && !CASH_ON) throw bad('الدفع كاش متوقف، ادفع بالفيزا');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) throw bad('السلة فارغة');
    const dl = { mode: d.mode == 'pick' ? 'pick' : 'home', name: String(d.name || '').slice(0, 60), phone: String(d.phone || '').slice(0, 20), address: String(d.address || '').slice(0, 200), location: String(d.location || '').slice(0, 40), note: String(d.note || '').slice(0, 200) };
    return tx(async () => {
      const used = {};
      for (const i of b.items) {
        const pp = await one('SELECT id,seller,name,price,phys,stock,colors,approved,flash_price,flash_end FROM products WHERE id=?', String(i.id));
        if (!pp || pp.approved === 0 || pp.approved === 2 || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 50) throw bad('منتج أو كمية غير صحيحة');
        const pcl = colorsOf(pp.colors);
        if (pcl.length && !pcl.some(c => String(i.opt || '').split(' · ').includes(c.n))) throw bad('اختر لون المنتج "' + pp.name + '" قبل الطلب');
        if (pp.seller == u.id) throw bad('لا يمكنك شراء منتجك');
        used[pp.id] = (used[pp.id] || 0) + i.qty;
        if (pp.stock !== null && pp.stock !== undefined && pp.stock < used[pp.id]) throw bad(pp.stock > 0 ? 'الكمية المتوفرة من «' + pp.name + '» هي ' + pp.stock + ' فقط' : 'نفدت كمية «' + pp.name + '»');
        (groups[pp.seller] = groups[pp.seller] || []).push({ id: pp.id, name: pp.name, qty: i.qty, price: effective(pp).price, opt: String(i.opt || '').slice(0, 20), phys: pp.phys });
      }
      for (const pid of Object.keys(used)) await run('UPDATE products SET stock=stock-? WHERE id=? AND stock IS NOT NULL', used[pid], pid);
      const made = [];
      // أجرة توصيل واحدة لكل السلة مهما كان عدد التجار: تُحسب على مجموع المنتجات الملموسة وتُسجَّل على أول طلب ملموس
      const physSub = Object.values(groups).reduce((a, it) => a + it.filter(l => l.phys).reduce((s2, l) => s2 + l.qty * l.price, 0), 0);
      if (physSub > 0 && dl.mode != 'pick') { if (!AMMAN.includes(String(d.zone || ''))) throw bad('اختر منطقتك في عمان، التوصيل متوفر داخل عمان فقط حالياً'); dl.zone = String(d.zone); dl.slot = deliverySlot(dl.zone) }
      let feeLeft = physSub > 0 && dl.mode != 'pick' ? (physSub >= 5e4 ? 0 : 2000) : 0;
      for (const sl of Object.keys(groups)) {
        const items = groups[sl], sub = items.reduce((s, l) => s + l.qty * l.price, 0), phys = items.some(l => l.phys), ship = phys ? feeLeft : 0;
        if (phys) feeLeft = 0;
        const o = { id: uid(), buyer: u.id, seller: sl, items, delivery: dl, total: sub + ship, shipping: ship, status: method == 'cash' ? 'FUNDED' : 'PENDING', pay_ref: method == 'card' ? 'pay_' + uid() : null, method, created: Date.now(), shipped_at: null, received_at: null, released_at: null };
        const sr = await one('SELECT commission_bps FROM users WHERE id=?', sl); o.comm_bps = sr && sr.commission_bps != null ? sr.commission_bps : COMM_BPS;
        await run('INSERT INTO orders(id,buyer,seller,items,delivery,total,shipping,status,pay_ref,method,created,comm_bps) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', o.id, o.buyer, o.seller, JSON.stringify(items), JSON.stringify(dl), o.total, o.shipping, o.status, o.pay_ref, method, o.created, o.comm_bps);
        if (method == 'cash') { await announce(o); await saveOrd(o) }
        made.push(o);
      }
      return { orders: made.map(o => ({ id: o.id, total: o.total, shipping: o.shipping, payUrl: null })) };
    });
  }
  if (m == 'POST' && (mt = /^\/api\/dev\/pay\/([^/]+)$/.exec(p))) {
    if (!MOCK_PAY) throw bad('غير متاح', 403);
    return tx(async () => { const o = await ord(mt[1]); if (o.buyer != auth(u).id) throw bad('غير مسموح', 403); await fund(o); await saveOrd(o); return { ok: true } });
  }
  if (m == 'GET' && p == '/api/orders') {
    auth(u); const role = q.get('role') || 'buyer'; if (role == 'admin') adm(u);
    // اسم المتجر يُجلب مع الطلبات بجملة JOIN واحدة بدل استعلام منفصل لكل طلب (كان يسبب عشرات الاتصالات البطيئة بقاعدة البيانات)
    const sel = "SELECT o.*, COALESCE(NULLIF(s.store_name,''), s.name, 'خياري-Mychoice') AS sname FROM orders o LEFT JOIN users s ON s.id=o.seller";
    const rows = await (role == 'admin' ? all(sel + ' ORDER BY o.created DESC LIMIT 200') : all(sel + ' WHERE o.' + (role == 'seller' ? 'seller' : 'buyer') + '=? ORDER BY o.created DESC LIMIT 200', u.id));
    const orders = [];
    for (const r of rows) { const { sname, ...row } = r, o = rowOrd(row), s = split(o.total, o.shipping, o.comm_bps); orders.push(Object.assign({}, o, { commission: s.commission, net: s.seller, pickup: { name: sname } })) }
    return { orders };
  }
  if (m == 'POST' && (mt = /^\/api\/orders\/([^/]+)\/(ship|receive|dispute)$/.exec(p))) {
    return tx(async () => {
      const o = await ord(mt[1]), s6 = o.id.slice(0, 6);
      if (mt[2] == 'ship') {
        if (o.seller != auth(u).id) throw bad('ليس طلبك', 403); st(o, 'FUNDED', 'SHIPPED', 'shipped_at'); await saveOrd(o);
        await log(o.id, 'buyer:' + o.buyer, '🚚 شُحن طلبك #' + s6 + '. اضغط «تأكيد الاستلام» من حسابي عند وصوله'); return { ok: true };
      }
      if (o.buyer != auth(u).id) throw bad('ليس طلبك', 403);
      if (mt[2] == 'receive') return release(o.id);
      st(o, 'SHIPPED', 'DISPUTED'); await saveOrd(o); await log(o.id, 'admin', '⚠️ نزاع على الطلب #' + s6); await log(o.id, 'seller:' + o.seller, '⚠️ فتح الزبون نزاعاً على #' + s6); return { ok: true };
    });
  }
  if (m == 'POST' && (mt = /^\/api\/admin\/orders\/([^/]+)\/resolve$/.exec(p))) {
    adm(u);
    return tx(async () => {
      const o = await ord(mt[1]);
      if (b.outcome == 'release') return release(o.id, ['DISPUTED']);
      st(o, 'DISPUTED', 'REFUNDED'); await saveOrd(o);
      for (const it of o.items || []) if (it.id) await run('UPDATE products SET stock=stock+? WHERE id=? AND stock IS NOT NULL', Number(it.qty) || 0, it.id);
      if (o.method == 'card') { await post(o.id, 'escrow', -o.total, 'refund'); await post(o.id, 'external:buyer', o.total, 'refund') }
      await log(o.id, 'buyer:' + o.buyer, '↩️ أُعيد مبلغ الطلب #' + o.id.slice(0, 6)); return { refunded: o.total };
    });
  }
  if (m == 'GET' && p == '/api/banners') {
    const t = amanToday();
    return { banners: (await readBanners()).filter(b => (!b.from || b.from <= t) && (!b.to || t <= b.to)) };
  }
  if (m == 'GET' && p == '/api/admin/banners') {
    adm(u);
    return { banners: await readBanners() };
  }
  if (m == 'POST' && p == '/api/admin/banners') {
    adm(u);
    const list = Array.isArray(b.banners) ? b.banners.slice(0, 4) : [];
    const dOk = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '';
    const clean = list.map(x => ({ img: String(x.img || ''), link: String(x.link || '').slice(0, 300), from: dOk(x.from), to: dOk(x.to) }));
    for (const x of clean) if (!/^data:image\/(jpeg|png|webp);base64,/.test(x.img)) throw bad('صورة البانر غير صالحة');
    for (const x of clean) if (x.from && x.to && x.to < x.from) throw bad('تاريخ النهاية قبل تاريخ البداية');
    await run("INSERT OR REPLACE INTO meta(k,v) VALUES('banners',?)", JSON.stringify(clean));
    return { saved: clean.length };
  }
  if (p == '/api/admin/merchants') {
    adm(u);
    if (m == 'POST') {
      const un = String(b.username || '').trim().toLowerCase(), mpw = String(b.password || ''), msn = String(b.store_name || '').trim().slice(0, 60);
      if (!/^[a-z0-9_.]{3,30}$/.test(un) || !/[a-z]/.test(un)) throw bad('اسم المستخدم: ٣–٣٠ خانة، حروف إنجليزية وأرقام و _ ويحتوي حرفاً واحداً على الأقل');
      if (mpw.length < 6 || mpw.length > 200) throw bad('كلمة السر لا تقل عن ٦ أحرف');
      if (await one('SELECT 1 x FROM users WHERE username=?', un)) throw bad('اسم المستخدم مستخدم من قبل', 409);
      const salt = rnd(8), h = await hp(mpw, salt);
      const isStaff = b.role === 'staff';
      await run('INSERT INTO users(id,name,username,salt,pw,store_name,admin,merchant,staff,created) VALUES(?,?,?,?,?,?,0,?,?,?)', uid(), msn || un, un, salt, h, msn, isStaff ? 0 : 1, isStaff ? 1 : 0, Date.now());
      return { ok: true };
    }
    if (m == 'PUT') {
      const mu = await one('SELECT id FROM users WHERE id=? AND merchant=1 AND admin=0', String(b.id || '')); if (!mu) throw bad('التاجر غير موجود', 404);
      if (b.commission_pct !== undefined) {
        const cp = Number(b.commission_pct); if (!Number.isFinite(cp) || cp < 0 || cp > 50) throw bad('العمولة بين ٠ و٥٠٪');
        await run('UPDATE users SET commission_bps=? WHERE id=?', Math.round(cp * 100), mu.id); return { ok: true };
      }
      const np = String(b.password || ''); if (np.length < 6 || np.length > 200) throw bad('كلمة السر لا تقل عن ٦ أحرف');
      const salt = rnd(8), h = await hp(np, salt);
      await tx(async () => { await run('UPDATE users SET salt=?,pw=? WHERE id=?', salt, h, mu.id); await run('DELETE FROM sessions WHERE user_id=?', mu.id) });
      return { ok: true };
    }
    return { merchants: await all('SELECT id,username,store_name,COALESCE(commission_bps,' + COMM_BPS + ') AS commission_bps FROM users WHERE merchant=1 AND admin=0 ORDER BY created DESC') };
  }
  if (p == '/api/push/key') return { key: VAPID ? VAPID.pub : '' };
  if (m == 'POST' && p == '/api/push/subscribe') {
    auth(u);
    const sb = b.subscription || {}, ep = String(sb.endpoint || ''), k = sb.keys || {};
    if (!/^https:\/\//.test(ep) || ep.length > 2000 || !k.p256dh || !k.auth) throw bad('الاشتراك غير صالح');
    await run('INSERT INTO push_subs(endpoint,user_id,p256dh,auth,created) VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth', ep, u.id, String(k.p256dh), String(k.auth), Date.now());
    return { ok: true };
  }
  if (m == 'POST' && p == '/api/push/test') {
    auth(u);
    const mine = await all('SELECT * FROM push_subs WHERE user_id=?', u.id);
    const res = [];
    for (const s of mine) { try { res.push(await push.sendPush(s, JSON.stringify({ title: 'خياري', body: 'اختبار: الإشعارات تعمل ✅', url: '/' }), VAPID, PUSH_SUBJECT)) } catch (e) { res.push('error') } }
    return { devices: mine.length, statuses: res };
  }
  if (p == '/api/notifications') {
    auth(u);
    return { notifications: await all('SELECT * FROM events WHERE who=? OR who=? OR (?=1 AND who=?) ORDER BY id DESC LIMIT 60', 'buyer:' + u.id, 'seller:' + u.id, u.admin ? 1 : 0, 'admin') };
  }
  if (m == 'POST' && p == '/api/admin/demo-products') {
    adm(u);
    return tx(async () => {
      await run("DELETE FROM products WHERE seller='demo'");
      const t = Date.now();
      for (let i = 0; i < DEMO50.length; i++) { const r = DEMO50[i]; await run('INSERT INTO products(id,seller,store,name,descr,cat,price,was,emoji,phys,grp,created,stock,colors) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', uid(), 'demo', r[0], r[1], r[2], r[5], r[3] * 1000, r[6] * 1000, r[4], r[0] == 'courses' ? 0 : 1, r[7], t - i, r[0] == 'courses' ? null : 20, JSON.stringify(r[0] == 'clothes' ? [{ n: 'أسود', h: '#111111' }, { n: 'أبيض', h: '#f5f5f5' }, { n: 'أزرق', h: '#1e88e5' }].slice(i % 2, i % 2 + 3) : [])) }
      return { added: DEMO50.length };
    });
  }
  if (m == 'POST' && p == '/api/admin/demo-bulk') {
    adm(u);
    return tx(async () => {
      await run("DELETE FROM products WHERE seller='demo'");
      const t = Date.now(), rows = [];
      for (let i = 0; i < 200; i++) {
        const c = BULK_CATS[i % BULK_CATS.length], base = c[3][Math.floor(i / BULK_CATS.length) % c[3].length];
        const v = Math.floor(i / (BULK_CATS.length * 3)) + 1, price = (1 + (i * 37) % 60) * 1000;
        rows.push([uid(), 'demo', c[1], base + ' - نموذج ' + v, 'منتج تجريبي', c[0], price, i % 4 === 0 ? price + 5000 : 0, c[2], 1, c[4], t - i, 20, '[]']);
      }
      for (let j = 0; j < rows.length; j += 50) {
        const ch = rows.slice(j, j + 50);
        await run('INSERT INTO products(id,seller,store,name,descr,cat,price,was,emoji,phys,grp,created,stock,colors) VALUES ' + ch.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(','), ...ch.flat());
      }
      return { added: rows.length };
    });
  }
  if (m == 'DELETE' && p == '/api/admin/demo-products') {
    adm(u);
    const n = (await one("SELECT COUNT(*) AS n FROM products WHERE seller='demo'")).n;
    await run("DELETE FROM products WHERE seller='demo'");
    return { deleted: n };
  }
  if (m == 'GET' && p == '/api/admin/deliveries') {
    adm(u);
    const rows = await all("SELECT o.*,b.name AS bname,b.phone AS bphone,COALESCE(NULLIF(s.store_name,''),s.name) AS sname,s.phone AS sphone FROM orders o LEFT JOIN users b ON b.id=o.buyer LEFT JOIN users s ON s.id=o.seller WHERE o.status IN ('FUNDED','SHIPPED') ORDER BY o.created ASC");
    const g = new Map();
    for (const r of rows) {
      let dl = {}, it = []; try { dl = JSON.parse(r.delivery || '{}') } catch (_) {} try { it = JSON.parse(r.items || '[]') } catch (_) {}
      if (!it.some(x => x.phys)) continue;
      const key = r.buyer + '|' + (dl.mode || '') + '|' + (dl.address || '') + '|' + (dl.phone || '');
      if (!g.has(key)) g.set(key, { customer: dl.name || r.bname || '', phone: dl.phone || r.bphone || '', mode: dl.mode || 'home', zone: dl.zone || '', slot: dl.slot || null, address: dl.address || '', location: dl.location || '', note: dl.note || '', cash: 0, stops: [] });
      const x = g.get(key);
      if (r.method == 'cash') x.cash += Number(r.total);
      x.stops.push({ order: String(r.id).slice(0, 6), store: r.sname || '', phone: r.sphone || '', status: r.status, items: it.filter(i => i.phys).map(i => i.name + ' × ' + i.qty).join('، ') });
    }
    return { deliveries: [...g.values()].sort((a, b) => String(a.zone).localeCompare(String(b.zone), 'ar')) };
  }
  if (m == 'GET' && p == '/api/admin/backup') {
    adm(u);
    const TABLES = ['users', 'products', 'color_images', 'orders', 'ledger', 'payouts', 'events', 'reviews', 'meta', 'devices'];
    const tables = {};
    for (const t of TABLES) tables[t] = await all('SELECT * FROM ' + t);
    return { exported: new Date().toISOString(), tables };
  }
  if (p == '/api/admin/summary') {
    adm(u);
    const dv = await one('SELECT COUNT(*) AS devices, COALESCE(SUM(standalone),0) AS installed, COALESCE(SUM(CASE WHEN last>=? THEN 1 ELSE 0 END),0) AS active FROM devices', Date.now() - 864e5);
    const pendingProducts = await all('SELECT id,name,price,cat FROM products WHERE approved=0 ORDER BY created DESC LIMIT 50');
    return { pendingProducts, ledger: await all('SELECT account,SUM(amount) AS balance FROM ledger GROUP BY account'), counts: await all('SELECT status,COUNT(*) AS n FROM orders GROUP BY status'), pendingPayouts: (await one("SELECT COUNT(*) AS n FROM payouts WHERE status='PENDING'")).n, stats: { devices: Number(dv.devices), installed: Number(dv.installed), active: Number(dv.active) } };
  }
  if (p == '/api/support') {
    auth(u);
    if (m == 'GET') return { messages: await supThread(u.id) };
    if (m == 'POST') {
      limit('sup:' + u.id, 30, 6e5);
      const act = String(b.action || ''), text = String(b.text || '').trim().slice(0, 1000);
      if (act && !SUP_ACTIONS[act]) throw bad('خيار غير معروف');
      if (!act && !text) throw bad('اكتب رسالتك أولاً');
      const body = act ? SUP_ACTIONS[act] : text;
      await run('INSERT INTO support_msgs(user_id,from_who,body,ts,read_admin) VALUES(?,?,?,?,0)', u.id, 'user', body, Date.now());
      await run('INSERT INTO support_msgs(user_id,from_who,body,ts,read_admin) VALUES(?,?,?,?,1)', u.id, 'bot', await supBot(u, act), Date.now());
      return { messages: await supThread(u.id) };
    }
  }
  if (p == '/api/admin/support') {
    adm(u);
    return { threads: await all("SELECT s.user_id AS user_id, COALESCE(NULLIF(x.name,''), x.username, '—') AS name, x.phone AS phone, MAX(s.ts) AS last_ts, SUM(CASE WHEN s.from_who='user' AND s.read_admin=0 THEN 1 ELSE 0 END) AS unread, (SELECT y.body FROM support_msgs y WHERE y.user_id=s.user_id ORDER BY y.id DESC LIMIT 1) AS last_body FROM support_msgs s JOIN users x ON x.id=s.user_id GROUP BY s.user_id ORDER BY last_ts DESC LIMIT 100") };
  }
  if (m == 'POST' && (mt = /^\/api\/admin\/support\/([^/]+)$/.exec(p))) {
    adm(u);
    const text = String(b.text || '').trim().slice(0, 1000);
    if (!text) throw bad('اكتب الرد أولاً');
    if (!await one('SELECT 1 x FROM users WHERE id=?', mt[1])) throw bad('الزبون غير موجود', 404);
    await run('INSERT INTO support_msgs(user_id,from_who,body,ts,read_admin) VALUES(?,?,?,?,1)', mt[1], 'admin', text, Date.now());
    return { messages: await supThread(mt[1]) };
  }
  if (m == 'GET' && (mt = /^\/api\/admin\/support\/([^/]+)$/.exec(p))) {
    adm(u);
    await run("UPDATE support_msgs SET read_admin=1 WHERE user_id=? AND from_who='user'", mt[1]);
    return { messages: await supThread(mt[1]) };
  }
  throw bad('غير موجود', 404);
}

/* ---------- خادم HTTP ---------- */
const INDEX = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f)) || path.join(__dirname, 'public', 'index.html');
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function colorsOf(v) { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.slice(0, 12) : [] } catch (e) { return [] } }
function send(res, code, body, type, extra) { res.writeHead(code, Object.assign({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': CSP }, extra || {})); res.end(body) }
function readBody(req) {
  return new Promise((ok, no) => {
    let n = 0; const c = [];
    req.on('data', d => { n += d.length; if (n > MAX_BODY) { no(bad('الحجم كبير جداً', 413)); req.destroy() } else c.push(d) });
    req.on('end', () => { try { ok(n ? JSON.parse(Buffer.concat(c).toString('utf8')) : {}) } catch (e) { no(bad('بيانات غير صالحة')) } });
    req.on('error', no);
  });
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname, m = req.method, ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (m == 'GET' && (p == '/' || p == '/index.html')) return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8', { 'Cache-Control': 'no-cache' });
    const ASSETS = { '/sw.js': ['sw.js', 'application/javascript'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'], '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'] };
    if (m == 'GET' && ASSETS[p]) return send(res, 200, fs.readFileSync(path.join(__dirname, 'assets', ASSETS[p][0])), ASSETS[p][1], { 'Cache-Control': 'no-cache' });
    let mt;
    if (m == 'GET' && (mt = /^\/cimg\/([\w-]+)\/(\d+)$/.exec(p))) {
      const r = await one('SELECT image FROM color_images WHERE product_id=? AND idx=?', mt[1], +mt[2]), x = r && r.image && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r.image);
      if (!x) return send(res, 404, 'not found', 'text/plain');
      return send(res, 200, Buffer.from(x[2], 'base64'), x[1], { 'Cache-Control': 'public, max-age=86400' });
    }
    if (m == 'GET' && (mt = /^\/img\/([\w-]+)$/.exec(p))) {
      const r = await one('SELECT image FROM products WHERE id=?', mt[1]), x = r && r.image && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r.image);
      if (!x) return send(res, 404, 'not found', 'text/plain');
      return send(res, 200, Buffer.from(x[2], 'base64'), x[1], { 'Cache-Control': 'public, max-age=86400' });
    }
    if (p.startsWith('/api/')) {
      const b = (m == 'POST' || m == 'PUT') ? await readBody(req) : {};
      const tok = (/^Bearer (\w+)$/.exec(req.headers.authorization || '') || [])[1] || '';
      if (b && typeof b == 'object') b._tok = tok;
      const r = await api(m, url, p, b, await userByToken(tok), ip);
      return send(res, 200, JSON.stringify(r), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
    }
    send(res, 404, 'not found', 'text/plain');
  } catch (e) {
    const code = e.status || (/UNIQUE/.test(e.message) ? 409 : 500);
    if (code == 500) console.error(e);
    send(res, code, JSON.stringify({ error: code == 500 ? 'خطأ في الخادم' : code == 409 && !e.status ? 'البيانات مكررة' : e.message }), 'application/json; charset=utf-8');
  }
});
init().then(() => {
  autoRelease().catch(e => console.error('auto-release', e.message)); setInterval(() => autoRelease().catch(e => console.error('auto-release', e.message)), 36e5).unref();
  server.listen(PORT, () => console.log('خياري-Mychoice يعمل على المنفذ ' + PORT + ' | قاعدة البيانات: ' + (DB.kind == 'turso' ? 'Turso (سحابية)' : path.join(DATA, 'souq.db')) + ' | الدفع التجريبي: ' + (MOCK_PAY ? 'مفعّل' : 'متوقف (كاش فقط)')));
}).catch(e => { console.error('فشل تجهيز قاعدة البيانات:', e.message); process.exit(1) });
process.on('SIGTERM', () => { server.close(() => process.exit(0)) });
