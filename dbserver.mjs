// The app's main database, on the always-free Oracle server (his choice 10 Dec 16:50: "a database with no daily limit").
// SQLite file on the server's disk (node:sqlite, no native build). The Cloudflare Worker reaches it through a Cloudflare
// quick tunnel (outbound only: no open ports, TLS by Cloudflare), and every request + answer is also AES-256-GCM encrypted
// with a key derived from the app key, with a timestamp + nonce so a captured request can't be replayed.
// Cloudflare D1 stays a full mirror (the Worker writes both) and the fallback when this server is away.
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, chmodSync, writeFileSync, statfsSync, statSync } from 'node:fs';
import os from 'node:os';

const PORT = 8787;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS records (space TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0, server_ts INTEGER NOT NULL, PRIMARY KEY (space, id));
CREATE INDEX IF NOT EXISTS records_pull ON records (space, server_ts);
CREATE INDEX IF NOT EXISTS records_remind ON records (kind, deleted);
CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, space TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS subs_space ON subs (space);
CREATE TABLE IF NOT EXISTS sent (k TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wa (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS wa_at ON wa (at);
CREATE TABLE IF NOT EXISTS d1meter (day TEXT PRIMARY KEY, r INTEGER NOT NULL, w INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vm_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;
// Import order + how each table is paged from D1 (the Worker's /api/vm/export).
const TABLES = ['records', 'subs', 'sent', 'wa'];
const UPSERT = {
  records: `INSERT INTO records (space, id, kind, data, updated_at, deleted, server_ts) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (space, id) DO UPDATE SET kind = excluded.kind, data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted,
    server_ts = excluded.server_ts WHERE excluded.updated_at > records.updated_at OR excluded.server_ts > records.server_ts`,
  subs: 'INSERT OR REPLACE INTO subs (endpoint, space, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)',
  sent: 'INSERT OR IGNORE INTO sent (k, at) VALUES (?, ?)',
  wa: 'INSERT INTO wa (k, v, at) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, at = excluded.at WHERE excluded.at >= wa.at',
};
const COLS = { records: ['space', 'id', 'kind', 'data', 'updated_at', 'deleted', 'server_ts'], subs: ['endpoint', 'space', 'p256dh', 'auth', 'created_at'], sent: ['k', 'at'], wa: ['k', 'v', 'at'] };

const log = (...a) => console.log('[db]', ...a);
const val = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);

export function startDbServer({ appKey, appUrl, file, publicUrl }) {
  if (!appKey || !appUrl) { log('no app key/url: database server off'); return; }
  const key = createHash('sha256').update('vmdb|' + appKey).digest();
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const meta = (k, v) => (v === undefined ? db.prepare('SELECT v FROM vm_meta WHERE k = ?').get(k)?.v ?? null : db.prepare('INSERT OR REPLACE INTO vm_meta (k, v) VALUES (?, ?)').run(k, String(v)));
  const cache = new Map();
  const stmt = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); if (cache.size > 300) cache.clear(); cache.set(sql, s); } return s; };
  const returns = (sql) => /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
  const one = (sql, params, mode) => {
    const s = stmt(sql);
    const p = (params ?? []).map(val);
    if (mode === 'all' || returns(sql)) return { results: s.all(...p), success: true, meta: { changes: 0 } };
    const r = s.run(...p);
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  };
  // Guard: never let the disk fill (his rule: "make sure we never reach its limits"). Under 1 GB free, writes are refused
  // (the Worker then writes to D1 only and Claude is woken by the stats it gets in every hello).
  const diskFree = () => { try { const s = statfsSync(file); return s.bavail * s.bsize; } catch { return Infinity; } };
  const stats = () => ({ dbBytes: (() => { try { return statSync(file).size; } catch { return 0; } })(), diskFree: diskFree(), memFree: os.freemem(), memTotal: os.totalmem(), load: os.loadavg()[0] });
  const exec = ({ mode, stmts }) => {
    const writes = stmts.some((x) => !returns(x.sql));
    if (writes && diskFree() < 1e9) throw new Error('disk nearly full');
    if (mode === 'batch') {
      db.exec('BEGIN');
      try { const out = stmts.map((x) => one(x.sql, x.params, 'run')); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
    return one(stmts[0].sql, stmts[0].params, mode);
  };

  // ---------- encrypted request/answer ----------
  const seen = new Map();
  const open = (b64) => {
    const buf = Buffer.from(b64, 'base64');
    const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const j = JSON.parse(Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8'));
    if (Math.abs(Date.now() - j.ts) > 120_000 || seen.has(j.n)) throw new Error('stale');
    seen.set(j.n, j.ts);
    if (seen.size > 20000) for (const [n, t] of seen) if (Date.now() - t > 150_000) seen.delete(n);
    return j;
  };
  const seal = (obj) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64');
  };
  createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') { res.end('ok'); return; }
    // Own AI (his 15 Dec 23:33 "never the 2 a.m. limit again"): the free Oracle A1 server 'school-llm' (10.0.0.50, llama.cpp,
    // VCN only) answers when Cloudflare's free AI day is used up. Same sealed request/answer as /q.
    if (req.method === 'POST' && req.url === '/llm') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        let j;
        try { j = open(Buffer.concat(chunks).toString('utf8')); } catch { res.statusCode = 403; res.end(); return; }
        let out;
        try {
          const r = await fetch((process.env.LLM_URL || 'http://10.0.0.50:8080') + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messages: j.messages, max_tokens: Math.min(Number(j.max_tokens) || 400, 800), temperature: 0, cache_prompt: true, ...(j.json ? { response_format: { type: 'json_object' } } : {}) }),
            signal: AbortSignal.timeout(Math.min(Number(j.timeoutMs) || 120_000, 240_000)) });
          const a = await r.json().catch(() => null);
          const content = a?.choices?.[0]?.message?.content;
          out = r.ok && typeof content === 'string' ? { ok: true, r: { content, usage: a.usage, timings: a.timings } } : { ok: false, error: 'llm ' + r.status + ' ' + JSON.stringify(a).slice(0, 200) };
        } catch (e) { out = { ok: false, error: ('llm ' + String(e.message || e) + ' ' + String(e.cause?.code || e.cause?.message || '')).slice(0, 240) }; }
        res.setHeader('content-type', 'text/plain');
        res.end(seal(out));
      });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/q') { res.statusCode = 404; res.end(); return; }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let j;
      try { j = open(Buffer.concat(chunks).toString('utf8')); } catch { res.statusCode = 403; res.end(); return; }
      let out;
      try { out = { ok: true, r: exec(j) }; } catch (e) { out = { ok: false, error: String(e.message || e).slice(0, 300) }; }
      res.setHeader('content-type', 'text/plain');
      res.end(seal(out));
    });
  }).listen(PORT, '127.0.0.1', () => log('listening on 127.0.0.1:' + PORT));

  // ---------- copy from D1 (first time: everything; after a gap: what changed since) ----------
  let importing = false;
  const api = async (path, init = {}) => {
    const r = await fetch(appUrl + path, { ...init, headers: { authorization: 'Bearer ' + appKey, 'content-type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(path.split('?')[0] + ' ' + r.status + ' ' + (await r.text()).slice(0, 200));
    return r.json();
  };
  // Tables held in full ('' = all). A copy taken from the KV snapshot (D1 unreadable) leaves old WhatsApp history out:
  // until a real D1 copy succeeds, the Worker keeps 'wa' + 'sent' reads on D1 and this server retries the full copy.
  const partialTables = () => (meta('tables') ? meta('tables').split(',') : null);
  async function importAll(full) {
    if (importing) return;
    importing = true;
    try {
      try { await importD1(full); meta('tables', ''); db.prepare("DELETE FROM vm_meta WHERE k = 'tables'").run(); }
      catch (e) {
        if (meta('ready') === '1' && !partialTables()) throw e; // already a full copy: only a catch-up failed, try later
        log('D1 copy failed (' + e.message + '), copying from the KV snapshot');
        await importKv();
      }
    } finally { importing = false; }
  }
  async function importKv() {
    const have = [];
    for (const t of TABLES) {
      const page = await api('/api/vm/export?' + new URLSearchParams({ table: t, source: 'kv' }));
      const ins = stmt(UPSERT[t]);
      db.exec('BEGIN');
      try { for (const row of page.rows) ins.run(...COLS[t].map((c) => val(row[c]))); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (!page.partial) have.push(t);
      log(`kv copy ${t}: ${page.rows.length} rows${page.partial ? ' (partial)' : ''}`);
    }
    meta('tables', have.join(','));
    meta('ready', '1');
    meta('importedAt', new Date().toISOString());
  }
  async function importD1(full) {
    {
      const since = full ? null : {
        records: Number(db.prepare('SELECT MAX(server_ts) m FROM records').get().m || 0) - 600_000_000, // 10 min back (server_ts is µs)
        wa: Number(db.prepare('SELECT MAX(at) m FROM wa').get().m || 0) - 600_000,
      };
      let n = 0;
      for (const t of TABLES) {
        let cursor = null;
        for (;;) {
          const q = new URLSearchParams({ table: t, limit: '1000' });
          if (cursor) q.set('after', JSON.stringify(cursor));
          if (since && since[t] != null) q.set('since', String(Math.max(0, since[t])));
          const page = await api('/api/vm/export?' + q);
          const ins = stmt(UPSERT[t]);
          db.exec('BEGIN');
          try { for (const row of page.rows) ins.run(...COLS[t].map((c) => val(row[c]))); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
          n += page.rows.length;
          if (!page.next) break;
          cursor = page.next;
        }
      }
      meta('ready', '1');
      meta('importedAt', new Date().toISOString());
      log(`${full ? 'full copy' : 'catch-up'} done: ${n} rows`);
    }
  }

  // ---------- tunnel + hello ----------
  let url = null;
  async function hello() {
    if (!url) return;
    const ready = meta('ready') === '1';
    const tables = () => partialTables() ?? undefined;
    try {
      const r = await api('/api/vm/hello', { method: 'POST', body: JSON.stringify({ url, ready, stats: stats(), tables: tables() }) });
      const partial = !!partialTables();
      if (r.catchup || !ready || partial) {
        await importAll(!ready || partial).then(() => api('/api/vm/hello', { method: 'POST', body: JSON.stringify({ url, ready: true, stats: stats(), caughtUp: true, tables: tables() }) }))
          .catch((e) => log('copy failed (tries again): ' + e.message));
      }
    } catch (e) { log('hello failed: ' + e.message); }
  }
  async function cloudflared() {
    const bin = file.replace(/[^/]+$/, '') + 'cloudflared';
    if (!existsSync(bin)) {
      const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
      const r = await fetch(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`);
      if (!r.ok) throw new Error('download cloudflared ' + r.status);
      writeFileSync(bin, Buffer.from(await r.arrayBuffer()));
      chmodSync(bin, 0o755);
    }
    return bin;
  }
  async function tunnel() {
    try {
      const bin = await cloudflared();
      const p = spawn(bin, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + PORT], { stdio: ['ignore', 'ignore', 'pipe'] });
      process.once('exit', () => { try { p.kill(); } catch {} });
      p.stderr.on('data', (d) => {
        const m = String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m && m[0] !== url) { url = m[0]; log('tunnel ' + url); setTimeout(hello, 3000); }
      });
      p.on('exit', (c) => { log('tunnel exited ' + c + ', restarting'); url = null; setTimeout(tunnel, 10_000); });
    } catch (e) { log('tunnel failed: ' + e.message); setTimeout(tunnel, 60_000); }
  }
  if (publicUrl) { url = publicUrl; setTimeout(hello, 1000); } else tunnel(); // publicUrl = local test only
  setInterval(hello, 5 * 60_000).unref();
}
