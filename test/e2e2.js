// اختبارات إضافية: عمولة كل تاجر، مراجعة الموظفين، التخفيضات، المخزون، سلة من تاجرين، التقييمات، الباكأب
const B = process.env.BASE || 'http://localhost:3111';
const call = async (m, p, b, t) => { const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: m === 'GET' ? undefined : JSON.stringify(b || {}) }); return { s: r.status, d: await r.json().catch(() => ({})) } };
let fails = 0; const ck = (l, c) => { if (!c) fails++; console.log(c ? 'PASS' : 'FAIL', l) };
const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
(async () => {
  const tag = Date.now().toString(36).slice(-5);
  let r = await call('POST', '/api/login', { phone: 'admin', password: process.env.ADMIN_PASSWORD || 'adminpass1' }); const A = r.d.token;
  ck('admin login', r.s == 200);
  const mkMerchant = async (name) => {
    await call('POST', '/api/admin/merchants', { username: name, password: 'abc123', store_name: 'متجر ' + name }, A);
    const l = await call('POST', '/api/login', { phone: name, password: 'abc123' }); return l.d.token;
  };
  const addApproved = async (tok, name, price, extra = {}) => {
    const p = await call('POST', '/api/products', { name, descr: 'd', price, store: 'home', cat: 'مطبخ', image: img, stock: 50, ...extra }, tok);
    await call('POST', '/api/admin/products/' + p.d.id + '/approve', {}, A); return p.d.id;
  };
  const M1 = await mkMerchant('m1' + tag), M2 = await mkMerchant('m2' + tag);
  const lst = await call('GET', '/api/admin/merchants', null, A);
  const id1 = lst.d.merchants.find(x => x.username == 'm1' + tag).id, id2 = lst.d.merchants.find(x => x.username == 'm2' + tag).id;
  const C = (await call('POST', '/api/register', { name: 'زبون', phone: '07' + tag.replace(/\D/g, '').padEnd(8, '7').slice(0, 8), password: 'secret2' })).d.token;
  const P1 = await addApproved(M1, 'منتج1 ' + tag, 20000), P2 = await addApproved(M2, 'منتج2 ' + tag, 20000);

  // ---- عمولة كل تاجر ----
  r = await call('GET', '/api/admin/merchants', null, A);
  ck('default commission 10% shown', r.d.merchants.find(x => x.id == id1).commission_bps == 1000);
  r = await call('PUT', '/api/admin/merchants', { id: id1, commission_pct: 20 }, A); ck('set commission 20%', r.s == 200);
  r = await call('PUT', '/api/admin/merchants', { id: id2, commission_pct: 5 }, A); ck('set commission 5%', r.s == 200);
  r = await call('PUT', '/api/admin/merchants', { id: id2, commission_pct: 51 }, A); ck('reject commission above 50', r.s == 400);
  r = await call('PUT', '/api/admin/merchants', { id: id2, commission_pct: -1 }, A); ck('reject negative commission', r.s == 400);
  r = await call('PUT', '/api/admin/merchants', { id: id2, commission_pct: 'abc' }, A); ck('reject non-number commission', r.s == 400);
  r = await call('PUT', '/api/admin/merchants', { id: id2, commission_pct: 5 }, C); ck('customer cannot set commission', r.s == 403);
  r = await call('PUT', '/api/admin/merchants', { id: id2, commission_pct: 5 }, M2); ck('merchant cannot set commission', r.s == 403);
  r = await call('GET', '/api/me', null, M1); ck('merchant sees own commission_pct=20', r.d.user.commission_pct == 20);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C);
  ck('order at merchant1 (20%)', r.s == 200);
  const o1 = r.d.orders[0].id;
  r = await call('GET', '/api/orders?role=seller', null, M1);
  const so1 = r.d.orders.find(x => x.id == o1);
  ck('seller commission 20% of 20000 = 4000', so1 && so1.commission == 4000 && so1.net == 16000);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P2, qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C);
  const o2 = r.d.orders[0].id;
  r = await call('GET', '/api/orders?role=seller', null, M2);
  ck('merchant2 (5%) commission 1000', r.d.orders.find(x => x.id == o2).commission == 1000);
  // تغيير العمولة لا يغيّر طلباً قديماً
  await call('PUT', '/api/admin/merchants', { id: id1, commission_pct: 30 }, A);
  r = await call('GET', '/api/orders?role=seller', null, M1);
  ck('old order keeps its 20% after change to 30%', r.d.orders.find(x => x.id == o1).commission == 4000);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C);
  r = await call('GET', '/api/orders?role=seller', null, M1);
  ck('new order uses new 30% (6000)', r.d.orders.some(x => x.commission == 6000 && x.total == 20000));
  // ---- سلة من تاجرين: رسوم توصيل واحدة ----
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 1, opt: '' }, { id: P2, qty: 1, opt: '' }], delivery: { mode: 'home', zone: 'عبدون', name: 'z', phone: '079', address: 'x' } }, C);
  ck('two-merchant cart accepted', r.s == 200 && r.d.orders.length == 2);
  if (r.d.orders) { const ships = r.d.orders.reduce((a, o) => a + o.shipping, 0); const tot = r.d.orders.reduce((a, o) => a + o.total, 0); ck('one delivery fee (2000) for whole cart', ships == 2000 && tot == 42000); }
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 1, opt: '' }], delivery: { mode: 'home', name: 'z', phone: '079', address: 'x' } }, C);
  ck('home delivery without zone rejected', r.s == 400);
  // ---- المخزون ----
  r = await call('PUT', '/api/products/' + P1 + '/stock', { stock: 1 }, M1); ck('merchant sets stock', r.s == 200);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 2, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C);
  ck('order above stock rejected', r.s == 400);
  r = await call('PUT', '/api/products/' + P2 + '/stock', { stock: 1 }, M1); ck('merchant2 cannot set stock of merchant1 product', r.s == 403);
  r = await call('PUT', '/api/products/' + P1 + '/stock', { stock: 99999 }, M1); ck('stock above 9999 rejected', r.s == 400);
  // ---- التخفيض ----
  r = await call('POST', '/api/products/' + P1 + '/flash', { pct: 25, hours: 24 }, M2); ck('other merchant cannot discount', r.s == 403);
  r = await call('POST', '/api/products/' + P1 + '/flash', { pct: 95, hours: 24 }, M1); ck('discount above 90 rejected', r.s == 400);
  r = await call('POST', '/api/products/' + P1 + '/flash', { pct: 25, hours: 24 }, M1); ck('merchant sets 25% flash', r.s == 200);
  r = await call('GET', '/api/products'); const fp = r.d.products.find(x => x.id == P1);
  ck('flash price stored (15000)', fp && fp.flash_price == 15000 && fp.flash_end > Date.now());
  // ---- المراجعات ----
  r = await call('POST', '/api/reviews', { product: P1, rating: 9 }, C); ck('invalid rating rejected', r.s == 400);
  r = await call('POST', '/api/reviews', { product: P1, rating: 5, comment: 'ممتاز' }, M1); ck('merchant cannot review own product', r.s == 400);
  r = await call('POST', '/api/reviews', { product: P1, rating: 4, comment: 'جيد' }, C); ck('customer reviews', r.s == 200);
  r = await call('GET', '/api/reviews?product=' + P1); ck('review counted (avg 4)', r.d.count == 1 && r.d.avg == 4);
  // ---- مراجعة الموظفين ----
  const sname = 'st' + tag;
  r = await call('POST', '/api/admin/merchants', { username: sname, password: 'abc123', role: 'staff', store_name: 'x' }, A); ck('create staff', r.s == 200);
  const S = (await call('POST', '/api/login', { phone: sname, password: 'abc123' })).d.token;
  const newP = await call('POST', '/api/products', { name: 'مرفوض ' + tag, descr: 'd', price: 5000, store: 'home', cat: 'مطبخ', stock: 5 }, M2);
  r = await call('GET', '/api/staff/pending', null, S); ck('staff sees pending product', r.s == 200 && r.d.products.some(x => x.id == newP.d.id));
  r = await call('POST', '/api/staff/products/' + newP.d.id + '/reject', { note: 'صور غير واضحة' }, S); ck('staff rejects', r.s == 200);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: newP.d.id, qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C); ck('rejected product cannot be bought', r.s == 400);
  r = await call('GET', '/api/notifications', null, M2); ck('merchant notified of rejection with reason', r.d.notifications.some(x => x.msg.includes('رُفض') && x.msg.includes('صور غير واضحة')));
  r = await call('POST', '/api/admin/products/' + newP.d.id + '/approve', {}, A); ck('approve after rejection', r.s == 200);
  r = await call('GET', '/api/notifications', null, M2); ck('merchant notified of approval', r.d.notifications.some(x => x.msg.includes('تمت الموافقة') && x.msg.includes('مرفوض ' + tag)));
  r = await call('GET', '/api/staff/pending', null, C); ck('customer cannot see staff queue', r.s == 403);
  // ---- حذف منتج التاجر ----
  r = await call('DELETE', '/api/products/' + newP.d.id, null, M2); ck('merchant deletes own product', r.s == 200);
  r = await call('DELETE', '/api/products/' + P2, null, M1); ck('merchant1 cannot delete merchant2 product', r.s == 403);
  // ---- البانرات والنسخ الاحتياطية والتجريبي ----
  r = await call('GET', '/api/banners'); ck('public banners endpoint', r.s == 200);
  r = await call('GET', '/api/admin/backup', null, C); ck('customer cannot download backup', r.s == 403);
  r = await call('GET', '/api/admin/backup', null, A); ck('admin backup', r.s == 200);
  r = await call('POST', '/api/admin/demo-products', {}, A); ck('demo products create', r.s == 200);
  r = await call('DELETE', '/api/admin/demo-products', null, A); ck('demo products delete', r.s == 200);
  r = await call('GET', '/api/admin/deliveries', null, A); ck('admin deliveries list', r.s == 200);
  r = await call('GET', '/api/admin/deliveries', null, M1); ck('merchant cannot see admin deliveries', r.s == 403);
  // ---- ضبط الأمان ----
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 0, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C); ck('qty 0 rejected', r.s == 400);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, M1); ck('merchant cannot buy own product', r.s == 400);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: 'nope', qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C); ck('unknown product rejected', r.s == 400);
  // ---- مواعيد التوصيل حسب المنطقة ----
  {
    const PD = await addApproved(M1, 'منتج توصيل ' + tag, 5000);
    const dayOf = (iso) => new Date(iso + 'T00:00:00Z').getUTCDay();
    const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    const slotOf = async (oid) => (await call('GET', '/api/orders?role=buyer', null, C)).d.orders.find(x => x.id == oid).delivery;
    r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: PD, qty: 1, opt: '' }], delivery: { mode: 'home', zone: 'عبدون', name: 'z', phone: '079', address: 'x' } }, C);
    const sl = (await slotOf(r.d.orders[0].id)).slot;
    ck('west zone gets a slot', r.s == 200 && !!sl && sl.group == 'غرب عمّان');
    ck('west slot is Sunday or Wednesday', !!sl && [0, 3].includes(dayOf(sl.date)));
    ck('slot is not in the past (Amman date)', !!sl && sl.date >= today);
    r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: PD, qty: 1, opt: '' }], delivery: { mode: 'home', zone: 'الجبيهة', name: 'z', phone: '079', address: 'x' } }, C);
    const sn = (await slotOf(r.d.orders[0].id)).slot;
    ck('north zone slot is Tuesday or Saturday', !!sn && sn.group == 'شمال عمّان' && [2, 6].includes(dayOf(sn.date)));
    r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: PD, qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C);
    ck('pickup order has no delivery slot', r.s == 200 && !(await slotOf(r.d.orders[0].id)).slot);
  }
  // ---- الإشعارات على الهاتف ----
  r = await call('GET', '/api/push/key'); ck('push public key served (65 bytes)', r.s == 200 && Buffer.from(r.d.key, 'base64url').length == 65);
  r = await call('POST', '/api/push/subscribe', { subscription: { endpoint: 'http://insecure.example/x', keys: { p256dh: 'a', auth: 'b' } } }, C); ck('insecure endpoint rejected', r.s == 400);
  r = await call('POST', '/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sub/1', keys: { p256dh: 'a', auth: 'b' } } }, C); ck('subscribe without login rejected', (await call('POST', '/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sub/1', keys: { p256dh: 'a', auth: 'b' } } })).s == 401);
  const dummy = { endpoint: 'https://push.example/sub/' + tag, keys: { p256dh: require('crypto').createECDH('prime256v1').generateKeys() || '', auth: 'AAAAAAAAAAAAAAAAAAAAAA' } };
  { const ec = require('crypto').createECDH('prime256v1'); ec.generateKeys(); dummy.keys.p256dh = ec.getPublicKey().toString('base64url'); }
  r = await call('POST', '/api/push/subscribe', { subscription: dummy }, C); ck('subscribe saved', r.s == 200);
  r = await call('POST', '/api/push/subscribe', { subscription: dummy }, C); ck('re-subscribe updates, no duplicate', r.s == 200);
  r = await call('POST', '/api/push/test', {}, C); ck('push test runs for each device (unreachable host is caught)', r.s == 200 && r.d.devices >= 1 && r.d.statuses.length == r.d.devices);
  r = await call('POST', '/api/orders', { pay: 'cash', items: [{ id: P1, qty: 1, opt: '' }], delivery: { mode: 'pick', name: 'z', phone: '079' } }, C); ck('order works while a push fails in background', r.s == 200);
  // ---- اختبار تشفير Web Push وتوقيع VAPID ----
  {
    const crypto = require('crypto'), push = require('../push');
    const k = push.genVapid(), ua = crypto.createECDH('prime256v1'); ua.generateKeys();
    const auth = crypto.randomBytes(16).toString('base64url');
    const body = push.encryptPayload('مرحبا', ua.getPublicKey().toString('base64url'), auth);
    const salt = body.subarray(0, 16), idl = body[20], asPub = body.subarray(21, 21 + idl), ct = body.subarray(21 + idl);
    const hk = (i, s, n, l) => Buffer.from(crypto.hkdfSync('sha256', i, s, n, l));
    const ikm = hk(ua.computeSecret(asPub), Buffer.from(auth, 'base64url'), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPub]), 32);
    const cek = hk(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), nonce = hk(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
    const dc = crypto.createDecipheriv('aes-128-gcm', cek, nonce); dc.setAuthTag(ct.subarray(ct.length - 16));
    const pt = Buffer.concat([dc.update(ct.subarray(0, ct.length - 16)), dc.final()]);
    ck('web push payload decrypts to original text', pt.subarray(0, pt.length - 1).toString('utf8') == 'مرحبا' && pt[pt.length - 1] == 2);
    const auth2 = push.vapidAuth('https://fcm.googleapis.com/fcm/send/x', k, 'https://souq-plus.onrender.com');
    const jwt = auth2.match(/t=([^,]+)/)[1], [h, bd, sg] = jwt.split('.');
    const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), Buffer.from(k.pub, 'base64url')]), format: 'der', type: 'spki' });
    ck('VAPID JWT signature verifies', crypto.verify('sha256', Buffer.from(h + '.' + bd), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sg, 'base64url')));
    ck('VAPID aud is push service origin', JSON.parse(Buffer.from(bd, 'base64url')).aud == 'https://fcm.googleapis.com');
  }
  console.log(fails ? `\n${fails} FAILED` : '\nall extra checks passed');
  process.exitCode = fails ? 1 : 0;
})();
