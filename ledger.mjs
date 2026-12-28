// 27 Dec (his "make sure there is never a drop again; find why it happens and make sure it can't happen again"):
// what used to be lost silently is now kept on the server's disk until it is done.
// 1. Outbox: a comment for PR #293 or issue #302 that GitHub refused (network, outage, rate limit) used to be dropped
//    after 4 tries, and one waiting in memory was lost when the reader restarted. Now it waits in WA_DIR/outbox and is
//    sent again every 2 minutes until GitHub takes it.
// 2. Unanswered list: each teacher/staff message and each alert posted on #293 waits in WA_DIR/unacked.json until the
//    watcher thread answers {"op":"ack","upTo":<comment id>}. On 23, 24 and 25 Dec the thread's subscription to #293
//    died and teacher messages sat there unread for hours with nobody knowing. Now, in school hours, a message still
//    unanswered after 15 minutes puts the label "unhandled" on #293 (anyone, a scheduled check included, can see it
//    with one cheap call) and a short reminder comment goes up every 30 minutes (wakes the thread if it still listens).
// 3. Heartbeat: every 15 minutes the body of issue #302 says when the server was last alive and whether WhatsApp is
//    connected, so a dead server or a dead link is visible without waiting for a message.
// Message text is never logged here; the files hold only what was going to be posted anyway.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const DIR = process.env.WA_DIR || '/tmp';
const REPO = process.env.WAKE_REPO || 'refaelhal/school-tracker';
const PR = Number(process.env.WAKE_PR || 293);
const QUIET = Number(process.env.WAKE_QUIET_ISSUE || 302);
const UNACKED = () => DIR + '/unacked.json';
const OUTBOX = () => DIR + '/outbox';
// 27 Dec (his "make sure this never happens again"): the wake inbox. The watcher thread is subscribed to this quiet draft
// pull request only. It gets a copy of each teacher/staff message, alert and reminder, and nothing else, so calendar
// answers and test traffic on #293 no longer wake it. #293 stays the full record. WAKE_INBOX_PR=0 turns the copy off.
const INBOX = Number(process.env.WAKE_INBOX_PR || 304);
export const STALE_MS = 15 * 60_000, REMIND_MS = 30 * 60_000;

const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, v) => { const t = p + '.tmp'; writeFileSync(t, JSON.stringify(v)); renameSync(t, p); };

// ---------- unanswered list ----------
export function track(id, kind = 'msg', at = Date.now()) {
  if (!id) return;
  const l = readJson(UNACKED(), []);
  if (!l.some((x) => x.id === id)) l.push({ id, kind, at });
  writeJson(UNACKED(), l.slice(-500));
}
export function ack(upTo) {
  const n = Number(upTo);
  if (!n) throw new Error('ack needs upTo: the newest #293 comment id the watcher handled');
  const before = readJson(UNACKED(), []);
  const left = before.filter((x) => x.id > n);
  writeJson(UNACKED(), left);
  return { acked: before.length - left.length, left: left.length };
}
export function pending(now = Date.now()) {
  const l = readJson(UNACKED(), []);
  const oldest = l.length ? Math.min(...l.map((x) => x.at)) : 0;
  return { count: l.length, oldestMin: oldest ? Math.round((now - oldest) / 60000) : 0, ids: l.map((x) => x.id).slice(-20) };
}

// ---------- outbox ----------
export function outboxAdd(target, body, kind = '') {
  mkdirSync(OUTBOX(), { recursive: true });
  const name = Date.now() + '-' + randomBytes(3).toString('hex') + '.json';
  writeJson(OUTBOX() + '/' + name, { target, body, kind, at: Date.now() });
  console.log('[ledger] kept for later: a comment for #' + target);
}
export function outboxCount() { try { return readdirSync(OUTBOX()).filter((f) => f.endsWith('.json')).length; } catch { return 0; } }

let tokenFn = () => '', quietFn = () => false, beatFn = () => ({});
const api = (path, init = {}) => fetch('https://api.github.com/repos/' + REPO + path, { ...init, headers: { authorization: 'Bearer ' + tokenFn(), accept: 'application/vnd.github+json', 'user-agent': 'wa-reader', 'content-type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(20_000) });

/** POST a comment; returns its id, or 0 if GitHub did not take it. */
export async function postComment(target, body, key = '') {
  const r = await api(`/issues/${target}/comments`, { method: 'POST', body: JSON.stringify({ body }), ...(key ? { headers: { authorization: 'Bearer ' + key } } : {}) });
  if (!r.ok) { console.log('[ledger] GitHub answered ' + r.status); return 0; }
  return (await r.json()).id || 0;
}
/** Copy one #293 post to the wake inbox (kept in the outbox if GitHub refuses it). id = the #293 comment id to ack; key = the
 *  GitHub key, for callers that run before or without startLedger (the supervisor's crash alert). Never throws. */
export async function inboxCopy(body, id = 0, key = '') {
  if (!INBOX) return false;
  const text = body + (id ? `\n\n\`on #${PR}: ${id}\`` : '');
  let done = 0;
  try { done = await postComment(INBOX, text, key); } catch (e) { console.log('[ledger] inbox: ' + e.message); }
  if (!done) try { outboxAdd(INBOX, text); } catch (e) { console.log('[ledger] inbox not kept: ' + e.message); }
  return !!done;
}
export async function flushOutbox() {
  if (!tokenFn()) return 0;
  let files = [];
  try { files = readdirSync(OUTBOX()).filter((f) => f.endsWith('.json')).sort(); } catch { return 0; }
  let sent = 0;
  for (const f of files) {
    const p = OUTBOX() + '/' + f, it = readJson(p, null);
    if (!it) { rmSync(p, { force: true }); continue; }
    let id = 0;
    try { id = await postComment(it.target, it.body + '\n\n_(sent late: GitHub did not take it at ' + new Date(it.at).toISOString() + ')_'); } catch (e) { console.log('[ledger] ' + e.message); }
    if (!id && it.target === INBOX) continue; // a problem with the wake inbox must not hold back #293 or #302
    if (!id) break; // still failing: keep the order, try again later
    if (it.target === PR && it.kind) { track(id, it.kind, it.at); await inboxCopy(it.body, id); }
    rmSync(p, { force: true }); sent++;
  }
  if (sent) console.log('[ledger] sent ' + sent + ' kept comment(s)');
  return sent;
}

// ---------- the check every 5 minutes ----------
let lastRemind = 0, labelOn = null, lastBeat = 0;
export async function tick(now = Date.now()) {
  if (!tokenFn()) return;
  await flushOutbox().catch((e) => console.log('[ledger] outbox: ' + e.message));
  const p = pending(now);
  const stale = p.count > 0 && p.oldestMin * 60000 >= STALE_MS;
  if (stale && labelOn !== true) {
    const r = await api(`/issues/${PR}/labels`, { method: 'POST', body: JSON.stringify({ labels: ['unhandled'] }) }).catch(() => null);
    if (r?.ok) labelOn = true;
  } else if (!p.count && labelOn !== false) {
    const r = await api(`/issues/${PR}/labels/unhandled`, { method: 'DELETE' }).catch(() => null);
    if (r && (r.ok || r.status === 404)) labelOn = false;
  }
  if (stale && !quietFn(new Date(now)) && now - lastRemind >= REMIND_MS) {
    lastRemind = now;
    const note = `<!-- school-wa v1 reminder -->\n${p.count} item(s) on #${PR} not answered yet (oldest ${p.oldestMin} minutes): comment ids ${p.ids.join(', ')}. Watcher: handle them, then send {"op":"ack","upTo":<newest handled id>}.`;
    await postComment(PR, note).catch(() => 0);
    await inboxCopy(note);
  }
  if (now - lastBeat >= 15 * 60_000) {
    lastBeat = now;
    const b = beatFn();
    const at = new Date(now).toISOString();
    const body = `The WhatsApp server posts here every school message that is not from a teacher or staff member (students, and David's own messages as context). Teacher/staff messages and alerts go to PR #${PR}, which wakes the watcher thread at once.\n\n<!-- school-heartbeat v1 ${at} -->\nServer heartbeat: ${at}\nWhatsApp connected: ${b.connected ? 'yes' : 'no'}\nLast live group message: ${b.lastGroupLiveMin ?? '?'} min ago\nLast live message of any kind: ${b.lastLiveMin ?? '?'} min ago\nUnanswered on #${PR}: ${p.count}${p.count ? ' (oldest ' + p.oldestMin + ' min)' : ''}\nWaiting in outbox: ${outboxCount()}${(b.polls || []).map((x) => '\n' + x).join('')}`;
    await api(`/issues/${QUIET}`, { method: 'PATCH', body: JSON.stringify({ body }) }).catch(() => null);
  }
}
let started = false;
export function startLedger({ token, quiet, beat } = {}) {
  if (token) tokenFn = token; if (quiet) quietFn = quiet; if (beat) beatFn = beat;
  if (started) return; started = true;
  let busy = false;
  const run = async () => { if (busy) return; busy = true; try { await tick(); } catch (e) { console.log('[ledger] ' + e.message); } busy = false; };
  setTimeout(run, 30_000).unref?.();
  setInterval(run, 5 * 60_000).unref?.();
}
export const _test = { setFns: (t, q, b) => { tokenFn = t; quietFn = q; beatFn = b; }, reset: () => { lastRemind = 0; labelOn = null; lastBeat = 0; } };
