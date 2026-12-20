// Calendar requests from Muse via its public queue page (20 Dec, his ask: never tap an approval button,
// and he will not create a mailbox or supply passwords — Muse does everything itself).
// Muse's WhatsApp messages do not reach this linked-device reader, and GitHub writes need his approval
// tap every time, so Muse publishes pending calendar requests on a public static page it controls and
// updates that page when a change is needed. This server polls the page every 30 s, no JS executed.
// The page HTML contains one block:
//   <script id="muse-cal-queue" type="application/json">
//   {"version":1,"updated_at":"...","requests":[{id,created_at,expires_at,payload,sig}, ...]}
//   </script>
// payload is an exact JSON string: {"note":"...","ops":[school-cal ops, max 20]}.
// sig is lowercase hex HMAC-SHA256, keyed with the shared secret, over exactly:
//   "muse-cal-queue v1\n<id>\n<created_at>\n<expires_at>\n<payload>"
// The secret is shared: vault secret MUSE_CAL_SECRET here, held by Muse in its cron instructions.
// Anyone who finds the public URL still cannot inject ops without it. OFF unless both MUSE_CAL_URL
// (https) and MUSE_CAL_SECRET are set (env, or vault secrets of the same names). Expired requests are
// skipped; each id runs once (persisted, shared with the WhatsApp route). Results post to PR #293 as
// school-cal-done, label "request muse-web (<id>)", via cal.mjs handleOps. Fail closed; logs ids/counts only.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { vaultSecrets } from './vault.mjs';
import { alreadyDone, markDone } from './muse-cal.mjs';

const POLL_MS = 30_000;
const MAX_BYTES = 200_000;
const MAX_PER_POLL = 5;

export function webConfig(env = process.env, vault = null) {
  let v = vault;
  if (v === null) { try { v = vaultSecrets(); } catch { v = {}; } }
  const url = (env.MUSE_CAL_URL || v.MUSE_CAL_URL || '').trim();
  const secret = (env.MUSE_CAL_SECRET || v.MUSE_CAL_SECRET || '').trim();
  if (!url || !secret) return null; // OFF
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:') return null; // https only, fail closed
  return { url, secret };
}

/** Exact string that is signed. Exported for tests/Muse. */
export function canonical(id, createdAt, expiresAt, payload) {
  return `muse-cal-queue v1\n${id}\n${createdAt}\n${expiresAt}\n${payload}`;
}
export function signRequest(id, createdAt, expiresAt, payload, secret) {
  return createHmac('sha256', secret).update(canonical(id, createdAt, expiresAt, payload), 'utf8').digest('hex');
}
export function verifySig(req, secret) {
  if (!req || typeof req.sig !== 'string' || !/^[0-9a-f]{64}$/.test(req.sig)) return false;
  const want = Buffer.from(signRequest(req.id, req.created_at, req.expires_at, req.payload, secret), 'hex');
  const got = Buffer.from(req.sig, 'hex');
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Extract the queue block from page HTML without executing JS. Returns requests array or null. */
export function extractQueue(html) {
  if (!html || html.length > MAX_BYTES) return null;
  const m = /<script\b[^>]*\bid=["']muse-cal-queue["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!m) return null;
  let q;
  try { q = JSON.parse(m[1].trim()); } catch { return null; }
  if (!q || q.version !== 1 || !Array.isArray(q.requests) || q.requests.length > 20) return null;
  return q.requests;
}

/** Validate one request's shape + payload. Returns {id, ops} or null. Sig/expiry checked by caller. */
export function parseRequest(req) {
  if (!req || typeof req.id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(req.id)) return null;
  if (typeof req.created_at !== 'string' || typeof req.expires_at !== 'string') return null;
  if (typeof req.payload !== 'string' || req.payload.length > 30_000) return null;
  let p;
  try { p = JSON.parse(req.payload); } catch { return null; }
  if (!p || !Array.isArray(p.ops) || !p.ops.length || p.ops.length > 20) return null;
  if (!p.ops.every((o) => o && typeof o.op === 'string')) return null;
  return { id: req.id, ops: p.ops };
}

/** Gate one fetched page. Returns array of per-request statuses. Deps injectable for tests. */
export async function processPage(html, runOps, cfg, deps = {}) {
  if (!cfg) return ['off'];
  const requests = extractQueue(html);
  if (!requests) return ['ignored'];
  const seen = deps.alreadyDone || alreadyDone;
  const mark = deps.markDone || markDone;
  const now = deps.now !== undefined ? deps.now : Date.now();
  const out = [];
  let ran = 0;
  for (const req of requests) {
    const parsed = parseRequest(req);
    if (!parsed) { out.push('ignored'); continue; }
    if (seen(parsed.id)) { out.push('duplicate'); continue; }
    if (!verifySig(req, cfg.secret)) { console.log('[muse-web] bad signature, ignored'); out.push('bad-sig'); continue; }
    const exp = Date.parse(req.expires_at);
    if (!Number.isFinite(exp) || exp <= now) { mark(parsed.id); out.push('expired'); continue; }
    if (ran >= MAX_PER_POLL) { out.push('deferred'); continue; } // next poll picks it up
    mark(parsed.id); // mark first: a crash mid-run must not replay calendar changes
    console.log(`[muse-web] request ${parsed.id}: ${parsed.ops.length} op(s)`);
    await runOps(parsed);
    ran++; out.push('ran');
  }
  return out;
}

async function fetchPage(url, fetchImpl) {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), headers: { 'user-agent': 'wa-reader' } });
  if (!r.ok) throw new Error('fetch ' + r.status);
  if (r.url && !r.url.startsWith('https://')) throw new Error('redirected off https');
  const reader = r.body?.getReader?.();
  if (!reader) { const t = await r.text(); if (t.length > MAX_BYTES) throw new Error('page too big'); return t; }
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) { try { await reader.cancel(); } catch {} throw new Error('page too big'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One poll. Returns processPage statuses, or ['off'] / ['error']. Deps injectable for tests. */
export async function pollOnce(runOps, deps = {}) {
  const cfg = deps.cfg !== undefined ? deps.cfg : webConfig();
  if (!cfg) return ['off'];
  try {
    const html = await fetchPage(cfg.url, deps.fetchImpl || fetch);
    return await processPage(html, runOps, cfg, deps);
  } catch (e) { console.log('[muse-web] ' + e.message); return ['error']; }
}

let started = false, wasOn = null;
export function startMuseWeb(runOps) {
  if (started) return; started = true;
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const on = !!webConfig();
      if (on !== wasOn) { wasOn = on; console.log('[muse-web] ' + (on ? 'polling queue page for calendar requests' : 'off (MUSE_CAL_URL/MUSE_CAL_SECRET not set)')); }
      if (on) await pollOnce(runOps);
    } catch (e) { console.log('[muse-web] ' + e.message); }
    busy = false;
  };
  tick(); setInterval(tick, POLL_MS);
}
