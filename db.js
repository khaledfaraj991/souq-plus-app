'use strict';
/* طبقة قاعدة البيانات: Turso (libSQL عبر HTTP، بدون أي مكتبة) أو SQLite محلي للتجربة على الكمبيوتر. */
const T = 20000;
const dec = v => v.type === 'null' ? null : v.type === 'integer' || v.type === 'float' ? Number(v.value) : v.type === 'blob' ? Buffer.from(v.base64 || '', 'base64') : v.value;
function enc(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
  if (typeof v === 'bigint') return { type: 'integer', value: String(v) };
  if (typeof v === 'number') return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  if (Buffer.isBuffer(v)) return { type: 'blob', base64: v.toString('base64') };
  return { type: 'text', value: String(v) };
}
const rowsOf = r => { const cols = r.cols.map(c => c.name); return r.rows.map(row => { const o = {}; cols.forEach((c, i) => { o[c] = dec(row[i]) }); return o }) };

class HranaStream {
  constructor(cl) { this.cl = cl; this.baton = null; this.base = cl.base }
  async send(reqs, close) {
    const body = { baton: this.baton, requests: reqs.concat(close ? [{ type: 'close' }] : []) };
    const r = await fetch(this.base + '/v2/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + this.cl.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(T) });
    const t = await r.text();
    if (!r.ok) { this.baton = null; throw new Error('Turso HTTP ' + r.status + ': ' + t.slice(0, 200)) }
    const d = JSON.parse(t);
    this.baton = d.baton || null;
    if (d.base_url) this.base = String(d.base_url).replace(/\/+$/, '');
    const out = [];
    for (let i = 0; i < reqs.length; i++) {
      const x = d.results[i];
      if (!x || x.type === 'error') throw new Error(x && x.error ? x.error.message : 'Turso: no result');
      out.push(x.response.result);
    }
    return out;
  }
  async q(sql, args) { return rowsOf((await this.send([{ type: 'execute', stmt: { sql, args: (args || []).map(enc) } }], false))[0]) }
  async close() { if (this.baton) { try { await this.send([], true) } catch (_) {} this.baton = null } }
}
class Hrana {
  constructor(url, token) { this.base = url.replace(/^libsql:\/\//, 'https://').replace(/\/+$/, ''); this.token = token; this.kind = 'turso' }
  stream() { return new HranaStream(this) }
  async q(sql, args) { const s = this.stream(); return rowsOf((await s.send([{ type: 'execute', stmt: { sql, args: (args || []).map(enc) } }], true))[0]) }
  async batch(list) { const s = this.stream(); await s.send(list.map(sql => ({ type: 'execute', stmt: { sql, args: [] } })), true) }
}

function runLocal(d, sql, args) {
  const st = d.prepare(sql), a = (args || []).map(v => v === undefined ? null : typeof v === 'boolean' ? +v : v);
  if (/^\s*(select|pragma|with)/i.test(sql)) return st.all(...a);
  st.run(...a); return [];
}
class Local {
  constructor(file) { this.file = file; this.kind = 'local'; this.main = this.open() }
  open() { const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(this.file); d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000'); return d }
  stream() { const d = this.open(); return { q: async (s, a) => runLocal(d, s, a), close: async () => { try { d.close() } catch (_) {} } } }
  async q(sql, args) { return runLocal(this.main, sql, args) }
  async batch(list) { list.forEach(s => this.main.exec(s)) }
}
function openDb(env, dataDir) {
  const url = env.TURSO_URL || env.TURSO_DATABASE_URL, token = env.TURSO_TOKEN || env.TURSO_AUTH_TOKEN;
  if (url) { if (!token) throw new Error('TURSO_TOKEN مفقود'); return new Hrana(url, token) }
  require('fs').mkdirSync(dataDir, { recursive: true });
  return new Local(require('path').join(dataDir, 'souq.db'));
}
module.exports = { openDb };
