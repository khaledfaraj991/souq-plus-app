'use strict';
/* خادم Hrana-over-HTTP تجريبي (يشبه Turso) فوق node:sqlite — للاختبار فقط. الباتون يُستعمل مرة واحدة. */
const http = require('http'), crypto = require('crypto'), { DatabaseSync } = require('node:sqlite');
module.exports = function (file, token, port) {
  const streams = new Map(); let hits = 0;
  const val = v => v === null || v === undefined ? { type: 'null' } : Buffer.isBuffer(v) || v instanceof Uint8Array ? { type: 'blob', base64: Buffer.from(v).toString('base64') } : typeof v === 'number' ? (Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v }) : typeof v === 'bigint' ? { type: 'integer', value: String(v) } : { type: 'text', value: String(v) };
  const arg = a => a.type === 'null' ? null : a.type === 'integer' ? Number(a.value) : a.type === 'float' ? a.value : a.type === 'blob' ? Buffer.from(a.base64, 'base64') : a.value;
  const s = http.createServer((req, res) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      hits++;
      if (req.url !== '/v2/pipeline' || req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); return res.end('{"error":"unauthorized"}') }
      const body = JSON.parse(b); let st;
      if (body.baton) { st = streams.get(body.baton); if (!st) { res.writeHead(400); return res.end('{"error":"bad baton"}') } streams.delete(body.baton) }
      else { const d = new DatabaseSync(file); d.exec('PRAGMA busy_timeout=5000'); st = { d } }
      let closed = false;
      const results = body.requests.map(r => {
        if (r.type === 'close') { closed = true; return { type: 'ok', response: { type: 'close' } } }
        try {
          const q = st.d.prepare(r.stmt.sql), a = (r.stmt.args || []).map(arg);
          if (/^\s*(select|pragma|with)/i.test(r.stmt.sql)) {
            const rows = q.all(...a), cols = rows.length ? Object.keys(rows[0]) : (q.columns ? q.columns().map(c => c.name) : []);
            return { type: 'ok', response: { type: 'execute', result: { cols: cols.map(name => ({ name, decltype: null })), rows: rows.map(o => cols.map(c => val(o[c]))), affected_row_count: 0, last_insert_rowid: null } } };
          }
          const x = q.run(...a);
          return { type: 'ok', response: { type: 'execute', result: { cols: [], rows: [], affected_row_count: Number(x.changes), last_insert_rowid: String(x.lastInsertRowid) } } };
        } catch (e) { return { type: 'error', error: { message: e.message, code: 'SQLITE_ERROR' } } }
      });
      let baton = null;
      if (closed) { try { st.d.close() } catch (_) {} } else { baton = crypto.randomBytes(12).toString('hex'); streams.set(baton, st) }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ baton, base_url: null, results }));
    });
  });
  s.hits = () => hits; s.open = () => streams.size;
  return new Promise(ok => s.listen(port, '127.0.0.1', () => ok(s)));
};
