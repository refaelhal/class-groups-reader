// Read-only WhatsApp reader for the school chats, on his free Oracle server as a linked device (like WhatsApp Web).
// It never sends messages and never shows "online". Each new school message goes to Claude at once (wake.mjs).
// It reads every chat (groups and private chats) and WhatsApp Lists (e.g. "Beit Sefer"); Claude decides
// which chats are school ones and keeps mainly those.
// What it keeps (the linked-device session, names, the school list) stays in a SQLite file on the server's own disk.
// 17 Dec (his "Make all six"): messages and files are no longer copied there, and the hourly history sweep is gone.
// Nothing about messages or groups is ever printed, because this repo's logs are public.
//
// MODE=pair  PHONE=972...  -> asks WhatsApp for an 8-letter pairing code and posts it as this commit's status
// MODE=run                 -> stays connected (on the server: until a crash or an update restarts it)
import { unwrap, classify, quotedText, TYPES } from './msgkind.mjs';
import { idBook, addPoll, openVote, setVote, addHistoryVotes, summaries, lineOf } from './polls.mjs';
import makeWASocket, { proto, Browsers, DisconnectReason, useMultiFileAuthState, isJidGroup, fetchLatestWaWebVersion, downloadMediaMessage, decryptPollVote, jidNormalizedUser } from '@whiskeysockets/baileys';
import pino from 'pino';
import { gzipSync } from 'node:zlib';
import { execSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { mkdirSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import { wakeAdd, wakeHello, wakeHelloAgain, postDiscover } from './wake.mjs';
import { cardNumbers, withTeacher } from './teachers.mjs';
import { readUnknownKinds } from './unknownkind.mjs';
import { isZombie, backoffMs, historyDecision, shouldRequestFullSync, buildFullHistorySyncRequest, PROBE_MS, PROBE_TIMEOUT_MS, SWEEP_MS, ANCHOR_FETCH_MIN_INTERVAL_MS, GAP_FILL_MIN_GAP_S } from './watchdog.mjs';
import { startCal, handleOps, postDone } from './cal.mjs';
import { vaultSecrets } from './vault.mjs';
import { startLedger } from './ledger.mjs';
import { appendFileSync } from 'node:fs';
import { maybeMuseCal, museJid, maybeDiscover, extractTextDeep } from './muse-cal.mjs';
import { startMuseWeb } from './muse-web.mjs';
// 21 Dec (his "לעצור את Muse" in the school-tracker channel): Muse's calendar routes (public page + mailbox) are off.
// Only Claude in the school-tracker channel changes his calendars now. Set MUSE_ROUTES=on in /etc/wa-reader.env to turn them back on.
const MUSE_ON = (process.env.MUSE_ROUTES || '').trim() === 'on';
import { startMuseMail } from './muse-mail.mjs';
import { showMedia } from './show.mjs';

const MODE = process.env.MODE || 'run';
// 17 Dec (his "Make all six"): on the server the reader runs until it crashes or an update restarts it. The old
// RUN_MINUTES end (from the GitHub Actions days; the server unit still says 360) restarted it every 6 hours.
const RUN_MS = process.env.WA_DIR && (process.env.MODE || 'run') === 'run' ? Infinity : (Number(process.env.RUN_MINUTES) || 20) * 60_000;
// SERVER mode (10 Dec, his choice "an always-on free server"): WA_DIR = a folder that survives restarts. The session
// lives there and is read from the app only when that folder has no working sign-in; D1 keeps a backup copy.
const DIR = process.env.WA_DIR || '/tmp/wa-auth';
const SERVER = !!process.env.WA_DIR;
// Oracle reclaims an Always Free server that looks idle for 7 days. On the small x86 server only CPU and network count
// (memory doesn't), so in server mode keep the CPU busy ~8 min every hour at the lowest priority (p95 CPU > 20%).
// The reader itself is never slowed: the busy loop runs niced in a child and is killed with the reader.
const SUPERVISOR = SERVER && MODE === 'run' && !process.env.READER_CHILD;
const EVENTS = DIR + '/events.log';
let logLines = 0;
// 27 Dec: only the reader's own one-line notes are kept. The encryption library prints whole session objects (keys)
// on several lines; those lines start with spaces or braces or name keys, and are never written.
const logSafe = (l) => !!l.trim() && !/^[\s{}\]]/.test(l) && !/<Buffer|privKey|ExperimentalWarning|trace-warnings/.test(l) && (/^(\[|save |Connected|Closed|WhatsApp)/.test(l) || !/key|session|ratchet|chain/i.test(l));
if (SUPERVISOR) { try { writeFileSync(EVENTS, readFileSync(EVENTS, 'utf8').split('\n').filter((l) => logSafe(l.slice(21))).join('\n') + '\n'); } catch {} }
function keepLog(text, pre = '') {
  if (!SERVER) return;
  try {
    const at = new Date().toISOString().slice(0, 19) + 'Z ';
    const lines = String(text).split('\n').filter(logSafe).map((l) => at + pre + l.slice(0, 400));
    if (!lines.length) return;
    appendFileSync(EVENTS, lines.join('\n') + '\n');
    if ((logLines += lines.length) > 500) { logLines = 0; const all = readFileSync(EVENTS, 'utf8').split('\n'); if (all.length > 4000) writeFileSync(EVENTS, all.slice(-3000).join('\n')); }
  } catch {}
}
function readLog(o = {}) {
  try {
    let all = readFileSync(EVENTS, 'utf8').split('\n').filter(Boolean);
    if (o.grep) { const re = new RegExp(String(o.grep), 'i'); all = all.filter((l) => re.test(l)); }
    if (o.since) all = all.filter((l) => l.slice(0, 20) >= String(o.since));
    return all.slice(-Math.min(Number(o.n) || 200, 1000));
  } catch (e) { return ['(no log yet: ' + e.message + ')']; }
}
if (SUPERVISOR) {
  const busy = () => { try { const c = spawn('nice', ['-n', '19', process.execPath, '-e', 'const t=Date.now()+8*60e3;while(Date.now()<t){}'], { stdio: 'ignore' }); process.once('exit', () => { try { c.kill(); } catch {} }); } catch {} };
  setTimeout(busy, 60_000).unref();
  setInterval(busy, 60 * 60_000).unref();
  // This process stays up; the WhatsApp reader runs as a child that is restarted whenever it ends (every
  // RUN_MINUTES, after a disconnect, or while not linked yet).
  // 16 Dec 21:56 (his rule: only Claude Duet, GitHub and Oracle): the old Cloudflare app is cut off. No 20-second
  // poke of the app, no database server or tunnel for it, and the tunnel program it downloaded is removed.
  rmSync((process.env.DB_FILE || '/home/wa/app.sqlite').replace(/[^/]+$/, '') + 'cloudflared', { force: true });
  let child = null;
  process.once('exit', () => { try { child?.kill(); } catch {} });
  // 21 Dec: after he logged out the stale device, the reader crashed at every start for an hour and nobody could
  // see it. Now the supervisor keeps the last lines the reader printed on error and, after 3 quick crashes in a
  // row, posts them to PR #293 (at most once an hour), so Claude learns of it at once. Errors only, never messages.
  let quickFails = 0, lastCrashPost = 0, errTail = '';
  // 27 Dec (his "find out why the drops happen"): there was no record of what happened before each drop. The reader's
  // own log lines (connects, disconnect codes, reconnects, GitHub answers; never message text) are now kept in
  // WA_DIR/events.log (last ~3000 lines, survives restarts), readable with the {"op":"log"} calendar request.
  keepLog('[supervisor] server process started');
  const runReader = () => {
    const at = Date.now();
    child = spawn(process.execPath, [new URL(import.meta.url).pathname], { env: { ...process.env, READER_CHILD: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    keepLog('[supervisor] reader started');
    child.stdout.on('data', (d) => { process.stdout.write(d); keepLog(d.toString()); });
    child.stderr.on('data', (d) => { process.stderr.write(d); keepLog(d.toString(), 'err '); errTail = (errTail + d.toString()).split('\n').filter((l) => l && !/ExperimentalWarning|trace-warnings/.test(l)).slice(-8).join('\n').slice(-900); });
    // A quick end (not linked yet, no network) waits 5 min; a normal end restarts at once.
    child.on('exit', (code, sig) => {
      keepLog('[supervisor] reader ended: code ' + code + (sig ? ' signal ' + sig : '') + ' after ' + Math.round((Date.now() - at) / 60000) + ' min');
      const quick = Date.now() - at < 60_000;
      quickFails = quick && code ? quickFails + 1 : 0;
      if (quickFails >= 3 && Date.now() - lastCrashPost > 60 * 60_000) {
        lastCrashPost = Date.now();
        import('./cal.mjs').then(({ postDone }) => postDone('<!-- school-wa v1 alert -->\nThe reader crashed ' + quickFails + ' times in a row at start (exit ' + code + '). Nothing reaches the server until this is fixed. Last error lines:\n```\n' + (errTail || '(none)') + '\n```')).catch(() => {});
      }
      setTimeout(runReader, quick ? (quickFails >= 3 ? 5 * 60_000 : 60_000) : 15_000);
    });
  };
  runReader();
  await new Promise(() => {}); // the supervisor never ends; systemd restarts it only on update/crash
}

// ---------- storage ----------
const seal = (obj) => JSON.stringify(obj);
const open = (v) => JSON.parse(v);
// The reader's own key/value table (wa: k, v, at) in the server's SQLite file, the same table the old app used,
// so everything already saved (session backup, school list, names, messages) is still there.
let kv = null;
function store() {
  if (kv) return kv;
  const db = new DatabaseSync(process.env.DB_FILE || '/home/wa/app.sqlite');
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS wa (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS wa_at ON wa (at);');
  kv = {
    db,
    up: db.prepare('INSERT INTO wa (k, v, at) VALUES (?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, at = excluded.at'),
    del: db.prepare('DELETE FROM wa WHERE k = ?'),
    page: db.prepare('SELECT k, v, at FROM wa WHERE k >= ? AND k < ? AND k > ? ORDER BY k LIMIT ?'),
  };
  return kv;
}
async function put(items = [], del = []) {
  const s = store(), now = Date.now();
  if (del.includes('school')) throw new Error('the school list cannot be deleted');
  s.db.exec('BEGIN');
  try {
    for (const it of items) s.up.run(String(it.k), String(it.v), now);
    for (const k of del) s.del.run(String(k));
    s.db.exec('COMMIT');
  } catch (e) { s.db.exec('ROLLBACK'); throw e; }
  return { ok: true, at: now };
}
async function list(prefix, limit = 1000) {
  const s = store(), out = [];
  let after = '';
  for (;;) {
    const rows = s.page.all(prefix, prefix + '\uffff', after, limit);
    out.push(...rows);
    if (rows.length < limit) return out;
    after = rows.at(-1).k;
  }
}

// The session folder travels as an encrypted tar.gz, split into chunks under state:0, state:1, ...
const CHUNK = 1_400_000;
async function loadState() {
  // 21 Dec: this used to delete the whole session folder. On the server that folder (/var/lib/wa-reader) sits in a
  // root-owned parent, so deleting the folder itself failed, the reader crashed at every start, and after he logged
  // the old device out nothing ran at all. It also took the saved school files with it. Now only the WhatsApp sign-in
  // files are removed; the folder, the saved files and the seen lists stay.
  mkdirSync(DIR, { recursive: true });
  if (SERVER) wipeSession(); else { rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true }); }
  const rows = (await list('state:')).sort((a, b) => Number(a.k.slice(6)) - Number(b.k.slice(6)));
  if (!rows.length) return false;
  storedChunks = rows.length;
  const parts = rows.map((r) => open(r.v));
  const n = parts[0].n;
  if (parts.length < n) throw new Error('session incomplete');
  const tgz = Buffer.from(parts.slice(0, n).map((p) => p.d).join(''), 'base64');
  execSync(`tar -xzf - -C ${DIR}`, { input: tgz, maxBuffer: 512 * 1024 * 1024 });
  return true;
}
let lastTar = null, storedChunks = 0, lastStateSave = 0;
async function saveState() {
  // 9 Dec: a save taken while Baileys was rewriting creds.json stored an EMPTY creds.json and the link was lost.
  // Never store a session whose creds.json is missing, empty or not valid JSON; keep the last good copy instead.
  try {
    const c = JSON.parse(readFileSync(DIR + '/creds.json', 'utf8'));
    if (!c || !c.noiseKey || !c.signedIdentityKey) throw new Error('incomplete');
  } catch (e) { console.log('session not saved: creds.json not ready (' + e.message + ')'); return; }
  const tar = execSync(`tar --sort=name -cf - -C ${DIR} .`, { maxBuffer: 512 * 1024 * 1024 });
  if (lastTar && tar.equals(lastTar)) return;
  const b64 = gzipSync(tar).toString('base64');
  const chunks = [];
  for (let i = 0; i < b64.length; i += CHUNK) chunks.push(b64.slice(i, i + CHUNK));
  const items = chunks.map((d, i) => ({ k: 'state:' + i, v: seal({ n: chunks.length, d }) }));
  const del = [];
  for (let i = chunks.length; i < storedChunks; i++) del.push('state:' + i);
  await put(items, del);
  storedChunks = chunks.length;
  lastTar = tar;
}

// ---------- messages ----------
const groups = {}; // every chat: { name, kind: 'group' | 'dm', size }
let groupsDirty = false;
const people = {}; // who wrote: { jid: name } from WhatsApp names and contacts
let peopleDirty = false;
function person(jid, name) { if (jid && name && people[jid] !== name) { people[jid] = name; peopleDirty = true; } }
let skip = new Set(); // chats Claude marked as not school: their messages are not saved
const labels = {}; // WhatsApp Lists: { id: { name, deleted, chats: [jid] } }
let hadLabels = false;
function withLists() {
  const out = {};
  for (const [jid, c] of Object.entries(groups)) out[jid] = { ...c, kind: c.kind || (isJidGroup(jid) ? 'group' : 'dm'), lists: [] };
  for (const l of Object.values(labels)) if (!l.deleted) for (const jid of l.chats || []) (out[jid] ??= { kind: isJidGroup(jid) ? 'group' : 'dm', lists: [] }).lists.push(l.name);
  return out;
}
const pending = new Map();
let keep = new Set(); // the school chats (Claude's list): only these ever go to Claude
// 16 Dec 21:20: after a restart the list comes from the app only once the new tunnel address is known (up to 5 min);
// until then every chat was saved and one non-school message reached Claude. The last good list is now kept on the
// server's disk and loaded first, and only chats on the list ever go to Claude.
const SCHOOL_FILE = (process.env.WA_DIR || '/tmp/wa-auth') + '/school-list.json';
function setSchool(v) {
  if (!v || !(v.keep || []).length) return false;
  skip = new Set(v.skip || []); keep = new Set(v.keep);
  if (SERVER) try { writeFileSync(SCHOOL_FILE, JSON.stringify({ keep: v.keep, skip: v.skip || [] }), { mode: 0o600 }); } catch {}
  return true;
}
if (SERVER) try { const v = JSON.parse(readFileSync(SCHOOL_FILE, 'utf8')); skip = new Set(v.skip || []); keep = new Set(v.keep || []); } catch {}
const MEDIA_TYPES = new Set(['image', 'audio', 'document', 'video', 'sticker']); // 21 Dec: a sticker can carry text, so Claude sees it as a picture
// the kinds themselves: msgkind.mjs
// POLL VOTES (his 14 Dec 15:02 "next time detect it yourself"; 28 Dec 18:56 "תעשה שאתה רואה הצבעות"): a vote is encrypted with
// the poll's secret, so every school poll's secret + options are kept on disk (14 days) and the votes are counted per
// option (polls.mjs). Only totals, and a teacher's own vote, ever leave the server. A vote wakes nobody.
const POLLS_FILE = DIR + '/polls.json';
let polls = {};
try { polls = JSON.parse(readFileSync(POLLS_FILE, 'utf8')); } catch {}
const ids = idBook();
readUnknownKinds(proto, (k) => !!TYPES[k], (t) => console.log('[kind] ' + t));
let pollsTimer = null;
function savePolls() { // a burst of votes is one write
  pollsTimer ??= setTimeout(() => { pollsTimer = null; try { mkdirSync(DIR, { recursive: true }); writeFileSync(POLLS_FILE, JSON.stringify(polls), { mode: 0o600 }); } catch {} }, 2000);
}
const mine = () => [curSock?.user?.id, curSock?.user?.lid].filter(Boolean).map((j) => jidNormalizedUser(j));
const whoIs = (key) => ids.all(key?.fromMe ? mine() : [key?.participant, key?.participantAlt]);
function takeVote(m, upd) {
  const pk = upd.pollCreationMessageKey || {}, p = polls[pk.id];
  if (!p || p.chat !== m.key.remoteJid) { diag.pollVotesNoPoll = (diag.pollVotesNoPoll || 0) + 1; return; }
  const voters = whoIs({ fromMe: m.key.fromMe, participant: m.key.participant || m.participant, participantAlt: m.key.participantAlt });
  const hashes = openVote(p, pk.id, upd.vote, voters, ids.all([...(p.creators || []), pk.participant, ...(pk.fromMe ? mine() : [])]), decryptPollVote);
  if (!hashes) { diag.pollVotesClosed = (diag.pollVotesClosed || 0) + 1; return; }
  diag.pollVotes = (diag.pollVotes || 0) + 1;
  setVote(p, { ids: voters, hashes, ts: upd.senderTimestampMs || Number(m.messageTimestamp) * 1000 });
  savePolls();
}
const teacherIds = (l) => { const t = selfCfg().authors || []; return l.map(digits).some((d) => d && t.includes(d)); };
const pollList = (o = {}) => summaries(polls, teacherIds, o);
const forwardedIds = new Set(); // chat:id already sent to Claude this run (catch-up dedupe)
// 21 Dec (his "a message just came in the לשון group" but nothing arrived): counts only, read back with the
// `status` op, so Claude can see whether WhatsApp delivers anything live and why a school message is dropped.
const diag = { startedAt: Date.now(), upserts: 0, upsertMsgs: 0, byType: {}, schoolMsgs: 0, schoolLive: 0, schoolNoBody: 0, stubErrors: {}, lastUpsertAt: 0, lastNotifyAt: 0, deafAlerts: 0, lastSchoolAt: 0, lastSchoolLiveAt: 0, historyBatches: 0, historyMsgs: 0, lastHistoryAt: 0, opens: 0, closes: {}, lastOpenAt: 0, lastCloseAt: 0, groupMsgs: 0, groupNoBody: 0, lastGroupAt: 0, lastGroupLiveAt: 0, dmMsgs: 0, lastDmAt: 0, groupSilenceAlerts: 0 };
function diagSchool(m, live) {
  const chat = m?.key?.remoteJid;
  // 24 Dec: counts (no content) of every group and DM message, to tell 'school groups are quiet' from
  // 'WhatsApp stopped delivering group messages to this device' (sender keys) when school shows 0 for hours.
  if (chat && chat.endsWith('@g.us')) { diag.groupMsgs++; diag.lastGroupAt = Date.now(); if (live) diag.lastGroupLiveAt = Date.now(); if (!m.message) diag.groupNoBody++; }
  else if (chat && chat !== 'status@broadcast') { diag.dmMsgs++; diag.lastDmAt = Date.now(); }
  if (!chat || !keep.has(chat)) return;
  diag.schoolMsgs++; diag.lastSchoolAt = Date.now();
  if (live) { diag.schoolLive++; diag.lastSchoolLiveAt = Date.now(); }
  const id = m.key?.id;
  if (m.message) { if (id) bodyIds.add(id); return; }
  diag.schoolNoBody++;
  const why = String((m.messageStubParameters || [])[0] || ('stub ' + (m.messageStubType ?? 'none'))).slice(0, 60);
  diag.stubErrors[why] = (diag.stubErrors[why] || 0) + 1;
  // 23 Dec (his "the English teacher sent something and you didn't see it"): a school message that arrives without
  // its text (WhatsApp could not open it on this device) is no longer silent. If its text has not come by 5 minutes
  // later (WhatsApp retries by itself), say so on #293 with the group, the sender and the time, so Claude tells him.
  const ts = Number(m.messageTimestamp) || Math.floor(Date.now() / 1000);
  const rec = { chat: groups[chat]?.name || chat, from: m.pushName || people[m.key?.participant] || '', at: new Date(ts * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }), why, stub: m.messageStubType ?? null };
  diag.noBody = [...(diag.noBody || []), rec].slice(-10);
  if (!live || !id || !SERVER || MODE !== 'run') return;
  if (m.messageStubType != null && m.messageStubType !== 2) return; // only "could not decrypt" (CIPHERTEXT), not group events like a new member
  setTimeout(() => {
    if (bodyIds.has(id)) return;
    postDone(`<!-- school-wa v1 alert -->\nA school message reached the server WITHOUT its text: **${rec.chat}** · ${rec.from || 'unknown sender'} · ${rec.at} (${why}). WhatsApp did not resend it within 5 minutes. Ask him to open it on his phone, or check it with a msgs op later.`).catch(() => {});
  }, 5 * 60_000).unref?.();
}
const bodyIds = new Set();
function take(m, live = false) {
  const chat = m.key?.remoteJid;
  if (!chat || chat.endsWith('@broadcast') || chat.endsWith('@newsletter') || !m.message) return;
  // 20 Dec (his ask: never tap an approval button): Muse's own WhatsApp chat with him can carry calendar
  // requests ([[muse-cal v1]] + JSON, see muse-cal.mjs). That chat is private: nothing from it is saved or
  // forwarded to PR #293, live messages only (history sync must never replay a request; ids also dedupe).
  if (SERVER && MODE === 'run' && museJid() && (chat === museJid() || m.key.remoteJidAlt === museJid())) {
    if (live) {
      const text = extractTextDeep(m.message);
      if (MUSE_ON) maybeMuseCal({ chat, fromMe: !!m.key.fromMe, text }, (req) => handleOps(req, 'muse-wa')).catch((e) => console.log('[muse-cal] ' + e.message));
    }
    return;
  }
  // 20 Dec discovery: while MUSE_WA_JID is unset, a live incoming [[muse-cal-discover v1]] message posts
  // only its sender chat JID + timestamp to PR #293 (rate-limited, see muse-cal.mjs) so Muse can set the
  // vault. The token message itself is never saved/forwarded; all other messages keep existing handling.
  if (SERVER && MODE === 'run' && live && !m.key.fromMe && !museJid()) {
    const text = extractTextDeep(m.message);
    if (text.includes('[[muse-cal-discover v1]]')) {
      if (MUSE_ON) maybeDiscover({ chat, fromMe: false, live: true, text, ts: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000) }, postDiscover).catch((e) => console.log('[muse-cal] ' + e.message));
      return;
    }
  }
  // 16 Dec (his "Limit it" in the school-tracker channel): save ONLY the school chats on the list (keep), his own
  // messages in them included. A new chat is saved only after he says to add it. Until the list has loaded, the
  // skip list alone applies, so nothing is lost at start.
  if (skip.has(chat)) return; // after the muse-cal/discovery hooks above: the Muse chat is non-school and may be skipped
  if (keep.size && !keep.has(chat)) return;
  if (!isJidGroup(chat) && !m.key.fromMe && m.pushName && !groups[chat]?.name) { groups[chat] = { ...groups[chat], name: m.pushName, kind: 'dm' }; groupsDirty = true; }
  // History-sync messages carry the group sender in m.participant, not m.key.participant (that left senders as '?').
  const author = m.key.fromMe ? '' : (m.key.participant || m.participant || m.key.participantAlt || (isJidGroup(chat) ? '' : chat));
  const authorAlt = m.key.participantAlt || m.key.participantPn || m.key.remoteJidAlt || '';
  ids.link([author, authorAlt]);
  if (author && m.pushName) { person(author, m.pushName); if (authorAlt) person(authorAlt, m.pushName); }
  let msg = unwrap(m.message);
  // 16 Dec 17:30 (his "the Rabbi's long message about tomorrow's test never reached me"): a teacher EDITS a message (adds the
  // list, fixes the time) and WhatsApp sends that as a protocolMessage (type MESSAGE_EDIT) with no text of its own, which
  // was dropped, so only the first words were ever saved. An edit is now saved as a NEW message (id <orig>e<time>, edited:true)
  // with the new text, so it is judged and alerted like any new message.
  let editOf = '';
  if (msg.editedMessage) { const pm = msg.editedMessage.message?.protocolMessage; if (pm?.editedMessage) { editOf = pm.key?.id || ''; msg = pm.editedMessage; } }
  else if (msg.protocolMessage?.editedMessage) { editOf = msg.protocolMessage.key?.id || ''; msg = msg.protocolMessage.editedMessage; }
  if (editOf) msg = unwrap(msg);
  if (msg.pollUpdateMessage) { try { takeVote(m, msg.pollUpdateMessage); } catch (e) { console.log('[polls] ' + e.message); } return; }
  // 28 Dec: a kind the reader doesn't know used to be dropped here without a word (a poll about the physics quiz was lost).
  const c = classify(msg);
  if (!c) return;
  if (c.type === 'other') { if (live) console.log('[kind] unknown message kind: ' + c.kind); else if (c.unreadable) return; }
  const { body, text } = c;
  const ctx = body.contextInfo;
  const quoted = quotedText(ctx?.quotedMessage);
  const rec = {
    id: editOf ? editOf + 'e' + createHash('md5').update(text).digest('hex').slice(0, 8) : m.key.id, ...(editOf ? { edited: true } : {}), chat, chatName: groups[chat]?.name || '', from: m.pushName || people[author] || people[authorAlt] || '', author, authorAlt: authorAlt || undefined, fromMe: !!m.key.fromMe,
    ts: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000), type: c.type, text,
    fileName: body.fileName || '', quoted, poll: c.options,
  };
  const key = `msg:${chat}:${rec.id}`;
  if (rec.poll) {
    const secret = m.message?.messageContextInfo?.messageSecret || msg.messageContextInfo?.messageSecret || m.messageSecret;
    const p = addPoll(polls, m.key.id, { chat, chatName: rec.chatName, from: rec.fromMe ? 'David' : rec.from, ts: rec.ts, title: text, options: rec.poll, secret: secret?.length ? Buffer.from(secret).toString('base64') : '', creators: rec.fromMe ? mine() : [author, authorAlt], live });
    diag.pollHistoryVotes = (diag.pollHistoryVotes || 0) + addHistoryVotes(p, m.pollUpdates, whoIs);
    savePolls();
  }
  // 21 Dec (his "always catch old and new messages; if something is lost, find it"): every school message is saved again,
  // live or from history, so the msgs op can read back any day and a missed one can be found and judged later.
  if (SERVER && keep.has(chat)) saveRec(key, rec);
  if (!live) return; // history messages are saved (above) but only forwarded when wasMissed() says so
  const fwdKey = chat + ':' + rec.id;
  if (forwardedIds.has(fwdKey)) return;
  forwardedIds.add(fwdKey);
  if (forwardedIds.size > 5000) forwardedIds.clear();
  if (keep.has(chat)) {
    const prevTs = lastKey[chat]?.ts || 0;
    noteLast(chat, m, rec.ts);
    noteSeen(chat, m.key.id);
    // A live message long after the previous one in this chat may hide missed messages before it:
    // ask his phone for the 50 messages before this real one; wasMissed() forwards only the unseen.
    // 27 Dec: also for the first live message of a newly added chat, so what was sent there before it is fetched too
    if (!prevTs || rec.ts - prevTs > GAP_FILL_MIN_GAP_S) gapFill(chat, m.key, rec.ts);
  }
  // 17 Dec (his "Make all six"): the alert goes out at once; a photo, video, voice note or file follows with its details
  // (picture saved for Claude, transcript, file text) as a second note once they are ready.
  wake(rec);
  selfNotify(rec, [author, authorAlt], body);
  if (c.unreadable && keep.has(chat)) readAgain(chat, m);
  if (MEDIA_TYPES.has(rec.type) && !rec.fromMe && keep.has(chat)) {
    // 17 Dec (his "find a way to reach the file, so it doesn't happen next time"): the message itself, with the key that
    // opens its file, is saved the moment it arrives, so the file can still be downloaded later if the first try fails.
    if (SAVE_TYPES.includes(rec.type)) keepMsg(chat, rec.id, m, { name: rec.fileName || '', mime: body.mimetype || '', from: rec.from || '', ts: rec.ts });
    // a file over 40 MB is not downloaded (the 1 GB server); Claude still gets the alert with its name
    if (Number(body.fileLength || 0) > 40_000_000) { wake({ ...rec, followUp: true, showFailed: 'too big to download' }); return; }
    const job = media(m, { ...rec }, key, body).then((full) => { wake({ ...full, followUp: true });}, (e) => { console.log('media failed: ' + e.message); wake({ ...rec, followUp: true, showFailed: 'could not download' }); if (SAVE_TYPES.includes(rec.type)) retryKeep(chat, rec.id, m, rec, body); }).finally(() => inMedia.delete(job));
    inMedia.add(job);
  }
}
// 23 Dec (his "כן, תפעיל" in the school-tracker channel): every live message from a teacher or school staff member in the
// school chats is also sent, within seconds, to his own "message yourself" chat (never any other chat), with the sender,
// group, time and text. Who counts as a teacher is the list in self-notify.json (set by Claude with the selfnotify op).
// His self chat is never a school chat, so these notes are never read back (no loop).
const SELF_FILE = (process.env.DB_FILE || '/home/wa/app.sqlite').replace(/[^/]+$/, '') + 'self-notify.json';
const digits = (j) => String(j || '').split('@')[0].split(':')[0].replace(/\D/g, '');
function selfCfg() { try { return JSON.parse(readFileSync(SELF_FILE, 'utf8')); } catch { return { on: false, authors: [] }; } }
function setSelfCfg(o) {
  const c = selfCfg();
  if (o.on != null) c.on = !!o.on;
  if (Array.isArray(o.authors)) c.authors = [...new Set(o.authors.map(digits).filter(Boolean))];
  if (o.fire) c.fire = { on: !!o.fire.on, id: /^trig_[A-Za-z0-9]+$/.test(o.fire.id || '') ? o.fire.id : (c.fire?.id || '') };
  writeFileSync(SELF_FILE, JSON.stringify(c));
  return { on: c.on, authors: c.authors.length, fire: c.fire || null, token: !!(vaultSecrets().ROUTINE_FIRE_TOKEN || '').trim() };
}
// 29 Dec (his "כן, תוסיף"): one more teacher, from a contact card saved in a school chat. Their messages in the groups and
// their private chat with him count as a teacher's from now on. Answers with counts only, never the number.
async function teacherAdd({ chat, id, name }) {
  if (!keep.has(chat)) throw new Error('not one of the school chats');
  const row = (await list(`msg:${chat}:${id}`)).map((r) => { try { return open(r.v); } catch { return null; } }).find((m) => m && cardNumbers(m.text).length);
  const numbers = cardNumbers(row?.text);
  if (numbers.length !== 1) throw new Error(`the card has ${numbers.length} phone numbers, need exactly one`);
  const pn = numbers[0] + '@s.whatsapp.net';
  let lid = '';
  try { lid = (await Promise.race([curSock.signalRepository.lidMapping.getLIDForPN(pn), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 15_000))])) || ''; } catch (e) { console.log('[teachers] lid: ' + e.message); }
  const next = withTeacher({ authors: selfCfg().authors || [], keep: [...keep], skip: [...skip] }, { number: numbers[0], lid });
  ids.link(next.jids);
  for (const j of next.jids) { groups[j] = { ...groups[j], name: name || groups[j]?.name || '', kind: 'dm' }; if (name) person(j, name); }
  groupsDirty = true;
  await put([{ k: 'school', v: seal({ keep: next.keep, skip: next.skip }) }]);
  setSchool({ keep: next.keep, skip: next.skip });
  const authors = setSelfCfg({ authors: next.authors }).authors;
  // what they already wrote: ask his phone for the last messages of the private chat (nothing is sent to the teacher)
  for (const j of next.jids) try { await curSock.fetchMessageHistory(50, { remoteJid: j, id: '3EB0' + randomBytes(9).toString('hex').toUpperCase(), fromMe: true }, Date.now()); } catch (e) { console.log('[teachers] history: ' + e.message); }
  return { added: name || true, ids: next.jids.length, hasLid: !!lid, teachers: authors, watched: next.keep.length };
}
const selfSent = [];
const ilClock = (ts) => new Date(ts * 1000).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
const KIND_HE = { image: '📷 תמונה', video: '🎬 סרטון', audio: '🎤 הודעה קולית', document: '📄 קובץ', sticker: 'מדבקה', contact: '👤 איש קשר', location: '📍 מיקום', poll: '📊 סקר' };
function selfText(rec) {
  const head = `📚 הודעה ממורה (אוטומטי)\n*${rec.from || 'מורה'}* · ${rec.chatName || 'צ׳אט'} · ${ilClock(rec.ts)}${rec.edited ? ' · נערכה' : ''}`;
  const what = [KIND_HE[rec.type] && rec.type !== 'text' ? KIND_HE[rec.type] + (rec.fileName ? ': ' + rec.fileName : '') : '', rec.text || ''].filter(Boolean).join('\n');
  return head + '\n\n' + (what || '(בלי טקסט)').slice(0, 3000);
}
async function sendSelf(text) {
  const me = myNumber();
  if (!me || !curSock) throw new Error('not linked');
  const now = Date.now();
  while (selfSent.length && now - selfSent[0] > 3600_000) selfSent.shift();
  if (selfSent.length >= 40) throw new Error('over 40 notes this hour');
  selfSent.push(now);
  await curSock.sendMessage(me + '@s.whatsapp.net', { text });
}
// 23 Dec 18:36 (his "the second a message is sent in one of the groups, update me here, right away"): each live
// teacher/staff message also fires the channel's instant-alert routine over HTTP (Claude Code routine fire endpoint),
// which posts to him in the app within seconds. Messages within 20 s go out as one fire (the routine allows 30 an hour).
// The routine's id is in self-notify.json (fire.id); its token only in the locked vault (ROUTINE_FIRE_TOKEN).
let fireQueue = [], fireTimer = null;
const fireLog = [];
async function fireNow(items) {
  const c = selfCfg(), token = (vaultSecrets().ROUTINE_FIRE_TOKEN || '').trim();
  if (!c.fire?.id || !token) throw new Error('no routine id or token');
  const now = Date.now();
  while (fireLog.length && now - fireLog[0] > 3600_000) fireLog.shift();
  if (fireLog.length >= 28) throw new Error('hourly fire limit reached, left for the hourly check');
  fireLog.push(now);
  const text = items.map(selfText).join('\n\n———\n\n').slice(0, 60000);
  const r = await fetch('https://api.anthropic.com/v1/claude_code/routines/' + encodeURIComponent(c.fire.id) + '/fire', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error('fire refused ' + r.status + ' ' + (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160));
  return (await r.json().catch(() => ({}))).claude_code_session_id || 'ok';
}
function queueFire(rec) {
  fireQueue.push(rec);
  if (fireTimer) return;
  fireTimer = setTimeout(() => {
    const items = fireQueue; fireQueue = []; fireTimer = null;
    fireNow(items).then((id) => console.log('[fire] ' + items.length + ' message(s) -> ' + id)).catch((e) => {
      console.log('[fire] ' + e.message);
      postDone('<!-- school-wa v1 alert -->\nThe instant alert for ' + items.length + ' teacher message(s) failed (' + e.message.slice(0, 200) + '). The hourly check will still catch them.').catch(() => {});
    });
  }, 20_000);
  fireTimer.unref?.();
}
function selfNotify(rec, ids, body) {
  if (!SERVER || MODE !== 'run' || rec.fromMe || !keep.has(rec.chat)) return;
  const c = selfCfg();
  if (!ids.map(digits).some((d) => d && c.authors.includes(digits(d)))) return;
  rec._teacher = true;
  if (c.fire?.on) queueFire(rec);
  if (!c.on) return;
  if (digits(rec.chat) === myNumber()) return; // never his own chat
  sendSelf(selfText(rec)).catch((e) => console.log('[self-notify] ' + e.message));
}
let flushing = null;
// 16 Dec (his "Yes" in the school-tracker channel): on the server, each new school message from someone else also goes to
// Claude there (wake.mjs), with the voice-note transcript / file text once they are ready.
// 17 Dec (his "you need to see what I send too"): his own messages in the school chats go too, marked as his (context only).
function wake(rec) { if (SERVER && MODE === 'run' && keep.has(rec.chat)) wakeAdd(rec); }
async function safeFlush() {
  while (flushing) await flushing.catch(() => {});
  flushing = flush();
  try { await flushing; } finally { flushing = null; }
}
// ---------- photos, files and voice notes (new messages only) ----------
async function docText(buf, name) {
  if (buf.length > 40_000_000) return '';
  const f = `/tmp/wa-doc-${randomBytes(6).toString('hex')}`;
  writeFileSync(f, buf);
  try {
    return await new Promise((ok) => {
      const p = spawn('python3', ['doctext.py', f, name || ''], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = ''; p.stdout.on('data', (d) => { out += d; });
      const t = setTimeout(() => { p.kill(); ok(''); }, 60_000);
      p.on('close', () => { clearTimeout(t); ok(out.trim().slice(0, 4000)); });
      p.on('error', () => { clearTimeout(t); ok(''); });
    });
  } finally { rmSync(f, { force: true }); }
}
// The server's daily self-update only pulls the code: install new Python packages (e.g. pypdf) by itself, once.
if (SERVER) {
  try {
    const want = readFileSync(new URL('./requirements.txt', import.meta.url), 'utf8');
    let have = ''; try { have = readFileSync('/opt/wa-reader/.venv/.req', 'utf8'); } catch {}
    if (want !== have) spawn('bash', ['-c', 'pip install -q -r requirements.txt && cp requirements.txt .venv/.req'], { stdio: 'ignore', detached: false }).on('error', () => {});
  } catch {}
}
let whisper = null; const waiting = new Map(); const inMedia = new Set();
let whisperErr = ''; // last words the transcriber printed on failure (no message content), shown in the transcribe op's error
function transcriber() {
  if (whisper) return whisper;
  // The free server has 1 GB: 'medium' doesn't fit there (it swapped or died, and the voice note stayed unread).
  const p = spawn('python3', ['transcribe.py'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WHISPER_MODEL: process.env.WHISPER_MODEL || (SERVER ? 'small' : 'medium') } });
  let tail = '';
  p.stderr.on('data', (d) => { tail = (tail + d).slice(-600); });
  // 21 Dec: if the model never loads (crash, missing package, out of memory), `ready` used to wait forever and a
  // transcribe request blocked the calendar queue. Now it fails after 4 min or when the process exits.
  let fail;
  const ready = new Promise((ok, no) => {
    fail = no;
    createInterface({ input: p.stdout }).on('line', (l) => {
      try { const j = JSON.parse(l); if (j.ready) return ok(); waiting.get(j.path)?.(j); waiting.delete(j.path); } catch {}
    });
    setTimeout(() => no(new Error('the transcriber did not start within 4 min')), 240_000).unref?.();
  });
  ready.catch(() => {});
  p.on('error', (e) => fail(e));
  p.on('exit', (code) => { whisperErr = (tail.trim().split('\n').pop() || '').slice(0, 300); console.log('[voice] transcriber exited ' + code + ': ' + whisperErr); fail(new Error('the transcriber stopped (' + code + '): ' + whisperErr)); whisper = null; for (const [, f] of waiting) f({ error: 'exit' }); waiting.clear(); });
  whisper = { p, ready };
  return whisper;
}
async function transcribe(buf) {
  const path = `/tmp/voice-${Date.now()}-${Math.random().toString(36).slice(2)}.ogg`;
  writeFileSync(path, buf);
  const w = transcriber();
  try { await w.ready; } catch (e) { try { w.p.kill(); } catch {} whisper = null; rmSync(path, { force: true }); throw e; }
  return new Promise((ok) => { const t = setTimeout(() => ok(''), 180_000); waiting.set(path, (j) => { clearTimeout(t); if (j.error) whisperErr = String(j.error).slice(0, 300); rmSync(path, { force: true }); ok(j.text || ''); }); w.p.stdin.write(path + '\n'); });
}
function saveRec(key, rec) { put([{ k: key, v: JSON.stringify(rec) }]).catch((e) => console.log('[save] ' + e.message)); }
async function media(m, rec, key, body) {
  // reuploadRequest: when the file's link on WhatsApp's servers expired (old messages), his phone uploads it again.
  // Baileys 7.0.0 checks error.status, but its own 'Failed to fetch stream' error carries output.statusCode, so its
  // reupload never fired (12 Dec: the 29.9 test board failed). Ask the phone ourselves, then download again.
  const buf = await download(m);
  // 17 Dec (his "attach the file to the event"): a school file, photo or video is kept on the server's disk for a while,
  // so Claude can attach it to the test's calendar event (cal.mjs attachMsg). Nothing else reads these copies.
  if (SERVER && MODE === 'run' && !rec.fromMe && keep.has(rec.chat) && SAVE_TYPES.includes(rec.type)) keepFile(rec.chat, rec.id, buf, { name: rec.fileName || '', mime: body.mimetype || '', from: rec.from || '', ts: rec.ts });
  // 17 Dec: the file is no longer copied to the server database; Claude gets the transcript / file text / pictures.
  if (rec.type === 'audio') {
    rec.transcript = await transcribe(buf).catch(() => '');
    if (!rec.transcript) rec.transcribeFailed = true;
  } else if (rec.type === 'document' && !/^image\//.test(body.mimetype || '')) {
    // His rule 12 Dec 18:14: the text of a PDF / Word / PowerPoint goes with the message.
    rec.docText = await docText(buf, rec.fileName).catch(() => '') || undefined;
  }
  // 16 Dec (his "Yes" in the school-tracker channel): Claude must SEE new school photos and videos, not only know one
  // was sent. The photo (or 4 frames of a video) goes to the private photo-store issue first (show.mjs), so the
  // message's wake comment, sent after this, already lists where it is. A video's sound is transcribed like a voice note.
  const fresh = SERVER && MODE === 'run' && !rec.fromMe && keep.has(rec.chat);
  if (fresh && (rec.type === 'image' || rec.type === 'sticker' || rec.type === 'video' || (rec.type === 'document' && /^image\//.test(body.mimetype || '')))) await showMedia(rec, 'media:' + key.slice(4), buf, body.mimetype || '');
  if (fresh && rec.type === 'video' && buf.length <= 25_000_000) rec.transcript = (await transcribe(buf).catch(() => '')) || undefined;
  if (SERVER && keep.has(rec.chat)) saveRec(key, { ...rec, followUp: undefined, shown: undefined }); // transcript / file text saved with the message
  return rec;
}

async function download(m) {
  const get = () => downloadMediaMessage(m, 'buffer', {});
  return get().catch(async (e) => {
    const code = e?.output?.statusCode ?? e?.status;
    if (![403, 404, 410].includes(code) || !curSock) throw e;
    await curSock.updateMediaMessage(m); // his phone uploads the file again and the message gets the new link
    return get();
  });
}

// ---------- school files for the calendar (17 Dec, his "attach the file to the event") ----------
// New school files are kept in WA_DIR/files for a year (at most 15 GB of the server's 47 GB, oldest first out), so a file
// sent in December is still there for a test in June. Older files come from the old database (media:<chat>:<id>, saved
// before 17 Dec), and a file neither has is downloaded again from the saved message, or asked from his phone again.
const FILES = DIR + '/files', FILE_DAYS = 365, FILE_CAP = 15_000_000_000, SAVE_TYPES = ['document', 'image', 'video', 'audio']; // 21 Dec: voice notes too, so a lost transcript can be made again (transcribe op)
const fileId = (chat, id) => createHash('sha256').update(chat + ':' + id).digest('hex').slice(0, 32);
function pruneFiles() {
  let all = [];
  try { all = readdirSync(FILES).filter((f) => f.endsWith('.json')).map((f) => { try { return { f: f.slice(0, -5), ...JSON.parse(readFileSync(FILES + '/' + f, 'utf8')) }; } catch { return { f: f.slice(0, -5), savedAt: 0, size: 0 }; } }); } catch { return; }
  all.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  let total = 0;
  for (const x of all) {
    total += x.size || 0;
    if ((x.savedAt || 0) < Date.now() - FILE_DAYS * 86400_000 || total > FILE_CAP) { for (const e of ['.json', '.bin', '.msg']) rmSync(FILES + '/' + x.f + e, { force: true }); }
  }
}
// The message itself (its file key and link), as JSON with byte fields in base64, so the file can be downloaded later.
const toJson = (_k, v) => (v instanceof Uint8Array ? { $b: Buffer.from(v).toString('base64') } : v && v.type === 'Buffer' && Array.isArray(v.data) ? { $b: Buffer.from(v.data).toString('base64') } : v);
const fromJson = (_k, v) => (v && typeof v.$b === 'string' ? Buffer.from(v.$b, 'base64') : v);
function keepMsg(chat, id, m, meta) {
  if (!(SERVER && MODE === 'run')) return;
  try {
    mkdirSync(FILES, { recursive: true, mode: 0o700 });
    writeFileSync(FILES + '/' + fileId(chat, id) + '.msg', JSON.stringify({ meta, m: { key: m.key, message: m.message, messageTimestamp: Number(m.messageTimestamp) || 0, pushName: m.pushName || '' } }, toJson), { mode: 0o600 });
  } catch (e) { console.log('[files] keep message: ' + e.message); }
}
function savedMsg(chat, id) {
  try { return JSON.parse(readFileSync(FILES + '/' + fileId(chat, id) + '.msg', 'utf8'), fromJson); } catch { return null; }
}
// A download that failed on arrival is tried again: after 30 s, 2 min, 10 min, 30 min, 2 h and 6 h.
const RETRY_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000];
function retryKeep(chat, id, m, rec, body, n = 0) {
  if (n >= RETRY_MS.length || savedFile(chat, id)) return;
  setTimeout(async () => {
    if (savedFile(chat, id)) return;
    try { const buf = await download(m); keepFile(chat, id, buf, { name: rec.fileName || '', mime: body.mimetype || '', from: rec.from || '', ts: rec.ts }); console.log('[files] saved on try ' + (n + 2)); }
    catch (e) { console.log('[files] try ' + (n + 2) + ' failed: ' + e.message); retryKeep(chat, id, m, rec, body, n + 1); }
  }, RETRY_MS[n]).unref?.();
}
function keepFile(chat, id, buf, meta) {
  try {
    mkdirSync(FILES, { recursive: true, mode: 0o700 });
    const f = FILES + '/' + fileId(chat, id);
    writeFileSync(f + '.bin', buf, { mode: 0o600 });
    writeFileSync(f + '.json', JSON.stringify({ ...meta, chat, id, size: buf.length, savedAt: Date.now() }), { mode: 0o600 });
    pruneFiles();
  } catch (e) { console.log('[files] keep: ' + e.message); }
}
function savedFile(chat, id) {
  const f = FILES + '/' + fileId(chat, id);
  try { const meta = JSON.parse(readFileSync(f + '.json', 'utf8')); return { ...meta, buf: readFileSync(f + '.bin'), from: 'disk' }; } catch { return null; }
}
function dbFile(chat, id) {
  if (!SERVER) return null;
  const s = store(), one = s.db.prepare('SELECT v FROM wa WHERE k = ?');
  const row = one.get(`media:${chat}:${id}`);
  if (!row) return null;
  const v = open(row.v);
  let b64 = v.b64 || '';
  if (!b64 && v.parts) { for (let i = 0; i < v.parts; i++) { const p = one.get(`media:${chat}:${id}.p${i}`); if (!p) return null; b64 += open(p.v).b64; } }
  if (!b64) return null;
  let rec = {};
  try { const r = one.get(`msg:${chat}:${id}`); if (r) rec = open(r.v); } catch {}
  return { name: v.name || rec.fileName || '', mime: v.mime || '', from: rec.from || '', ts: rec.ts, buf: Buffer.from(b64, 'base64'), source: 'database' };
}
// The newest message of each school chat, so his phone can be asked for the messages before it.
const LAST_FILE = DIR + '/last-keys.json';
let lastKey = {};
try { lastKey = JSON.parse(readFileSync(LAST_FILE, 'utf8')); } catch {}
function noteLast(chat, m, ts) {
  if ((lastKey[chat]?.ts || 0) > ts) return;
  lastKey[chat] = { id: m.key.id, fromMe: !!m.key.fromMe, participant: m.key.participant || undefined, ts };
  if (SERVER) try { writeFileSync(LAST_FILE, JSON.stringify(lastKey), { mode: 0o600 }); } catch {}
}
// 21 Dec fix2: ids of school messages already forwarded, kept on disk (last 1000 per chat), so a
// history batch can prove a message was missed (arrived after recording began, never forwarded)
// instead of guessing from timestamps alone. `since` = when recording began; older messages keep
// the old watermark rule, so this never replays history from before it was deployed.
const SEEN_FILE = DIR + '/seen-ids.json';
let seen = { since: Math.floor(Date.now() / 1000), chats: {} };
try { const v = JSON.parse(readFileSync(SEEN_FILE, 'utf8')); if (v && v.since && v.chats) seen = v; } catch {}
const seenSets = new Map(Object.entries(seen.chats).map(([c, ids]) => [c, new Set(ids)]));
let seenDirty = false;
function noteSeen(chat, id) {
  if (!chat || !id) return;
  let set = seenSets.get(chat);
  if (!set) { set = new Set(); seenSets.set(chat, set); }
  if (set.has(id)) return;
  set.add(id);
  if (set.size > 1000) for (const old of [...set].slice(0, set.size - 1000)) set.delete(old);
  seenDirty = true;
}
function saveSeen() {
  if (!seenDirty || !SERVER) return;
  seenDirty = false;
  try { writeFileSync(SEEN_FILE, JSON.stringify({ since: seen.since, chats: Object.fromEntries([...seenSets].map(([c, set]) => [c, [...set]])) }), { mode: 0o600 }); } catch {}
}
if (SERVER) setInterval(saveSeen, 30_000).unref?.();
// Was this history/backlog message missed? (see historyDecision in watchdog.mjs)
function wasMissed(m) {
  const chat = m.key?.remoteJid;
  if (!chat || !keep.has(chat)) return false;
  return historyDecision({ id: m.key.id, ts: m.messageTimestamp, lastTs: lastKey[chat]?.ts || 0, lastId: lastKey[chat]?.id || '', seenIds: seenSets.get(chat) || null, seenSince: seen.since, now: Date.now() });
}
const asked = new Map(), askedLate = new Map(); // id -> waiter; ids asked in the last 10 min (a late answer is not a new message)
function catchAsked(m) {
  const id = m?.key?.id;
  if (!id) return false;
  const w = asked.get(id);
  if (w && m.key.remoteJid === w.chat && m.message) { w.done(m); return true; }
  return (askedLate.get(id) || 0) > Date.now() - 600_000;
}
function askPhone(chat, id, hint = {}) {
  return new Promise((ok) => {
    const t = setTimeout(() => { asked.delete(id); ok(null); }, 30_000);
    asked.set(id, { chat, done: (m) => { clearTimeout(t); asked.delete(id); ok(m); } });
    askedLate.set(id, Date.now());
    for (const [k, at] of askedLate) if (at < Date.now() - 600_000) askedLate.delete(k);
    (async () => {
      try { await curSock.requestPlaceholderResend({ remoteJid: chat, id, fromMe: !!hint.fromMe, ...(hint.participant ? { participant: hint.participant } : {}) }); } catch (e) { console.log('[files] resend ask: ' + e.message); }
      // The phone sends the messages before the one named here. With no newer message in the chat (the file is the
      // newest), a made-up id with the time "now" works too: 17 Dec it brought back Oni's 13:08 presentation.
      let a = hint.anchor || lastKey[chat];
      if (!a || a.id === id) a = { id: '3EB0' + randomBytes(9).toString('hex').toUpperCase(), fromMe: true, ts: Math.floor(Date.now() / 1000) };
      {
        try { await curSock.fetchMessageHistory(50, { remoteJid: chat, id: a.id, fromMe: !!a.fromMe, ...(a.participant ? { participant: a.participant } : {}) }, Number(a.ts) * 1000); } catch (e) { console.log('[files] history ask: ' + e.message); }
      }
    })();
  });
}
// 29 Dec: a live message that could not be read (a poll by the physics teacher arrived like that, twice in two days). His phone
// has the readable copy, so it is asked for by itself, up to three times, and the message is then posted again, in full.
const READ_AGAIN_MS = [5_000, 60_000, 600_000];
function readAgain(chat, m, n = 0) {
  if (!SERVER || MODE !== 'run' || n >= READ_AGAIN_MS.length) return;
  setTimeout(async () => {
    try {
      const got = await askPhone(chat, m.key.id, { fromMe: m.key.fromMe, participant: m.key.participant });
      const c = got && classify(unwrap(got.message));
      if (!c || c.unreadable) { readAgain(chat, m, n + 1); return; }
      got.key = m.key; got.pushName ||= m.pushName; got.messageTimestamp ||= m.messageTimestamp;
      forwardedIds.delete(chat + ':' + m.key.id);
      console.log('[kind] read again: ' + c.kind);
      take(got, true);
    } catch (e) { console.log('[kind] read again failed: ' + e.message); readAgain(chat, m, n + 1); }
  }, READ_AGAIN_MS[n]).unref?.();
}
function mediaBody(m) {
  const msg = unwrap(m.message);
  const k = ['documentMessage', 'imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage'].find((x) => msg[x]);
  return k ? msg[k] : null;
}
// Used by cal.mjs: the bytes of a school file (from disk, the old database, or his phone again).
export async function fileFor(chat, id, hint = {}) {
  if (!keep.has(chat)) throw new Error('not one of the school chats');
  const have = savedFile(chat, id) || dbFile(chat, id);
  if (have) return have;
  if (!curSock) throw new Error('WhatsApp is not connected right now');
  const sm = savedMsg(chat, id);
  if (sm?.m?.message) {
    try { const buf = await download(sm.m); keepFile(chat, id, buf, sm.meta || {}); return { ...(sm.meta || {}), buf, source: 'saved message' }; }
    catch (e) { console.log('[files] saved message download: ' + e.message); }
  }
  const m = await askPhone(chat, id, hint);
  if (!m) throw new Error('his phone did not send this message again (it can work once a newer message arrives in that chat)');
  const body = mediaBody(m);
  if (!body) {
    // 29 Dec: a message that came unreadable the first time can be asked for again this way. If the phone's copy has words,
    // it is saved (the msgs op then reads it); the error says which kind came back (names only, never the text).
    take(m, false);
    const c = classify(unwrap(m.message));
    throw new Error(`that message has no file; the phone's copy is ${c ? c.type + ' (' + c.kind + ')' + (c.unreadable ? ', unreadable' : ', saved') : 'nothing to read'}; parts: ${Object.keys(m.message || {}).filter((k) => m.message[k] != null).join(', ') || 'none'}${m.messageStubType ? ', stub ' + m.messageStubType : ''}${m.message?.protocolMessage ? ', protocol ' + m.message.protocolMessage.type : ''}`);
  }
  const buf = await download(m);
  const meta = { name: body.fileName || '', mime: body.mimetype || '', from: m.pushName || '', ts: Number(m.messageTimestamp) || 0 };
  keepFile(chat, id, buf, meta);
  return { ...meta, buf, source: 'phone' };
}
function schoolChats() { return { keep: [...keep], names: Object.fromEntries([...keep].map((j) => [j, groups[j]?.name || ''])) }; }

let saved = 0;
async function flush() {
  const all = [...pending];
  const big = all.filter(([k]) => k.startsWith('media:'));
  const items = (big.length ? big.slice(0, 1) : all.slice(0, 100)).map(([k, v]) => ({ k, v: seal(v) }));
  if (peopleDirty) { items.push({ k: 'people', v: seal(people) }); peopleDirty = false; }
  if (groupsDirty) { items.push({ k: 'groups', v: seal(withLists()) }, { k: 'labels', v: seal(labels) }); groupsDirty = false; }
  if (!items.length) return;
  await put(items);
  for (const it of items) pending.delete(it.k);
  saved += items.length;
  if (pending.size) { await new Promise((ok) => setTimeout(ok, 1500)); await flush(); } // gentle on the free database
}
// ---------- pairing code -> commit status (only Claude reads it; the code is useless to anyone else) ----------
async function postCode(code) {
  if (SERVER) { await put([{ k: 'pairing', v: seal({ code, at: new Date().toISOString() }) }]).catch(() => {}); await postDone('<!-- school-wa v1 pairing -->\nPairing code (valid about 3 minutes): **' + code + '**\nOn his phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead, then type the code.').catch((e) => console.log('[relink] post: ' + e.message)); console.log('Pairing code posted for Claude'); return; }
  const repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA, gh = process.env.GITHUB_TOKEN;
  const r = await fetch(`https://api.github.com/repos/${repo}/statuses/${sha}`, {
    method: 'POST', headers: { authorization: `Bearer ${gh}`, accept: 'application/vnd.github+json' },
    body: JSON.stringify({ state: 'pending', context: 'pairing-code', description: code }),
  });
  console.log('Pairing code posted: ' + r.status);
}

// 21 Dec (his "make sure every message is caught at once, always"): this linked device ("Google Chrome (macOS)" on his
// phone) went stale on 20 Dec 17:38: still connected, but WhatsApp stopped sending it messages. Re-linking is the fix.
// RELINK_FILE (outside the session folder, which is wiped) holds his number, taken from this device's own sign-in, and when
// re-linking began. When WhatsApp logs this device out (he taps it > Log out), or the `relink` op asks, the server starts
// fresh and posts an 8-letter pairing code to PR #293 (private repo) for 20 minutes; he types it on his phone:
// Linked devices > Link a device > Link with phone number instead.
const RELINK_FILE = (process.env.DB_FILE || '/home/wa/app.sqlite').replace(/[^/]+$/, '') + 'relink.json';
const RELINK_WINDOW_MS = 20 * 60_000;
function readRelink() { try { const v = JSON.parse(readFileSync(RELINK_FILE, 'utf8')); return v && v.phone ? v : null; } catch { return null; } }
function myNumber() { return String(state?.creds?.me?.id || '').split(':')[0].split('@')[0].replace(/\D/g, ''); }
const PHONE_FILE = RELINK_FILE.replace(/relink\.json$/, 'relink-phone.json');
function knownPhone() { try { return JSON.parse(readFileSync(PHONE_FILE, 'utf8')).phone || ''; } catch { return ''; } }
function startRelink(phone) {
  if (!phone) return false;
  try { writeFileSync(PHONE_FILE, JSON.stringify({ phone }), { mode: 0o600 }); } catch {}
  try { writeFileSync(RELINK_FILE, JSON.stringify({ phone, at: Date.now() }), { mode: 0o600 }); return true; } catch (e) { console.log('[relink] ' + e.message); return false; }
}

// `relink` op: start a pairing window. It never logs this device out: he does that himself on his phone (tap
// "Google Chrome (macOS)" > Log out), which closes this socket as logged out and starts the window by itself.
// Remove only the WhatsApp sign-in files. Saved school files, the forwarded/seen lists and the calendar
// request list stay, so a new link neither loses files nor replays old messages or old requests.
const SESSION_RE = /^(creds\.json$|(pre-key|session|sender-key|sender-key-memory|app-state-sync-key|app-state-sync-version|lid-mapping|device-list|tctoken|identity-key)-)/;
function wipeSession() { try { for (const f of readdirSync(DIR)) if (SESSION_RE.test(f)) rmSync(DIR + '/' + f, { force: true }); } catch {} }
function relinkNow(o = {}) {
  let mine = ''; try { mine = myNumber(); } catch {}
  const n = String(o.phone || '').replace(/\D/g, '') || mine || readRelink()?.phone || knownPhone() || String(process.env.PHONE || '').replace(/\D/g, '');
  if (!startRelink(n)) throw new Error('his number is not known on the server');
  // A dead socket never hears that it was logged out: reconnect, so WhatsApp answers 'logged out' and the window opens.
  try { if (curSock) setTimeout(() => forceReconnect('relink asked'), 2000).unref?.(); } catch {} // not linked yet: curSock does not exist
  return { started: true, windowMinutes: RELINK_WINDOW_MS / 60_000, note: 'the code is posted once WhatsApp logs this device out, or at the next start if it is not linked' };
}

process.on('unhandledRejection', (e) => console.log('[unhandled] ' + (e?.message || e)));

// ---------- main ----------
let localOk = false;
if (SERVER && MODE === 'run') {
  mkdirSync(DIR, { recursive: true });
  try { const c = JSON.parse(readFileSync(DIR + '/creds.json', 'utf8')); localOk = !!(c && c.registered && c.noiseKey); } catch {}
}
const had = MODE === 'pair' ? false : localOk ? true : (SERVER && MODE === 'run' && readRelink()) ? false : await loadState(); // a pending re-link must not restore (or wipe) anything
if (SERVER && MODE === 'run' && !had && process.env.PHONE) { console.log('No session anywhere: run this server once with MODE=pair.'); }
const relinkReq = SERVER && MODE === 'run' && !had ? readRelink() : null;
const PAIRING = !!(relinkReq && Date.now() - relinkReq.at < RELINK_WINDOW_MS);
if (MODE === 'run' && !had && !PAIRING) {
  if (relinkReq) { console.log('[relink] pairing window ended'); await postDone('<!-- school-wa v1 relink -->\nThe 20-minute pairing window ended without a link. Nothing reaches the server until it is linked again (send a `relink` op to start a new window).').catch(() => {}); rmSync(RELINK_FILE, { force: true }); }
  // 21 Dec: while not linked, stay up and keep reading PR #293, so Claude can open a new pairing window with the
  // `relink` op (it writes the window and restarts into pairing), and `status` says the server is waiting.
  if (SERVER) {
    console.log('[relink] not linked: waiting for a relink op');
    startCal({ relink: (o) => { const r = relinkNow(o); setTimeout(() => process.exit(0), 3000); return { ...r, note: 'restarting into pairing; codes follow on PR #293' }; }, status: async () => ({ linked: false, waitingForRelink: true, now: Date.now() }) });
    await new Promise(() => {});
  }
  console.log('Not linked yet. Run with MODE=pair first.'); process.exit(0);
}
if (PAIRING) { mkdirSync(DIR, { recursive: true }); wipeSession(); }
if (MODE === 'pair') { rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true }); }
if (localOk) storedChunks = (await list('state:').catch(() => [])).length; // so the backup save replaces the old chunks

if (MODE === 'run') {
  for (const r of await list('school').catch(() => [])) if (r.k === 'school') setSchool(open(r.v));
  // Reload the school list every 10 min, so a chat he adds is saved without a restart. An empty or failed answer
  // changes nothing.
  setInterval(async () => {
    try { for (const r of await list('school')) if (r.k === 'school') { const v = open(r.v); setSchool(v); } } catch {}
  }, 10 * 60_000).unref?.();
  for (const r of await list('labels').catch(() => [])) if (r.k === 'labels') { Object.assign(labels, open(r.v)); hadLabels = true; }
  for (const r of await list('people').catch(() => [])) if (r.k === 'people') Object.assign(people, open(r.v));
  for (const r of await list('groups').catch(() => [])) if (r.k === 'groups') for (const [jid, c] of Object.entries(open(r.v))) { const { lists, ...rest } = c; groups[jid] = rest; }
}
if (!hadLabels) {
  // Lists only arrive in a full sync of WhatsApp's settings; forget the sync point so it comes again.
  for (const f of readdirSync(DIR)) if (f.startsWith('app-state-sync-version')) rmSync(DIR + '/' + f);
}
const { state, saveCreds } = await useMultiFileAuthState(DIR);
if (MODE === 'run' && !PAIRING && !state.creds.registered) { console.log('Not linked yet. Run with MODE=pair first.'); process.exit(0); } // 21 Dec: a re-link window must go on to ask for a pairing code (this line ended every pairing start before)
const started = Date.now();
// Use WhatsApp Web's current version: an old one makes linking fail ("Couldn't link device").
const { version } = await fetchLatestWaWebVersion({}).catch(() => ({ version: undefined }));
console.log('WhatsApp Web version: ' + (version ? version.join('.') : 'default'));
let stop = false, loggedOut = false, everOpen = false, codeAsked = 0;
let isOpen = false, lastBeat = Date.now();
let curSock = null;
let probeFails = 0, wdAttempt = 0, wdTripped = false, reconnectTimer = null;
const beat = () => { lastBeat = Date.now(); };
// 21 Dec fix2: the first catch-up sweep asked fetchMessageHistory with a MADE-UP anchor id and
// "now" as its time. fetchMessageHistory loads messages OLDER than a real anchor message
// (oldestMsgKey/oldestMsgTimestamp); his phone ignores an anchor that does not exist, so five
// sweeps after the 12:32 restart brought back nothing. Two real routes replace it:
//  (a) full-history-on-demand: ask his phone to re-send recent history, newest messages included
//      (the only route that can recover a missed message that is still newest in its chat);
//  (b) per-chat fetchMessageHistory anchored on the newest REAL message we forwarded, which
//      gap-fills missed messages older than it. wasMissed() decides what actually forwards.
// Counts only are logged (never chat names, ids or content): the repo logs are public, and the
// counts are what proves whether his phone answered at all.
const FULL_SYNC_FILE = DIR + '/full-sync.json';
let lastFullSyncAt = 0;
try { lastFullSyncAt = Number(JSON.parse(readFileSync(FULL_SYNC_FILE, 'utf8')).at) || 0; } catch {}
function requestFullHistory(sock) {
  if (!shouldRequestFullSync({ now: Date.now(), lastAt: lastFullSyncAt })) return;
  if (typeof sock.sendPeerDataOperationMessage !== 'function') { console.log('[catch-up] full history sync not available in this Baileys'); return; }
  lastFullSyncAt = Date.now();
  if (SERVER) try { writeFileSync(FULL_SYNC_FILE, JSON.stringify({ at: lastFullSyncAt }), { mode: 0o600 }); } catch {}
  sock.sendPeerDataOperationMessage(buildFullHistorySyncRequest(randomBytes(16).toString('hex')))
    .then(() => console.log('[catch-up] full history sync requested'))
    .catch((e) => console.log('[catch-up] full history sync ask: ' + e.message));
}
const anchorAskedAt = new Map(); // chat -> last real-anchor history ask (throttle)
function anchorFetch(sock, chat, force = false) {
  const a = lastKey[chat];
  if (!a || !a.id) return; // no real anchor known for this chat: only the full sync can help it
  if (!force && Date.now() - (anchorAskedAt.get(chat) || 0) < ANCHOR_FETCH_MIN_INTERVAL_MS) return;
  anchorAskedAt.set(chat, Date.now());
  sock.fetchMessageHistory(50, { remoteJid: chat, id: a.id, fromMe: !!a.fromMe, ...(a.participant ? { participant: a.participant } : {}) }, Number(a.ts) * 1000)
    .catch((e) => console.log('[catch-up] anchor ask: ' + e.message));
}
// A live message arrived after a silence in its chat: fetch the messages before it (real anchor).
const gapAskedAt = new Map();
function gapFill(chat, key, ts) {
  if (!isOpen || !curSock || !key?.id) return;
  if (Date.now() - (gapAskedAt.get(chat) || 0) < 10 * 60_000) return;
  gapAskedAt.set(chat, Date.now());
  const sock = curSock;
  setTimeout(() => {
    if (!isOpen || curSock !== sock) return;
    sock.fetchMessageHistory(50, { remoteJid: chat, id: key.id, fromMe: !!key.fromMe, ...(key.participant ? { participant: key.participant } : {}) }, Number(ts) * 1000)
      .catch((e) => console.log('[catch-up] gap ask: ' + e.message));
  }, 5000).unref?.();
}
function catchUp(sock, force = false) {
  requestFullHistory(sock);
  let i = 0;
  for (const chat of keep) {
    const ask = () => { if (isOpen && curSock === sock) anchorFetch(sock, chat, force); };
    setTimeout(ask, (i++) * 1500).unref?.();
  }
}
if (SERVER && MODE === 'run') setInterval(() => { if (isOpen && curSock) catchUp(curSock); }, SWEEP_MS).unref();
function forceReconnect(why) {
  console.log('[watchdog] ' + why + ' — forcing reconnect');
  wdTripped = true; isOpen = false; probeFails = 0;
  const old = curSock;
  try { old?.end(new Error('watchdog: ' + why)); } catch {}
  if (!reconnectTimer) reconnectTimer = setTimeout(() => { reconnectTimer = null; if (!stop) connect(); }, backoffMs(wdAttempt++));
}
// Probe + silence check. fetchBlocklist is a light read-only round trip: success proves
// the socket is alive even on a quiet night; a zombie hangs or errors.
if (SERVER && MODE === 'run') setInterval(async () => {
  if (!isOpen || stop || !curSock) return;
  try {
    await Promise.race([curSock.fetchBlocklist(), new Promise((_, no) => setTimeout(() => no(new Error('probe timeout')), PROBE_TIMEOUT_MS))]);
    probeFails = 0; // NOTE: no beat() here — a passing probe does not prove message delivery (21 Dec)
  } catch (e) { probeFails++; console.log('[watchdog] probe failed (' + probeFails + '): ' + e.message); }
  if (isZombie({ now: Date.now(), lastBeat, isOpen, probeFails })) forceReconnect('zombie socket (silent ' + Math.round((Date.now() - lastBeat) / 60000) + 'm, probeFails ' + probeFails + ')');
}, PROBE_MS).unref();
// 21 Dec: the stale-device alarm. On 20 Dec WhatsApp stopped sending this device live messages while the socket stayed
// open and every probe passed, so nothing noticed for a day. His account gets messages all day, so 2 hours with no
// live ('notify') message at all, between 08:00 and 22:00 Israel time, means the link is dead: reconnect, and tell
// Claude on PR #293 (at most every 6 hours) so he can be asked to link the server again.
const DEAF_MS = 2 * 60 * 60_000;
let lastDeafAlert = 0, deafFrom = Date.now();
if (SERVER && MODE === 'run') setInterval(() => {
  if (!isOpen || !curSock || PAIRING) return;
  // 27 Dec: also quiet on Shabbat, holidays and Friday afternoons (it reconnected every 2 hours all through Shabbat 26.12)
  if (groupsQuietTime(new Date())) { deafFrom = Date.now(); return; }
  const since = Math.max(diag.lastNotifyAt, deafFrom);
  if (Date.now() - since < DEAF_MS) return;
  if (Date.now() - lastDeafAlert > 6 * 60 * 60_000) {
    lastDeafAlert = Date.now(); diag.deafAlerts++;
    postDone('<!-- school-wa v1 alert -->\nNo live WhatsApp message has reached the server for ' + Math.round((Date.now() - since) / 60000) + ' minutes although it is connected. It reconnects now; if this repeats, the linked device may be stale. The linked device may be stale: check Linked devices on his phone and re-link if "Google Chrome (macOS)" is not active.').catch(() => {});
  }
  deafFrom = Date.now(); // count the next 2 hours from now
  forceReconnect('no live message for 2 hours');
}, 10 * 60_000).unref();
// 24 Dec: the groups-only stop. From 23 Dec 18:06 WhatsApp sent this device no group message at all (not even
// unreadable ones) while private messages kept arriving, so the 2-hour check above never fired and 14 hours of
// school groups were lost; re-linking fixed it (as on 20 Dec). He is in many busy groups, so 2 hours with no live
// group message between 08:00 and 22:00 Israel time means group delivery stopped: tell Claude on PR #293 (at most
// every 4 hours) so he is asked to re-link the same day, and reconnect once in case that is enough.
// Groups are expected to be quiet at night (22:00-08:00), from Friday or a holiday eve at 13:00 until the
// day after ends (18:30 Nov-Mar, 20:30 Apr-Oct), so the 2 hours are counted only outside those times. After
// Shabbat or a holiday the check runs until midnight, so a stop found then is reported the same night.
const YOM_TOV = { Tishri: [1, 2, 10, 15, 22], Nisan: [15, 21], Sivan: [6] };
const hebDay = new Intl.DateTimeFormat('en-u-ca-hebrew', { timeZone: 'Asia/Jerusalem', month: 'long', day: 'numeric' });
function isYomTov(d) { const p = Object.fromEntries(hebDay.formatToParts(d).map((x) => [x.type, x.value])); return (YOM_TOV[p.month] || []).includes(Number(p.day)); }
function groupsQuietTime(now) {
  const il = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' }));
  const mins = il.getHours() * 60 + il.getMinutes();
  const holyToday = il.getDay() === 6 || isYomTov(now);
  const holyTomorrow = il.getDay() === 5 || isYomTov(new Date(now.getTime() + 86400_000));
  const endMins = [3, 4, 5, 6, 7, 8, 9].includes(il.getMonth()) ? 20 * 60 + 30 : 18 * 60 + 30;
  if (holyToday) return holyTomorrow || mins < endMins; // once it ends, checked until midnight
  if (mins < 8 * 60) return true;
  if (holyTomorrow && mins >= 13 * 60) return true;
  return mins >= 22 * 60;
}
const GROUP_SILENCE_MS = 2 * 60 * 60_000;
let lastGroupAlert = 0, groupFrom = Date.now();
if (SERVER && MODE === 'run') setInterval(() => {
  if (!isOpen || !curSock || PAIRING) return;
  if (groupsQuietTime(new Date())) { groupFrom = Date.now(); return; } // nights, Shabbat and holidays: groups are quiet
  const since = Math.max(diag.lastGroupLiveAt, groupFrom);
  if (Date.now() - since < GROUP_SILENCE_MS) return;
  if (Date.now() - lastGroupAlert > 4 * 60 * 60_000) {
    lastGroupAlert = Date.now(); diag.groupSilenceAlerts++;
    postDone('<!-- school-wa v1 alert -->\nGroups stopped: no live group message has reached the server for ' + Math.round((Date.now() - since) / 60000) + ' minutes, while it is connected' + (diag.lastDmAt > since ? ' and private messages still arrive' : '') + '. School group messages are not arriving. This was fixed by re-linking on 20 and 24 Dec: ask him to log out "Google Chrome (macOS)" in Linked devices, then pass him the pairing code posted here.').catch(() => {});
  }
  groupFrom = Date.now();
  forceReconnect('no live group message for 2 hours');
}, 10 * 60_000).unref();
function connect() {
  const gen = (connect.gen = (connect.gen || 0) + 1);
  const sock = curSock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: pino({ level: MODE === 'pair' ? 'warn' : 'silent' }), // pairing runs only while the repo is private
    browser: Browsers.macOS('Chrome'), // ('Desktop' is refused when linking with a code); syncFullHistory still asks for the full history
    markOnlineOnConnect: false,
    syncFullHistory: true,
    shouldSyncHistoryMessage: () => true,
    printQRInTerminal: false,
    generateHighQualityLinkPreview: false,
    shouldIgnoreJid: (jid) => !jid || jid.endsWith('@broadcast') || jid.endsWith('@newsletter'),
    getMessage: async () => undefined,
    qrTimeout: 170_000, // keeps each pairing code valid for almost 3 minutes
  });
  // Watchdog: any WhatsApp event proves the socket is alive.
  for (const ev of ['creds.update', 'connection.update', 'messages.upsert', 'messages.update', 'messaging-history.set', 'contacts.update', 'contacts.upsert', 'groups.update', 'labels.edit', 'labels.association', 'presence.update', 'chats.update', 'message-receipt.update']) sock.ev.on(ev, beat);
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    if ((MODE === 'pair' || PAIRING) && u.qr && !state.creds.registered && Date.now() - codeAsked > 150_000 && (!PAIRING || Date.now() - relinkReq.at < RELINK_WINDOW_MS)) {
      codeAsked = Date.now();
      // 21 Dec: the first re-link window posted no code at all. Never let a failed ask crash the reader silently:
      // say why on PR #293 (error text only) and let the next QR refresh (or the next start) ask again.
      try {
        await new Promise((ok) => setTimeout(ok, 3000)); // give the fresh socket a moment before asking
        const code = await sock.requestPairingCode(String((PAIRING ? relinkReq.phone : process.env.PHONE) || '').replace(/\D/g, ''));
        await postCode(code.match(/.{1,4}/g).join('-'));
      } catch (e) {
        codeAsked = 0;
        console.log('[relink] pairing code ask failed: ' + e.message);
        if (SERVER) postDone('<!-- school-wa v1 relink -->\nAsking WhatsApp for a pairing code failed: ' + String(e.message || e).slice(0, 200) + '. Trying again at the next refresh.').catch(() => {});
      }
    }
    if (u.connection === 'open') {
      diag.opens++; diag.lastOpenAt = Date.now();
      if (PAIRING && state.creds.registered && readRelink()) { rmSync(RELINK_FILE, { force: true }); postDone('<!-- school-wa v1 relink -->\nLinked again: the server is a new linked device on his phone and messages can arrive live.').catch(() => {}); }
      everOpen = true; isOpen = true; lastBeat = Date.now(); probeFails = 0; wdAttempt = 0;
      console.log('Connected');
      if (SERVER && MODE === 'run') { if (wdTripped) { wdTripped = false; wakeHelloAgain(); } else wakeHello(); catchUp(sock, true); startLedger({ token: () => (vaultSecrets().WAKE_GH_TOKEN || '').trim(), quiet: (d) => groupsQuietTime(d), beat: () => ({ connected: isOpen, lastGroupLiveMin: diag.lastGroupLiveAt ? Math.round((Date.now() - diag.lastGroupLiveAt) / 60000) : null, lastLiveMin: diag.lastNotifyAt ? Math.round((Date.now() - diag.lastNotifyAt) / 60000) : null, polls: pollList({ activeHours: 24 }).slice(0, 8).map(lineOf) }) }); startCal({ polls: (o) => pollList({ q: String(o.q || ''), days: Number(o.days) || 14 }).slice(0, 40), log: (o) => readLog(o), allGroups: () => Object.entries(withLists()).filter(([j, c]) => c.kind === 'group').map(([jid, c]) => ({ jid, name: c.name || '', size: c.size || 0, lists: c.lists, kept: keep.has(jid) })).sort((a, b) => (b.kept - a.kept) || a.name.localeCompare(b.name)), keepAdd: async (jid) => {
        // 27 Dec: a group he names is added to the watched list (saved where the 10-minute reload reads it, so it stays)
        if (!/@g\.us$/.test(String(jid)) || !groups[jid]) throw new Error('not one of his groups: ' + jid);
        const cur = { keep: [...keep], skip: [...skip].filter((j) => j !== jid) };
        if (!cur.keep.includes(jid)) cur.keep.push(jid);
        await put([{ k: 'school', v: seal(cur) }]);
        setSchool(cur);
        return { added: jid, name: groups[jid].name || '', watched: cur.keep.length };
      }, teacherAdd, getFile: fileFor, rows: list, school: schoolChats, transcribe: (buf) => transcribe(buf), transcribeError: () => whisperErr, relink: (o) => relinkNow(o), selfNotify: async (o) => { const r = setSelfCfg(o); if (o.fireTest) { r.fireTest = await fireNow([{ from: 'בדיקה', chatName: 'בדיקת התראה מיידית', ts: Math.floor(Date.now() / 1000), type: 'text', text: 'TEST: this is a test of the instant alert from the server. Post one short Hebrew line saying the instant alert works.' }]); } if (o.test) { await sendSelf('🧪 בדיקה (אוטומטי): מכאן יגיעו אליך הודעות מהמורים בקבוצות בית הספר. אין צורך לענות.'); r.testSent = true; } return r; }, status: async () => {
        // 21 Dec: is this linked device still on his account's device list? (numbers only: device slots, never the phone number)
        let devices = null, thisDevice = null, devicesError = '';
        try {
          const me = state.creds?.me?.id || '';
          thisDevice = Number((me.split(':')[1] || '').split('@')[0]) || 0;
          const list = await Promise.race([curSock.getUSyncDevices([jidNormalizedUser(me)], false, false), new Promise((_, no) => setTimeout(() => no(new Error('device list timeout')), 15_000))]);
          devices = (list || []).map((d) => Number(d.device) || 0);
        } catch (e) { devicesError = String(e.message || e).slice(0, 80); }
        return { ...diag, isOpen, lastBeat, probeFails, now: Date.now(), keepChats: keep.size, me: !!state.creds?.me, thisDevice, devices, onList: Array.isArray(devices) ? devices.includes(thisDevice) : null, devicesError };
      } }); if (MUSE_ON) { startMuseWeb((req) => handleOps(req, 'muse-web')); startMuseMail((req) => handleOps(req, 'muse-mail'), (r) => postDone(`request muse-mail${r.id ? ' (' + r.id + ')' : ''}: rejected ${r.status}, from ${r.from || '?'}, text ${r.textLen} chars, html ${r.htmlLen} chars, nothing changed`)); } } // once per start: hello tells Claude the server is up; startCal + startMuseWeb (public-page route, OFF until MUSE_CAL_URL+MUSE_CAL_SECRET vault secrets are set)
      try {
        const all = await sock.groupFetchAllParticipating();
        for (const [jid, g] of Object.entries(all)) {
          const ps = g.participants || [];
          // admins (usually the teacher / class staff) help Claude tell a teacher from a classmate
          groups[jid] = { name: g.subject, kind: 'group', size: ps.length, admins: ps.filter((p) => p.admin).map((p) => p.id) };
          // link each member's ids (lid <-> phone) so a name known under one id shows for the other; else show the number
          for (const p of ps) {
            const all = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean);
            ids.link(all);
            const pn = all.find((x) => x.endsWith('@s.whatsapp.net'));
            const name = all.map((x) => people[x]).find(Boolean) || (pn ? pn.replace(/@.*/, '').replace(/^972/, '0') : '');
            for (const x of all) if (!people[x] || /^[0-9+]+$/.test(people[x])) person(x, name);
          }
        }
        groupsDirty = true;
      } catch {}
      await saveState().catch((e) => console.log('save session failed: ' + e.message));
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      console.log('Closed: ' + code);
      diag.closes[String(code)] = (diag.closes[String(code)] || 0) + 1; diag.lastCloseAt = Date.now();
      isOpen = false;
      if (code === DisconnectReason.loggedOut) { loggedOut = true; stop = true; return; }
      if (!stop && gen === connect.gen && !reconnectTimer) reconnectTimer = setTimeout(() => { reconnectTimer = null; if (!stop && !isOpen) connect(); }, wdTripped ? backoffMs(wdAttempt++) : 3000);
    }
  });
  sock.ev.on('labels.edit', (l) => { labels[l.id] = { ...labels[l.id], name: l.name, deleted: !!l.deleted, chats: labels[l.id]?.chats || [] }; groupsDirty = true; });
  sock.ev.on('labels.association', ({ type, association: a }) => {
    if (a.type !== 'label_jid') return;
    const l = (labels[a.labelId] ??= { name: '', chats: [] });
    l.chats = l.chats.filter((j) => j !== a.chatId);
    if (type === 'add') l.chats.push(a.chatId);
    groupsDirty = true;
  });
  const contactNames = (cs) => { for (const c of cs) { const n = c.name || c.notify || c.verifiedName; if (n) { person(c.id, n); person(c.lid, n); person(c.phoneNumber, n); } } };
  sock.ev.on('contacts.update', contactNames);
  sock.ev.on('contacts.upsert', (cs) => { contactNames(cs); for (const c of cs) if (c.id && (c.name || c.notify) && !groups[c.id]?.name) { groups[c.id] = { ...groups[c.id], name: c.name || c.notify, kind: isJidGroup(c.id) ? 'group' : 'dm' }; groupsDirty = true; } });
  sock.ev.on('groups.update', (ups) => { for (const g of ups) if (g.id && g.subject) { groups[g.id] = { ...groups[g.id], name: g.subject }; groupsDirty = true; } });
  sock.ev.on('messaging-history.set', ({ chats, contacts, messages, syncType }) => {
    contactNames(contacts || []);
    for (const c of chats || []) if (c.id && c.name && !groups[c.id]?.name) { groups[c.id] = { ...groups[c.id], name: c.name, kind: isJidGroup(c.id) ? 'group' : 'dm' }; groupsDirty = true; }
    // Oldest first: forwarding the newest first would advance lastKey past older
    // missed messages and they would then look already-forwarded and be dropped.
    // 21 Dec fix2: no 10-minute catch-up window any more (a slow answer from his phone was
    // dropped by it); wasMissed() alone decides, whenever the batch arrives.
    diag.historyBatches++; diag.historyMsgs += (messages || []).length; diag.lastHistoryAt = Date.now();
    let forwarded = 0;
    for (const m of [...(messages || [])].sort((a, b) => Number(a.messageTimestamp || 0) - Number(b.messageTimestamp || 0))) {
      if (catchAsked(m)) continue;
      const missed = SERVER && MODE === 'run' && wasMissed(m);
      if (missed) forwarded++;
      take(m, !!missed);
    }
    if ((messages || []).length) console.log('[catch-up] history batch ' + messages.length + ' messages, ' + forwarded + ' forwarded' + (syncType !== undefined ? ', syncType ' + syncType : ''));
    saveSeen();
  });
  // An edit can also arrive as an update of the original message (same id scheme as above, so it is saved once).
  sock.ev.on('messages.update', (ups) => { for (const u of ups) { const em = u.update?.message; if (u.key && (em?.editedMessage || em?.protocolMessage?.editedMessage)) { try { take({ key: u.key, message: em, messageTimestamp: Math.floor(Date.now() / 1000) }, true); } catch (e) { console.log('edit update: ' + e.message); } } } });
  // His own messages sent from his phone can arrive as 'append'; a fresh one (under 5 min old) is new, not history.
  const fresh = (m) => Number(m.messageTimestamp) > Date.now() / 1000 - 300; // own phone sends AND fresh incoming appends (AI/business chats may not use 'notify')
  // Backlog after a zombie/reconnect arrives as 'append' with old timestamps and was
  // dropped by the 5-minute fresh rule. A school message newer than the last forwarded
  // one for that chat (within catch-up age) is missed mail, however it arrives.
  const missed = (m) => wasMissed(m);
  sock.ev.on('messages.upsert', ({ messages, type }) => { diag.upserts++; if (type === 'notify') diag.lastNotifyAt = Date.now(); diag.upsertMsgs += messages.length; diag.byType[type] = (diag.byType[type] || 0) + messages.length; diag.lastUpsertAt = Date.now(); for (const m of messages) diagSchool(m, type === 'notify' || fresh(m)); for (const m of [...messages].sort((a, b) => Number(a.messageTimestamp || 0) - Number(b.messageTimestamp || 0))) if (!catchAsked(m)) take(m, type === 'notify' || fresh(m) || missed(m)); });
  return sock;
}
let sock = connect();

const deadline = started + (MODE === 'pair' ? 25 * 60_000 : RUN_MS); // pairing stays on longer so the whole history arrives
while (!stop && Date.now() < deadline) {
  if (PAIRING && !state.creds.registered && Date.now() - relinkReq.at > RELINK_WINDOW_MS) { console.log('[relink] window over'); stop = true; break; }
  await new Promise((ok) => setTimeout(ok, 20_000));
  await safeFlush().catch((e) => console.log('save messages failed: ' + e.message));
  if (everOpen && Date.now() - lastStateSave > 120_000) { lastStateSave = Date.now(); await saveState().catch((e) => console.log('save session failed: ' + e.message)); }
}
stop = true;
await Promise.race([Promise.all([...inMedia]), new Promise((ok) => setTimeout(ok, 120_000))]);
await safeFlush().catch((e) => console.log('save messages failed: ' + e.message));
if (loggedOut) {
  console.log('WhatsApp logged this device out. Pair again.');
  if (SERVER && MODE === 'run' && !PAIRING) { const n = myNumber() || readRelink()?.phone; if (startRelink(n)) console.log('[relink] logged out: a pairing code will be posted after the restart'); }
  if (SERVER) wipeSession(); else rmSync(DIR, { recursive: true, force: true });
  await put([], Array.from({ length: storedChunks }, (_, i) => 'state:' + i)).catch(() => {});
  process.exit(1);
}
if (everOpen) await saveState().catch((e) => console.log('save session failed: ' + e.message));
console.log(`Done. Saved ${saved} items. Linked: ${!!state.creds.registered}`);
try { sock.end(undefined); } catch {}
process.exit(everOpen ? 0 : 1);
