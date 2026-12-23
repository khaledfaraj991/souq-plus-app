'use strict';
// Web Push بدون مكتبات خارجية (RFC 8291 للتشفير، RFC 8292 لمفاتيح VAPID)
const crypto = require('crypto');
const b64u = b => Buffer.from(b).toString('base64url');

function genVapid() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { pub: publicKey.export({ type: 'spki', format: 'der' }).subarray(-65).toString('base64url'), priv: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

function vapidAuth(endpoint, keys, subject) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const data = head + '.' + body;
  const sig = crypto.sign('sha256', Buffer.from(data), { key: keys.priv, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + data + '.' + b64u(sig) + ', k=' + keys.pub;
}

function hkdf(ikm, salt, info, len) { return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len)) }

function encryptPayload(text, p256dh, authSecret) {
  const uaPub = Buffer.from(p256dh, 'base64url'), authB = Buffer.from(authSecret, 'base64url');
  const as = crypto.createECDH('prime256v1'); as.generateKeys();
  const asPub = as.getPublicKey();
  const secret = as.computeSecret(uaPub);
  const salt = crypto.randomBytes(16);
  const ikm = hkdf(secret, authB, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}

// يرجع رمز الحالة: 201 نجاح، 404/410 يعني أن الاشتراك انتهى ويجب حذفه
async function sendPush(sub, text, keys, subject) {
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { TTL: '86400', Urgency: 'normal', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: vapidAuth(sub.endpoint, keys, subject) },
    body: encryptPayload(text, sub.p256dh, sub.auth),
    signal: AbortSignal.timeout(15000),
  });
  return r.status;
}

module.exports = { genVapid, encryptPayload, sendPush, vapidAuth };
