// Calendar requests from Muse via a dedicated mail.tm mailbox (20 Dec, his ask: never tap an approval
// button; Muse does everything itself, one lasting-allow tap on the first Gmail send, then silence).
// GitHub writes and artifact-share ask every time, and Muse's WhatsApp chat does not reach this reader,
// so Muse's watch sends calendar requests by Gmail to a mail.tm mailbox Muse created itself. This
// server polls that mailbox via the mail.tm API every 30 s. A message counts only when BOTH hold:
// sender is exactly refaelhalevy2010@gmail.com AND the body carries a valid HMAC signature (same
// signing format as the queue page, muse-web.mjs), so spoofing the sender is not enough.
// Body format: marker [[muse-cal v1]] then a JSON object
//   {"id":"...","created_at":"...","expires_at":"...","payload":"...","sig":"..."}
// payload is an exact JSON string {"note":"...","ops":[school-cal ops, max 20]}; sig is lowercase hex
// HMAC-SHA256 keyed with MUSE_CAL_SECRET over "muse-cal-queue v1\n<id>\n<created_at>\n<expires_at>\n<payload>".
// OFF unless vault secrets (or env) MUSE_MAIL_ADDRESS + MUSE_MAIL_PASSWORD + MUSE_CAL_SECRET are set.
// Expired skipped; each id runs once (persisted, shared dedupe store); processed messages deleted.
// Results post to PR #293 as school-cal-done, label "request muse-mail (<id>)", via cal.mjs handleOps.
// Fail closed; logs ids/counts only, never content or secrets.
// Mailbox service: mail.tm — https://mail.tm (attribution per their terms).
import { vaultSecrets } from './vault.mjs';
import { alreadyDone, markDone } from './muse-cal.mjs';
import { parseRequest, verifySig } from './muse-web.mjs';

const API = 'https://api.mail.tm';
const POLL_MS = 30_000;
const MAX_PER_POLL = 5;
export const ALLOWED_SENDER = 'refaelhalevy2010@gmail.com';
const MARKER = '[[muse-cal v1]]';

export function mailConfig(env = process.env, vault = null) {
  let v = vault;
  if (v === null) { try { v = vaultSecrets(); } catch { v = {}; } }
  const address = (env.MUSE_MAIL_ADDRESS || v.MUSE_MAIL_ADDRESS || '').trim();
  const password = (env.MUSE_MAIL_PASSWORD || v.MUSE_MAIL_PASSWORD || '').trim();
  const secret = (env.MUSE_CAL_SECRET || v.MUSE_CAL_SECRET || '').trim();
  if (!address || !password || !secret) return null; // OFF
  return { address, password, secret };
}

/** Extract the signed request JSON object after the marker. Returns object or null. */
export function extractRequest(body) {
  if (!body || typeof body !== 'string' || body.length > 100_000) return null;
  const at = body.indexOf(MARKER);
  if (at < 0) return null;
  const start = body.indexOf('{', at + MARKER.length);
  if (start < 0) return null;
  // Try progressively shorter ends so trailing text/quoting after the object is tolerated.
  for (let end = body.lastIndexOf('}'); end > start; end = body.lastIndexOf('}', end - 1)) {
    try { const o = JSON.parse(body.slice(start, end + 1)); if (o && typeof o === 'object') return o; } catch {}
  }
  return null;
}

/** Plain-text body of a mail.tm message, falling back to de-tagged HTML when text is empty/markerless. */
export function messageText(msg) {
  const text = typeof msg?.text === 'string' ? msg.text : '';
  if (text.includes(MARKER)) return text;
  const html = Array.isArray(msg?.html) ? msg.html.join('\n') : (typeof msg?.html === 'string' ? msg.html : '');
  if (!html) return text;
  const plain = html
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/div>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  return plain.includes(MARKER) ? plain : text;
}

/** Sender email from mail.tm's {address,name} (or a bare string), lowercased. */
export function senderAddress(msg) {
  const raw = String(msg?.from?.address || msg?.from?.name || msg?.from || '');
  const m = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(raw);
  return (m ? m[0] : raw.trim()).toLowerCase();
}

/** Gate one fetched message {from, text, html}. Returns status string. Deps injectable for tests. */
export async function processMessage(msg, runOps, cfg, deps = {}) {
  if (!cfg) return 'off';
  const body = messageText(msg);
  const reject = async (status, id = '') => {
    // A marker-bearing rejection must not vanish silently (20 Dec: two test mails were consumed
    // and deleted with no trace). Report status/shape only — never body content or secrets.
    if (body.includes(MARKER) && deps.onReject) {
      try { await deps.onReject({ status, id, from: senderAddress(msg), textLen: (msg?.text || '').length, htmlLen: (Array.isArray(msg?.html) ? msg.html.join('') : msg?.html || '').length }); } catch {}
    }
    console.log(`[muse-mail] rejected ${status}${id ? ' ' + id : ''}`);
    return status;
  };
  if (senderAddress(msg) !== ALLOWED_SENDER) return reject('bad-sender');
  const req = extractRequest(body);
  const parsed = req && parseRequest(req);
  if (!parsed) return reject('ignored', req?.id || '');
  const seen = deps.alreadyDone || alreadyDone;
  const mark = deps.markDone || markDone;
  const now = deps.now !== undefined ? deps.now : Date.now();
  if (seen(parsed.id)) return reject('duplicate', parsed.id);
  if (!verifySig(req, cfg.secret)) return reject('bad-sig', parsed.id);
  const exp = Date.parse(req.expires_at);
  if (!Number.isFinite(exp) || exp <= now) { mark(parsed.id); return reject('expired', parsed.id); }
  mark(parsed.id); // mark first: a crash mid-run must not replay calendar changes
  console.log(`[muse-mail] request ${parsed.id}: ${parsed.ops.length} op(s)`);
  await runOps(parsed);
  return 'ran';
}

async function api(fetchImpl, path, opts = {}, token = null) {
  const r = await fetchImpl(API + path, {
    ...opts,
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error('mail.tm ' + path + ' ' + r.status);
  return r.status === 204 ? null : r.json();
}

/** One poll: auth, list, fetch+gate up to MAX_PER_POLL, delete processed. Deps injectable for tests. */
export async function pollMailOnce(runOps, deps = {}) {
  const cfg = deps.cfg !== undefined ? deps.cfg : mailConfig();
  if (!cfg) return ['off'];
  const fetchImpl = deps.fetchImpl || fetch;
  try {
    const { token } = await api(fetchImpl, '/token', { method: 'POST', body: JSON.stringify({ address: cfg.address, password: cfg.password }) });
    const list = await api(fetchImpl, '/messages?page=1', {}, token);
    // mail.tm returns hydra:member for ld+json, a bare array for application/json — accept both.
    const members = (Array.isArray(list) ? list : (list?.['hydra:member'] || [])).slice(0, MAX_PER_POLL);
    const out = [];
    for (const m of members) {
      const full = await api(fetchImpl, '/messages/' + encodeURIComponent(m.id), {}, token);
      out.push(await processMessage(full, runOps, cfg, deps));
      try { await api(fetchImpl, '/messages/' + encodeURIComponent(m.id), { method: 'DELETE' }, token); } catch {}
    }
    return out.length ? out : ['empty'];
  } catch (e) { console.log('[muse-mail] ' + e.message); return ['error']; }
}

let started = false, wasOn = null;
export function startMuseMail(runOps, onReject = null) {
  if (started) return; started = true;
  let busy = false;
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const on = !!mailConfig();
      if (on !== wasOn) { wasOn = on; console.log('[muse-mail] ' + (on ? 'polling mailbox for calendar requests' : 'off (MUSE_MAIL_ADDRESS/MUSE_MAIL_PASSWORD/MUSE_CAL_SECRET not set)')); }
      if (on) await pollMailOnce(runOps, { onReject });
    } catch (e) { console.log('[muse-mail] ' + e.message); }
    busy = false;
  };
  tick(); setInterval(tick, POLL_MS);
}
