// اختبار خدمة العملاء: شات الزبون + الرد الآلي + صندوق الأدمن
const BASE = process.env.BASE || 'http://localhost:3111';
let fails = 0;
const ok = (c, msg) => { console.log((c ? 'PASS ' : 'FAIL ') + msg); if (!c) fails++ };
async function call(m, path, body, tok) {
  const r = await fetch(BASE + path, { method: m, headers: Object.assign({ 'Content-Type': 'application/json' }, tok ? { Authorization: 'Bearer ' + tok } : {}), body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
(async () => {
  const reg = await call('POST', '/api/register', { name: 'زبون اختبار', phone: '0790000' + Math.floor(100 + Math.random() * 899), password: 'secret12' });
  ok(reg.status === 200 && reg.body.token, 'تسجيل زبون جديد');
  const tok = reg.body.token;
  const g0 = await call('GET', '/api/support', null, tok);
  ok(g0.status === 200 && Array.isArray(g0.body.messages) && g0.body.messages.length === 0, 'سجل الشات يبدأ فارغاً');
  const t1 = await call('POST', '/api/support', { action: 'track' }, tok);
  const m1 = t1.body.messages || [];
  ok(m1.length === 2 && m1[0].from_who === 'user' && m1[0].body === 'وين طلبي؟', 'زر "وين طلبي؟" يحفظ رسالة الزبون بنصها');
  ok(m1[1] && m1[1].from_who === 'bot' && /لم يتم العثور على طلبات/.test(m1[1].body), 'البوت يرد على "وين طلبي؟" بدون طلبات');
  const t2 = await call('POST', '/api/support', { action: 'human' }, tok);
  ok(t2.body.messages.length === 4, 'زر "كلمني أحد" يضيف رسالتين');
  const t3 = await call('POST', '/api/support', { text: 'وين الفاتورة؟' }, tok);
  ok(t3.body.messages.slice(-2)[0].body === 'وين الفاتورة؟', 'نص حر يُحفظ');
  const bad1 = await call('POST', '/api/support', { action: 'hack' }, tok);
  ok(bad1.status === 400, 'خيار غير معروف مرفوض');
  const bad2 = await call('POST', '/api/support', { text: '   ' }, tok);
  ok(bad2.status === 400, 'رسالة فارغة مرفوضة');
  const noAuth = await call('GET', '/api/support');
  ok(noAuth.status === 401, 'الشات يتطلب تسجيل الدخول');
  // admin
  const adm = await call('POST', '/api/login', { phone: 'admin', password: process.env.ADMIN_PASSWORD || 'adminpass1' });
  const atok = adm.body.token;
  const th = await call('GET', '/api/admin/support', null, atok);
  const mine = (th.body.threads || []).find(t => t.user_id === reg.body.user.id);
  ok(th.status === 200 && mine && mine.unread === 3, 'الأدمن يشوف المحادثة مع عدد الرسائل الجديدة');
  ok((await call('GET', '/api/admin/support', null, tok)).status === 403, 'الزبون لا يقدر يفتح صندوق الأدمن');
  const rep = await call('POST', '/api/admin/support/' + reg.body.user.id, { text: 'أهلاً، شو المشكلة؟' }, atok);
  ok(rep.status === 200 && rep.body.messages.slice(-1)[0].from_who === 'admin', 'رد الأدمن يوصل للمحادثة');
  await call('GET', '/api/admin/support/' + reg.body.user.id, null, atok);
  const again = await call('GET', '/api/admin/support', null, atok);
  ok((again.body.threads.find(t => t.user_id === reg.body.user.id) || {}).unread === 0, 'فتح المحادثة يصفّر العداد');
  const mineNow = await call('GET', '/api/support', null, tok);
  ok(mineNow.body.messages.slice(-1)[0].from_who === 'admin', 'الزبون يشوف رد الأدمن');
  console.log(fails ? fails + ' failed' : 'support checks passed');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1) });
