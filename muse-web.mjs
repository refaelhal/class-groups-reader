// Calendar requests from Muse via a public HTTPS page (20 Dec, his ask: never tap an approval button,
// and he will not create a mailbox or supply passwords — Muse does everything itself).
// Muse's WhatsApp messages do not reach this linked-device reader, and GitHub writes need his approval
// tap every time, so Muse publishes the pending request on a public static page it controls and updates
// that page whenever a calendar change is needed. This server polls the page and runs the ops.
// Page content (plain text somewhere in the page, e.g. inside <pre>):
//   [[muse-cal v1]]
//   ```json
//   {"id":"<unique>","ops":[...],"sig":"<hex hmac>"}
//   ```
// Signing: sig = hex(HMAC-SHA256(secret, id + "\n" + JSON.stringify(ops))) where ops is the exact ops
// array from the payload, re-serialized with JSON.stringify (no spaces). The secret is shared: vault
// secret MUSE_CAL_SECRET here, and held by Muse in its cron instructions. Anyone who finds the public
// URL still cannot inject ops without the secret. OFF unless both MUSE_CAL_URL (https) and
// MUSE_CAL_SECRET are set (env, or vault secrets of the same names). Each request id runs once (ids
// kept on disk, shared with the WhatsApp route). Result posts to PR #293 as school-cal-done, label
// "request muse-web (<id>)", via cal.mjs handleOps. Fail closed; logs carry ids/counts only.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { vaultSecrets } from './vault.mjs';
import { MARKER, alreadyDone, markDone } from './muse-cal.mjs';

const POLL_MS = 30_000;
const MAX_BYTES = 100_000;
const MAX_TEXT = 30_000;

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

/** Canonical string that is signed: id + "\n" + JSON.stringify(ops). Exported for tests/Muse. */
export function canonical(id, ops) { return id + '\n' + JSON.stringify(ops); }
export function signPayload(id, ops, secret) {
  return createHmac('sha256', secret).update(canonical(id, ops), 'utf8').digest('hex');
}
export function verifySig(req, secret) {
  if (!req || typeof req.sig !== 'string' || !/^[0-9a-f]{64}$/.test(req.sig)) return false;
  const want = Buffer.from(signPayload(req.id, req.ops, secret), 'hex');
  const got = Buffer.from(req.sig, 'hex');
  return want.length === got.length && timingSafeEqual(want, got);
}

const unescapeHtml = (s) => s
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Parse page text. Returns {id, ops, sig} or null (no request / malformed: fail closed). */
export function parsePayload(text) {
  if (!text || text.length > MAX_BYTES) return null;
  const at = text.indexOf(MARKER);
  if (at < 0) return null;
  const slice = unescapeHtml(text.slice(at + MARKER.length, at + MARKER.length + MAX_TEXT));
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(slice);
  if (!m) return null;
  let req;
  try { req = JSON.parse(m[1]); } catch { return null; }
  if (!req || typeof req.id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(req.id)) return null;
  if (!Array.isArray(req.ops) || !req.ops.length || req.ops.length > 20) return null;
  if (!req.ops.every((o) => o && typeof o.op === 'string')) return null;
  if (typeof req.sig !== 'string') return null;
  return { id: req.id, ops: req.ops, sig: req.sig };
}

/** Gate one fetched page. Returns 'off'|'ignored'|'bad-sig'|'duplicate'|'ran'. Deps injectable for tests. */
export async function processPage(text, runOps, cfg, deps = {}) {
  if (!cfg) return 'off';
  const req = parsePayload(text);
  if (!req) return 'ignored';
  if (!verifySig(req, cfg.secret)) { console.log('[muse-web] bad signature, ignored'); return 'bad-sig'; }
  const seen = deps.alreadyDone || alreadyDone;
  const mark = deps.markDone || markDone;
  if (seen(req.id)) return 'duplicate';
  mark(req.id); // mark first: a crash mid-run must not replay calendar changes
  console.log(`[muse-web] request ${req.id}: ${req.ops.length} op(s)`);
  await runOps({ id: req.id, ops: req.ops });
  return 'ran';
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

/** One poll. Returns processPage status, or 'off' / 'error'. Deps injectable for tests. */
export async function pollOnce(runOps, deps = {}) {
  const cfg = deps.cfg !== undefined ? deps.cfg : webConfig();
  if (!cfg) return 'off';
  try {
    const text = await fetchPage(cfg.url, deps.fetchImpl || fetch);
    return await processPage(text, runOps, cfg, deps);
  } catch (e) { console.log('[muse-web] ' + e.message); return 'error'; }
}

let started = false, wasOn = null;
export function startMuseWeb(runOps) {
  if (started) return; started = true;
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const on = !!webConfig();
      if (on !== wasOn) { wasOn = on; console.log('[muse-web] ' + (on ? 'polling public page for calendar requests' : 'off (MUSE_CAL_URL/MUSE_CAL_SECRET not set)')); }
      if (on) await pollOnce(runOps);
    } catch (e) { console.log('[muse-web] ' + e.message); }
    busy = false;
  };
  tick(); setInterval(tick, POLL_MS);
}
