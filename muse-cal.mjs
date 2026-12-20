// Calendar requests from Muse's own WhatsApp chat with him (20 Dec, his ask: never tap an approval button).
// Muse judges school messages and, instead of posting a school-cal comment on PR #293 (GitHub writes need his
// approval tap every time, and no standing Allow exists), sends him a normal WhatsApp message containing:
//   [[muse-cal v1]]
//   ```json
//   {"id":"<unique>","ops":[...]}
//   ```
// This server is a linked device on his WhatsApp, so it sees that message and runs the same ops as cal.mjs.
// Safety: OFF unless MUSE_WA_JID is set (env, or vault secret of the same name) to the exact JID of the
// Muse chat. Only incoming (not fromMe) messages from that exact chat are looked at, only the marker block
// is read, nothing from that private chat is forwarded to PR #293 or logged, and each request id runs once
// (ids kept on disk). The result is posted to PR #293 as school-cal-done, like the comment route.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { vaultSecrets } from './vault.mjs';

export const MARKER = '[[muse-cal v1]]';
export const DISCOVER_TOKEN = '[[muse-cal-discover v1]]';
const DISCOVER_FILE = (process.env.WA_DIR || '/tmp') + '/muse-cal-discover.json';
const DISCOVER_EVERY_MS = 3600_000; // at most one discovery post per hour
const DONE_FILE = (process.env.WA_DIR || '/tmp') + '/muse-cal-done.json';
const MAX_TEXT = 30_000;

export function museJid() {
  try { return (process.env.MUSE_WA_JID || vaultSecrets().MUSE_WA_JID || '').trim(); } catch { return (process.env.MUSE_WA_JID || '').trim(); }
}

/** Parse one WhatsApp message text. Returns {id, ops} or null (not a request / malformed: fail closed). */
export function parseMuseCal(text) {
  if (!text || text.length > MAX_TEXT) return null;
  const at = text.indexOf(MARKER);
  if (at < 0) return null;
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text.slice(at + MARKER.length));
  if (!m) return null;
  let req;
  try { req = JSON.parse(m[1]); } catch { return null; }
  if (!req || typeof req.id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(req.id)) return null;
  if (!Array.isArray(req.ops) || !req.ops.length || req.ops.length > 20) return null;
  if (!req.ops.every((o) => o && typeof o.op === 'string')) return null;
  return { id: req.id, ops: req.ops };
}


/**
 * Pull readable text out of any WhatsApp message shape. Plain chats use conversation/extendedTextMessage,
 * but official AI/business chats (Muse's included) may wrap text in richResponseMessage, interactiveMessage,
 * botForwardedMessage, templateMessage, buttonsMessage etc. Walk the object (bounded) and join string
 * values of text-like fields; also unwrap ephemeral/viewOnce/botForwarded containers.
 */
export function extractTextDeep(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 6) return '';
  const parts = [];
  for (const [k, v] of Object.entries(message)) {
    if (typeof v === 'string') {
      if (['conversation', 'text', 'caption', 'body', 'title', 'subtitle', 'displayText', 'contentText', 'footerText', 'headerText', 'messageText', 'name'].includes(k)) parts.push(v);
    } else if (Array.isArray(v)) {
      for (const item of v.slice(0, 20)) { const t = extractTextDeep(item, depth + 1); if (t) parts.push(t); }
    } else if (v && typeof v === 'object') {
      const t = extractTextDeep(v, depth + 1); if (t) parts.push(t);
    }
    if (parts.join('\n').length > MAX_TEXT) break;
  }
  return parts.join('\n').slice(0, MAX_TEXT);
}

let done = null;
function loadDone() {
  if (done) return done;
  try { done = new Set(JSON.parse(readFileSync(DONE_FILE, 'utf8')).ids || []); } catch { done = new Set(); }
  return done;
}
export function alreadyDone(id) { return loadDone().has(id); }
export function markDone(id) {
  const s = loadDone(); s.add(id);
  const ids = [...s].slice(-500); // keep the last 500 request ids
  done = new Set(ids);
  try { mkdirSync(DONE_FILE.slice(0, DONE_FILE.lastIndexOf('/')), { recursive: true }); writeFileSync(DONE_FILE, JSON.stringify({ ids }), { mode: 0o600 }); } catch {}
}

/**
 * Handle one incoming WhatsApp message. Returns true if it was from the Muse chat (handled or ignored
 * privately — caller must not forward it anywhere), false if it is not from that chat.
 * runOps(req) executes the ops and posts the result; injected by reader.mjs from cal.mjs.
 */
export async function maybeMuseCal({ chat, fromMe, text }, runOps) {
  const jid = museJid();
  if (!jid || chat !== jid) return false;
  if (fromMe) return true; // his own messages in that chat: private, never forwarded, never executed
  const req = parseMuseCal(text);
  if (!req) return true; // ordinary Muse message: private, ignored
  if (alreadyDone(req.id)) { console.log('[muse-cal] duplicate request ignored'); return true; }
  markDone(req.id); // mark first: a crash mid-run must not replay calendar changes
  console.log(`[muse-cal] request ${req.id}: ${req.ops.length} op(s)`);
  try { await runOps(req); } catch (e) { console.log('[muse-cal] ' + e.message); }
  return true;
}

/**
 * One-time discovery (20 Dec): MUSE_WA_JID is not set yet and he cannot find Muse's WhatsApp number/JID
 * from his phone. While unconfigured, a live incoming message containing DISCOVER_TOKEN makes the server
 * post ONE comment to PR #293 with only the sender chat JID + timestamp, so Muse can read it and set
 * MUSE_WA_JID in the vault. No message content beyond the token is read, saved or forwarded; the chat's
 * other messages keep the existing non-school handling. Rate-limited to one post per hour (persisted on
 * disk, marked before posting so a crash/repeat cannot spam), and fully disabled once MUSE_WA_JID is set.
 * Returns true if the token message was consumed (caller must not forward/save it), false otherwise.
 * post(chat, tsSeconds) posts the comment; injected by reader.mjs from wake.mjs.
 */
export async function maybeDiscover({ chat, fromMe, live, text, ts }, post, opts = {}) {
  const configured = opts.jid !== undefined ? opts.jid : museJid();
  if (configured) return false; // discovery is fully disabled once MUSE_WA_JID is set
  if (!live || fromMe || !chat || !text || text.length > MAX_TEXT || !text.includes(DISCOVER_TOKEN)) return false;
  const file = opts.file || DISCOVER_FILE;
  const now = opts.now !== undefined ? opts.now : Date.now();
  let lastAt = 0;
  try { lastAt = Number(JSON.parse(readFileSync(file, 'utf8')).lastAt) || 0; } catch {}
  if (now - lastAt < DISCOVER_EVERY_MS) { console.log('[muse-cal] discovery ignored (rate limit)'); return true; }
  try { mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true }); writeFileSync(file, JSON.stringify({ lastAt: now }), { mode: 0o600 }); } catch {}
  console.log('[muse-cal] discovery token seen; posting sender chat JID to PR #293'); // never log the JID itself
  try { await post(chat, ts); } catch (e) { console.log('[muse-cal] discovery post: ' + e.message); }
  return true;
}
