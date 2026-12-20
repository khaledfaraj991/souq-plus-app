'use strict';
/* سوق بلس — خادم بدون أي مكتبات خارجية. يحتاج Node.js 22.5 أو أحدث (يستخدم SQLite المدمج). */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const MOCK_PAY = process.env.MOCK_PAY !== '0';   // 1 = بوابة دفع تجريبية، 0 = إيقاف الفيزا (كاش فقط) إلى أن تربط بوابة حقيقية
const COMM_BPS = 1000, AUTO_DAYS = 7, SESSION_DAYS = 30, MAX_BODY = 1.2e6;
const STORES = ['clothes', 'home', 'books', 'food', 'courses', 'other'];

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'souq.db'));
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT UNIQUE, username TEXT UNIQUE,
  salt TEXT NOT NULL, pw TEXT NOT NULL, payout_to TEXT DEFAULT '', store_name TEXT DEFAULT '',
  admin INTEGER DEFAULT 0, merchant INTEGER DEFAULT 0, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(th TEXT PRIMARY KEY, user_id TEXT NOT NULL, created INTEGER);
CREATE TABLE IF NOT EXISTS products(id TEXT PRIMARY KEY, seller TEXT NOT NULL, store TEXT, name TEXT, descr TEXT, cat TEXT,
  price INTEGER, was INTEGER DEFAULT 0, emoji TEXT, phys INTEGER, grp TEXT DEFAULT '', image TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, buyer TEXT, seller TEXT, items TEXT, delivery TEXT, total INTEGER,
  shipping INTEGER, status TEXT, pay_ref TEXT, method TEXT, created INTEGER, shipped_at INTEGER, received_at INTEGER, released_at INTEGER);
CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, account TEXT, amount INTEGER, kind TEXT, ts INTEGER,
  UNIQUE(order_id, account, kind));
CREATE TABLE IF NOT EXISTS payouts(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, seller TEXT, amount INTEGER, status TEXT, ref TEXT);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, who TEXT, msg TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS ix_orders_buyer ON orders(buyer);
CREATE INDEX IF NOT EXISTS ix_orders_seller ON orders(seller);
CREATE INDEX IF NOT EXISTS ix_events_who ON events(who);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);
`);

/* ---------- أدوات ---------- */
const all = (s, ...a) => db.prepare(s).all(...a);
const one = (s, ...a) => db.prepare(s).get(...a);
const run = (s, ...a) => db.prepare(s).run(...a);
function tx(f) { db.exec('BEGIN IMMEDIATE'); try { const r = f(); db.exec('COMMIT'); return r } catch (e) { try { db.exec('ROLLBACK') } catch (_) {} throw e } }
function bad(m, s) { const e = new Error(m); e.status = s || 400; return e }
const uid = () => crypto.randomUUID();
const rnd = n => crypto.randomBytes(n).toString('hex');
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const hp = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y) };
const dg = s => String(s || '').replace(/[٠-٩]/g, c => c.charCodeAt(0) - 1632).replace(/[۰-۹]/g, c => c.charCodeAt(0) - 1776);
const M = f => f / 1000 + ' د.أ';
const split = (total, ship) => { const c = Math.round((total - (ship || 0)) * COMM_BPS / 10000); return { commission: c, seller: total - c } };
function emo(s, c) { return ({ 'أحذية': '👟', 'إكسسوارات': '🕶️', 'ملابس': '👕', 'كتب': '📚', 'قرطاسية': '✏️', 'مطبخ': '🍳', 'تنظيف': '🧽', 'مفروشات': '🛏️', 'ديكور': '🏺', 'أجهزة منزلية': '🔌' })[c] || ({ home: '🏠', books: '📚', food: '🍽️', courses: '🎓', clothes: '👕' })[s] || '📦' }

/* ---------- المستخدمون والجلسات ---------- */
function sinfo(id) { const u = one('SELECT name,store_name FROM users WHERE id=?', id); return u ? { name: u.store_name || u.name } : { name: 'سوق بلس' } }
function pub(u) { return { id: u.id, name: u.name, phone: u.phone || '', username: u.username || '', admin: !!u.admin, merchant: !!(u.merchant || u.admin), payout_to: u.payout_to || '', store_name: u.store_name || '' } }
function auth(u) { if (!u) throw bad('سجّل الدخول أولاً', 401); return u }
function adm(u) { if (!auth(u).admin) throw bad('للمسؤول فقط', 403) }
function mrc(u) { if (!(auth(u).merchant || u.admin)) throw bad('هذا الحساب غير مخصص لرفع المنتجات', 403) }
function mkSession(userId) { const t = rnd(32); run('INSERT INTO sessions(th,user_id,created) VALUES(?,?,?)', sha(t), userId, Date.now()); return t }
function userByToken(t) { if (!t) return null; return one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.th=? AND s.created>?', sha(t), Date.now() - SESSION_DAYS * 864e5) || null }

/* ---------- الطلبات والضمان ---------- */
const rowOrd = r => r && Object.assign({}, r, { items: JSON.parse(r.items), delivery: JSON.parse(r.delivery) });
function ord(id) { const o = rowOrd(one('SELECT * FROM orders WHERE id=?', id)); if (!o) throw bad('الطلب غير موجود', 404); return o }
function saveOrd(o) { run('UPDATE orders SET status=?,shipped_at=?,received_at=?,released_at=?,pay_ref=? WHERE id=?', o.status, o.shipped_at ?? null, o.received_at ?? null, o.released_at ?? null, o.pay_ref ?? null, o.id) }
function log(oid, who, msg) { run('INSERT INTO events(order_id,who,msg,ts) VALUES(?,?,?,?)', oid, who, msg, Date.now()) }
function post(oid, acc, amt, kind) { if (one('SELECT 1 x FROM ledger WHERE order_id=? AND account=? AND kind=?', oid, acc, kind)) throw bad('قيد مكرر', 409); run('INSERT INTO ledger(order_id,account,amount,kind,ts) VALUES(?,?,?,?,?)', oid, acc, amt, kind, Date.now()) }
function st(o, from, to, col) { if (o.status != from) throw bad('لا تسمح حالة الطلب بهذه العملية', 409); o.status = to; if (col) o[col] = Date.now() }
function announce(o) {
  const d = o.delivery, it = o.items, s = o.id.slice(0, 6);
  log(o.id, 'seller:' + o.seller, '🛎️ طلب جديد #' + s + ': ' + it.map(x => x.qty + '×' + x.name).join('، ') + ' | الإجمالي ' + M(o.total) + ' | ' + (o.method == 'card' ? 'فيزا (محجوز بالضمان)' : 'كاش عند الاستلام') + ' | ' + (d.mode == 'pick' ? 'استلام من المتجر' : 'توصيل') + ' | ' + (d.name || '') + ' ' + (d.phone || '') + ' | العنوان: ' + (d.address || '-') + ' | الموقع: ' + (d.location || '-') + ' | ملاحظات: ' + (d.note || '-'));
  log(o.id, 'buyer:' + o.buyer, '✅ تم استلام طلبك #' + s + ' وهو قيد المعالجة');
  if (it.every(x => !x.phys)) { st(o, 'FUNDED', 'SHIPPED', 'shipped_at'); log(o.id, 'buyer:' + o.buyer, '⬇️ منتجك الرقمي جاهز (#' + s + '). اضغط «تأكيد الاستلام» بعد التحقق منه') }
}
function fund(o) { if (o.status != 'PENDING') return; st(o, 'PENDING', 'FUNDED'); post(o.id, 'external:buyer', -o.total, 'fund'); post(o.id, 'escrow', o.total, 'fund'); announce(o) }
function release(id, from) {
  from = from || ['SHIPPED']; const o = ord(id); if (!from.includes(o.status)) throw bad('لا تسمح حالة الطلب بهذه العملية', 409);
  const r = split(o.total, o.shipping), s = id.slice(0, 6);
  if (o.method == 'card') {
    post(id, 'escrow', -o.total, 'release'); post(id, 'platform:commission', r.commission, 'commission'); post(id, 'seller:' + o.seller, r.seller, 'seller_net');
    run('INSERT INTO payouts(order_id,seller,amount,status,ref) VALUES(?,?,?,?,?)', id, o.seller, r.seller, 'PENDING', 'po_' + uid());
  } else { post(id, 'platform:commission', r.commission, 'commission'); post(id, 'seller:' + o.seller, -r.commission, 'commission_due') }
  o.status = 'RELEASED'; o.received_at = o.received_at || Date.now(); o.released_at = Date.now(); saveOrd(o);
  log(id, 'buyer:' + o.buyer, '📦 تم تأكيد استلام طلبك #' + s + ' وحُفظ في النظام');
  log(id, 'seller:' + o.seller, '📦 أكّد الزبون استلام #' + s + '. ' + (o.method == 'card' ? 'مستحقاتك المعلّقة للتحويل: ' + M(r.seller) : 'الدفع كاش، وعمولة المنصة ' + M(r.commission) + ' مسجّلة عليك'));
  log(id, 'admin', '🏦 عمولة المنصة ' + M(r.commission) + ' من الطلب #' + s);
  if (o.method == 'card') log(id, 'seller:' + o.seller, '💰 سيُحوَّل لك ' + M(r.seller) + ' (ثمن البضاعة بعد خصم العمولة)');
  return { commission: r.commission, seller: r.seller };
}
function autoRelease() { const lim = Date.now() - AUTO_DAYS * 864e5; all("SELECT id FROM orders WHERE status='SHIPPED' AND shipped_at<?", lim).forEach(r => { try { tx(() => release(r.id)) } catch (e) { console.error('auto-release', e.message) } }) }

/* ---------- بيانات تجريبية (تُضاف مرة واحدة فقط) ---------- */
function seed() {
  var S = function (s, rows) { rows.forEach(function (r) { run('INSERT INTO products(id,seller,store,name,descr,cat,price,was,emoji,phys,grp,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', uid(), 'demo', s, r[0], r[1], r[4], r[2] * 1000, (r[5] || 0) * 1000, r[3], s == 'courses' ? 0 : 1, r[6] || '', Date.now()) }) };
 S('clothes',[['تيشرت قطن رجالي','أبيض ناعم',12,'👕','ملابس',0,'رجالي'],['جاكيت جينز ستاتي','شتوي مع بطانة',38,'🧥','ملابس',45,'ستاتي'],['فستان سهرة','قماش فاخر',48,'👗','ملابس',0,'ستاتي'],['بنطلون كارغو','جيوب جانبية',27,'👖','ملابس',0,'رجالي'],['طقم أطفال قطن','قطعتان ناعمتان',14,'👶','ملابس',0,'أطفال'],['حذاء رياضي رجالي','خفيف ومريح',45,'👟','أحذية',55,'رجالي'],['صندل نسائي','مريح للصيف',18,'👡','أحذية',0,'ستاتي'],['حذاء مدرسي أطفال','متين ومريح',22,'🥾','أحذية',0,'أطفال'],['شنطة ظهر','مقاومة للماء',24,'🎒','إكسسوارات',30],['نظارة شمس','حماية UV400',16,'🕶️','إكسسوارات'],['ساعة يد','ستانلس ستيل',35,'⌚','إكسسوارات']]);
 S('home',[['طقم قدور ستانلس','٥ قطع',42,'🍲','مطبخ',55],['مكنسة كهربائية','قوة شفط عالية',65,'🧹','أجهزة منزلية'],['طقم أغطية سرير','قطن ١٠٠٪',30,'🛏️','مفروشات',38],['مزهرية ديكور','سيراميك',12,'🏺','ديكور'],['طقم صحون','١٨ قطعة',28,'🍽️','مطبخ'],['مجموعة تنظيف','ممسحة ودلو',15,'🧽','تنظيف']]);
 S('books',[['رواية عربية','غلاف فني',9,'📖','كتب'],['كتاب تطوير الذات','طبعة جديدة',11,'📚','كتب',14],['طقم أقلام ملونة','١٢ لون',4,'🖍️','قرطاسية'],['دفتر ملاحظات','٢٠٠ ورقة',3,'📓','قرطاسية'],['حقيبة مدرسية','مريحة للظهر',20,'🎒','مستلزمات مدرسية',26]]);
 S('food',[['مناقيش زعتر','٦ قطع طازجة',6,'🥙','مخبوزات'],['بيتزا','وسط، جبنة مشكلة',11,'🍕','مخبوزات',14],['شاورما دجاج','مع ثوم وبطاطا',5,'🌯','وجبات'],['برغر لحم','جبنة وصوص خاص',9,'🍔','وجبات'],['حلويات شرقية','نصف كيلو',14,'🍯','حلا',18],['كنافة','ساخنة بالقطر',8,'🧁','حلا'],['سلطة فتوش','حجم عائلي',7,'🥗','وجبات'],['عصير برتقال','طبيعي ١٠٠٪',3,'🍊','مشروبات']]);
 S('courses',[['كورس انستقرام','من الصفر للاحتراف',29,'📱','تسويق',39],['مونتاج فيديو','على الجوال',19,'🎬','تصميم'],['أساسيات التصميم','خطوط وألوان',24,'🎨','تصميم'],['إنجليزي للمبتدئين','٣٠ درس قصير',15,'🔤','لغات'],['تداول للمبتدئين','إدارة مخاطر',35,'📈','مالية',49],['إدارة المشاريع','أدوات وخطط',32,'🗂️','مالية'],['كتاب إلكتروني','دليل البدء PDF',8,'📘','تسويق'],['بودكاست مسجّل','١٢ حلقة',11,'🎧','لغات']]);
 S('other',[['علبة هدية','تغليف لأي مناسبة',10,'🎁','عام']])}

if (!one("SELECT v FROM meta WHERE k='seeded'")) tx(() => { seed(); run("INSERT INTO meta(k,v) VALUES('seeded','1')") });
if (!one('SELECT 1 x FROM users WHERE admin=1')) {
  const pw = process.env.ADMIN_PASSWORD || rnd(5), salt = rnd(8);
  hp(pw, salt).then(h => {
    run('INSERT INTO users(id,name,username,salt,pw,admin,merchant,created) VALUES(?,?,?,?,?,1,1,?)', uid(), 'المسؤول', 'admin', salt, h, Date.now());
    console.log('\n=== تم إنشاء حساب المسؤول ===\nاسم المستخدم: admin\nكلمة السر: ' + pw + (process.env.ADMIN_PASSWORD ? '' : '\n(احفظها الآن، لن تظهر مرة أخرى)') + '\n');
  });
}

/* ---------- حماية من التخمين ---------- */
const tries = new Map();
function limit(key, max, ms) { const now = Date.now(), t = (tries.get(key) || []).filter(x => now - x < ms); if (t.length >= max) throw bad('محاولات كثيرة، انتظر قليلاً ثم أعد المحاولة', 429); t.push(now); tries.set(key, t) }
setInterval(() => { const now = Date.now(); for (const [k, v] of tries) if (!v.some(x => now - x < 36e5)) tries.delete(k); run('DELETE FROM sessions WHERE created<?', now - SESSION_DAYS * 864e5) }, 36e5).unref();

/* ---------- واجهة API ---------- */
async function api(m, url, p, b, u, ip) {
  const q = url.searchParams; let mt;
  if (p == '/api/config') return { mock: MOCK_PAY, card: MOCK_PAY, commissionPct: COMM_BPS / 100 };

  if (m == 'POST' && p == '/api/register') {
    limit('reg:' + ip, 20, 36e5);
    const name = String(b.name || '').trim().slice(0, 60), phone = dg(b.phone).replace(/\D/g, ''), pw = String(b.password || '');
    if (!name || phone.length < 8 || phone.length > 15 || pw.length < 6 || pw.length > 200) throw bad('اكتب الاسم ورقم جوال صحيح وكلمة سر لا تقل عن ٦ أحرف');
    if (one('SELECT 1 x FROM users WHERE phone=?', phone)) throw bad('الرقم مسجّل، سجّل الدخول', 409);
    const salt = rnd(8), h = await hp(pw, salt), id = uid();
    run('INSERT INTO users(id,name,phone,salt,pw,admin,merchant,created) VALUES(?,?,?,?,?,0,0,?)', id, name, phone, salt, h, Date.now());
    return { token: mkSession(id), user: pub(one('SELECT * FROM users WHERE id=?', id)) };
  }
  if (m == 'POST' && p == '/api/login') {
    const idr = dg(String(b.phone || '').trim()).toLowerCase().slice(0, 60), isnum = /^[\d\s+\-()]+$/.test(idr), key = isnum ? idr.replace(/\D/g, '') : idr;
    if (!key) throw bad('الرقم أو كلمة السر غير صحيحة', 401);
    limit('login:' + key, 10, 9e5); limit('loginip:' + ip, 60, 9e5);
    const lu = one(isnum ? 'SELECT * FROM users WHERE phone=?' : 'SELECT * FROM users WHERE username=?', key);
    const h = await hp(String(b.password || '').slice(0, 200), lu ? lu.salt : '0000000000000000');
    if (!lu || !same(h, lu.pw)) throw bad('الرقم أو كلمة السر غير صحيحة', 401);
    tries.delete('login:' + key);
    return { token: mkSession(lu.id), user: pub(lu) };
  }
  if (m == 'POST' && p == '/api/logout') { run('DELETE FROM sessions WHERE th=?', sha(b._tok || '')); return { ok: true } }
  if (p == '/api/me') {
    auth(u);
    if (m == 'PUT') { run('UPDATE users SET payout_to=?,store_name=? WHERE id=?', String(b.payout_to || '').trim().slice(0, 80), String(b.store_name || '').trim().slice(0, 60), u.id); return { ok: true } }
    return { user: pub(one('SELECT * FROM users WHERE id=?', u.id)) };
  }
  if (m == 'GET' && p == '/api/products') {
    return { products: all('SELECT id,seller,store,name,descr,cat,price,was,emoji,phys,grp,created,(image IS NOT NULL) AS hasImg FROM products ORDER BY created DESC, rowid DESC').map(x => Object.assign(x, { hasImg: !!x.hasImg, sname: sinfo(x.seller).name })) };
  }
  if (m == 'POST' && p == '/api/products') {
    mrc(u);
    const pn = String(b.name || '').trim().slice(0, 80), price = Number(b.price), was = Number(b.was) || 0, store = b.store;
    if (!pn || !Number.isInteger(price) || price < 100 || price > 1e8 || !STORES.includes(store)) throw bad('بيانات المنتج غير صحيحة');
    const img = typeof b.image == 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(b.image) && b.image.length < 7e5 ? b.image : null, id = uid();
    run('INSERT INTO products(id,seller,store,name,descr,cat,price,was,emoji,phys,grp,image,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, u.id, store, pn, String(b.descr || '').slice(0, 160), String(b.cat || 'عام').slice(0, 30), price, was > price ? was : 0, emo(store, b.cat), store == 'courses' ? 0 : 1, String(b.grp || '').slice(0, 12), img, Date.now());
    return { id };
  }
  if (m == 'DELETE' && (mt = /^\/api\/products\/([^/]+)$/.exec(p))) {
    const pr = one('SELECT seller FROM products WHERE id=?', mt[1]); if (!pr || (pr.seller != auth(u).id && !u.admin)) throw bad('غير مسموح', 403);
    run('DELETE FROM products WHERE id=?', mt[1]); return { ok: true };
  }
  if (m == 'POST' && p == '/api/orders') {
    auth(u);
    const d = b.delivery || {}, method = b.pay == 'cash' ? 'cash' : 'card', groups = {};
    if (method == 'card' && !MOCK_PAY) throw bad('الدفع بالفيزا غير مفعّل حالياً، اختر الدفع كاش');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) throw bad('السلة فارغة');
    const dl = { mode: d.mode == 'pick' ? 'pick' : 'home', name: String(d.name || '').slice(0, 60), phone: String(d.phone || '').slice(0, 20), address: String(d.address || '').slice(0, 200), location: String(d.location || '').slice(0, 40), note: String(d.note || '').slice(0, 200) };
    return tx(() => {
      b.items.forEach(i => {
        const pp = one('SELECT id,seller,name,price,phys FROM products WHERE id=?', String(i.id));
        if (!pp || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 50) throw bad('منتج أو كمية غير صحيحة');
        if (pp.seller == u.id) throw bad('لا يمكنك شراء منتجك');
        (groups[pp.seller] = groups[pp.seller] || []).push({ id: pp.id, name: pp.name, qty: i.qty, price: pp.price, opt: String(i.opt || '').slice(0, 20), phys: pp.phys });
      });
      const made = [];
      Object.keys(groups).forEach(sl => {
        const items = groups[sl], sub = items.reduce((s, l) => s + l.qty * l.price, 0), phys = items.some(l => l.phys), ship = !phys || d.mode == 'pick' ? 0 : sub >= 5e4 ? 0 : 2000;
        const o = { id: uid(), buyer: u.id, seller: sl, items, delivery: dl, total: sub + ship, shipping: ship, status: method == 'cash' ? 'FUNDED' : 'PENDING', pay_ref: method == 'card' ? 'pay_' + uid() : null, method, created: Date.now(), shipped_at: null, received_at: null, released_at: null };
        run('INSERT INTO orders(id,buyer,seller,items,delivery,total,shipping,status,pay_ref,method,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)', o.id, o.buyer, o.seller, JSON.stringify(items), JSON.stringify(dl), o.total, o.shipping, o.status, o.pay_ref, method, o.created);
        if (method == 'cash') { announce(o); saveOrd(o) }
        made.push(o);
      });
      return { orders: made.map(o => ({ id: o.id, total: o.total, shipping: o.shipping, payUrl: null })) };
    });
  }
  if (m == 'POST' && (mt = /^\/api\/dev\/pay\/([^/]+)$/.exec(p))) {
    if (!MOCK_PAY) throw bad('غير متاح', 403);
    return tx(() => { const o = ord(mt[1]); if (o.buyer != auth(u).id) throw bad('غير مسموح', 403); fund(o); saveOrd(o); return { ok: true } });
  }
  if (m == 'GET' && p == '/api/orders') {
    auth(u); const role = q.get('role') || 'buyer'; if (role == 'admin') adm(u);
    const rows = role == 'admin' ? all('SELECT * FROM orders ORDER BY created DESC LIMIT 200') : all('SELECT * FROM orders WHERE ' + (role == 'seller' ? 'seller' : 'buyer') + '=? ORDER BY created DESC LIMIT 200', u.id);
    return { orders: rows.map(rowOrd).map(o => { const s = split(o.total, o.shipping); return Object.assign({}, o, { commission: s.commission, net: s.seller, pickup: sinfo(o.seller) }) }) };
  }
  if (m == 'POST' && (mt = /^\/api\/orders\/([^/]+)\/(ship|receive|dispute)$/.exec(p))) {
    return tx(() => {
      const o = ord(mt[1]), s6 = o.id.slice(0, 6);
      if (mt[2] == 'ship') {
        if (o.seller != auth(u).id) throw bad('ليس طلبك', 403); st(o, 'FUNDED', 'SHIPPED', 'shipped_at'); saveOrd(o);
        log(o.id, 'buyer:' + o.buyer, '🚚 شُحن طلبك #' + s6 + '. اضغط «تأكيد الاستلام» من حسابي عند وصوله'); return { ok: true };
      }
      if (o.buyer != auth(u).id) throw bad('ليس طلبك', 403);
      if (mt[2] == 'receive') return release(o.id);
      st(o, 'SHIPPED', 'DISPUTED'); saveOrd(o); log(o.id, 'admin', '⚠️ نزاع على الطلب #' + s6); log(o.id, 'seller:' + o.seller, '⚠️ فتح الزبون نزاعاً على #' + s6); return { ok: true };
    });
  }
  if (m == 'POST' && (mt = /^\/api\/admin\/orders\/([^/]+)\/resolve$/.exec(p))) {
    adm(u);
    return tx(() => {
      const o = ord(mt[1]);
      if (b.outcome == 'release') return release(o.id, ['DISPUTED']);
      st(o, 'DISPUTED', 'REFUNDED'); saveOrd(o);
      if (o.method == 'card') { post(o.id, 'escrow', -o.total, 'refund'); post(o.id, 'external:buyer', o.total, 'refund') }
      log(o.id, 'buyer:' + o.buyer, '↩️ أُعيد مبلغ الطلب #' + o.id.slice(0, 6)); return { refunded: o.total };
    });
  }
  if (p == '/api/admin/merchants') {
    adm(u);
    if (m == 'POST') {
      const un = String(b.username || '').trim().toLowerCase(), mpw = String(b.password || ''), msn = String(b.store_name || '').trim().slice(0, 60);
      if (!/^[a-z0-9_.]{3,30}$/.test(un) || !/[a-z]/.test(un)) throw bad('اسم المستخدم: ٣–٣٠ خانة، حروف إنجليزية وأرقام و _ ويحتوي حرفاً واحداً على الأقل');
      if (mpw.length < 6 || mpw.length > 200) throw bad('كلمة السر لا تقل عن ٦ أحرف');
      if (one('SELECT 1 x FROM users WHERE username=?', un)) throw bad('اسم المستخدم مستخدم من قبل', 409);
      const salt = rnd(8), h = await hp(mpw, salt);
      run('INSERT INTO users(id,name,username,salt,pw,store_name,admin,merchant,created) VALUES(?,?,?,?,?,?,0,1,?)', uid(), msn || un, un, salt, h, msn, Date.now());
      return { ok: true };
    }
    if (m == 'PUT') {
      const mu = one('SELECT id FROM users WHERE id=? AND merchant=1 AND admin=0', String(b.id || '')); if (!mu) throw bad('التاجر غير موجود', 404);
      const np = String(b.password || ''); if (np.length < 6 || np.length > 200) throw bad('كلمة السر لا تقل عن ٦ أحرف');
      const salt = rnd(8), h = await hp(np, salt);
      tx(() => { run('UPDATE users SET salt=?,pw=? WHERE id=?', salt, h, mu.id); run('DELETE FROM sessions WHERE user_id=?', mu.id) });
      return { ok: true };
    }
    return { merchants: all('SELECT id,username,store_name FROM users WHERE merchant=1 AND admin=0 ORDER BY created DESC') };
  }
  if (p == '/api/notifications') {
    auth(u);
    return { notifications: all('SELECT * FROM events WHERE who=? OR who=? OR (?=1 AND who=?) ORDER BY id DESC LIMIT 60', 'buyer:' + u.id, 'seller:' + u.id, u.admin ? 1 : 0, 'admin') };
  }
  if (p == '/api/admin/summary') {
    adm(u);
    return { ledger: all('SELECT account,SUM(amount) AS balance FROM ledger GROUP BY account'), counts: all('SELECT status,COUNT(*) AS n FROM orders GROUP BY status'), pendingPayouts: one("SELECT COUNT(*) AS n FROM payouts WHERE status='PENDING'").n };
  }
  throw bad('غير موجود', 404);
}

/* ---------- خادم HTTP ---------- */
const INDEX = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f)) || path.join(__dirname, 'public', 'index.html');
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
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
    let mt;
    if (m == 'GET' && (mt = /^\/img\/([\w-]+)$/.exec(p))) {
      const r = one('SELECT image FROM products WHERE id=?', mt[1]), x = r && r.image && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r.image);
      if (!x) return send(res, 404, 'not found', 'text/plain');
      return send(res, 200, Buffer.from(x[2], 'base64'), x[1], { 'Cache-Control': 'public, max-age=86400' });
    }
    if (p.startsWith('/api/')) {
      const b = (m == 'POST' || m == 'PUT') ? await readBody(req) : {};
      const tok = (/^Bearer (\w+)$/.exec(req.headers.authorization || '') || [])[1] || '';
      if (b && typeof b == 'object') b._tok = tok;
      const r = await api(m, url, p, b, userByToken(tok), ip);
      return send(res, 200, JSON.stringify(r), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
    }
    send(res, 404, 'not found', 'text/plain');
  } catch (e) {
    const code = e.status || (/UNIQUE/.test(e.message) ? 409 : 500);
    if (code == 500) console.error(e);
    send(res, code, JSON.stringify({ error: code == 500 ? 'خطأ في الخادم' : code == 409 && !e.status ? 'البيانات مكررة' : e.message }), 'application/json; charset=utf-8');
  }
});
autoRelease(); setInterval(autoRelease, 36e5).unref();
server.listen(PORT, () => console.log('سوق بلس يعمل على المنفذ ' + PORT + ' | قاعدة البيانات: ' + path.join(DATA, 'souq.db') + ' | الدفع التجريبي: ' + (MOCK_PAY ? 'مفعّل' : 'متوقف (كاش فقط)')));
process.on('SIGTERM', () => { server.close(() => { db.close(); process.exit(0) }) });
