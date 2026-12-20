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
