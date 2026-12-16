// Read-only WhatsApp reader for Rafael's class groups. Runs on GitHub Actions as a linked device
// (like WhatsApp Web). It never sends messages and never shows "online". Since 15 Dec (his ask) it marks a school chat
// as read once Claude handled its item (markReadDone), and tells the app when he read a chat himself (seenChat).
// It reads every chat (groups and private chats) and WhatsApp Lists (e.g. "Beit Sefer"); Claude decides
// which chats are school ones and keeps mainly those.
// What it keeps (the linked-device session and the group messages) goes straight to the school tracker
// app's own database (/api/wa/*), which only lets in GitHub runs of this repo, proven with a GitHub OIDC
// token, so there are no passwords or secrets anywhere. Nothing about messages or groups is ever printed,
// because this repo's logs are public.
//
// MODE=pair  PHONE=972...  -> asks WhatsApp for an 8-letter pairing code and posts it as this commit's status
// MODE=run                 -> stays connected for RUN_MINUTES, saving new group messages every 20 s
import makeWASocket, { Browsers, DisconnectReason, useMultiFileAuthState, isJidGroup, fetchLatestWaWebVersion, downloadMediaMessage, decryptPollVote, jidNormalizedUser } from '@whiskeysockets/baileys';
import pino from 'pino';
import { gzipSync } from 'node:zlib';
import { execSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { mkdirSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { randomBytes, createCipheriv, publicEncrypt, createHash, constants as cryptoC } from 'node:crypto';
import { wakeAdd, wakeHello } from './wake.mjs';
import { startCal } from './cal.mjs';

const BASE = process.env.APP_URL || 'https://school-tracker-efi.pages.dev';
const MODE = process.env.MODE || 'run';
const RUN_MS = (Number(process.env.RUN_MINUTES) || 20) * 60_000;
// SERVER mode (10 Dec, his choice "an always-on free server"): WA_DIR = a folder that survives restarts. The session
// lives there and is read from the app only when that folder has no working sign-in; D1 keeps a backup copy.
const DIR = process.env.WA_DIR || '/tmp/wa-auth';
const SERVER = !!process.env.WA_DIR;
// Oracle reclaims an Always Free server that looks idle for 7 days. On the small x86 server only CPU and network count
// (memory doesn't), so in server mode keep the CPU busy ~8 min every hour at the lowest priority (p95 CPU > 20%).
// The reader itself is never slowed: the busy loop runs niced in a child and is killed with the reader.
const SUPERVISOR = SERVER && MODE === 'run' && !process.env.READER_CHILD;
if (SUPERVISOR) {
  const busy = () => { try { const c = spawn('nice', ['-n', '19', process.execPath, '-e', 'const t=Date.now()+8*60e3;while(Date.now()<t){}'], { stdio: 'ignore' }); process.once('exit', () => { try { c.kill(); } catch {} }); } catch {} };
  setTimeout(busy, 60_000).unref();
  setInterval(busy, 60 * 60_000).unref();
  // The always-on server also holds the app's main database (dbserver.mjs, his choice 10 Dec: no daily limit). This
  // process stays up for it (and its tunnel keeps one address); the WhatsApp reader runs as a child that is restarted
  // whenever it ends (every RUN_MINUTES, after a disconnect, or while not linked yet).
  // FAST CALENDAR CHECK (his rule 13 Dec 21:04 "every change 100% instant"): iCloud has no push for outside code, so
  // this always-on server pokes the app every 20 s, 07:00-22:00 Israel; the app does one cheap getctag check and wakes
  // Claude only on a real change (the app's every-minute cron stays as the net). Errors back off up to 5 min.
  const tickKey = (process.env.APP_KEY || '').trim();
  if (tickKey) {
    let wait = 20_000;
    const ilHour = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    const tick = async () => {
      const h = ilHour();
      if (h >= 7 && h < 22) {
        try {
          const r = await fetch(BASE + '/api/tick', { method: 'POST', headers: { authorization: 'Bearer ' + tickKey }, signal: AbortSignal.timeout(25_000) });
          wait = r.ok ? 20_000 : Math.min(wait * 2, 300_000);
        } catch { wait = Math.min(wait * 2, 300_000); }
      } else wait = 60_000;
      setTimeout(tick, wait).unref();
    };
    setTimeout(tick, 30_000).unref();
  }
  const { startDbServer } = await import('./dbserver.mjs');
  try { startDbServer({ appKey: (process.env.APP_KEY || '').trim(), appUrl: BASE, file: process.env.DB_FILE || '/home/wa/app.sqlite' }); }
  catch (e) { console.log('[db] failed to start: ' + e.message); }
  try { (await import('./vault.mjs')).startVault({ appKey: (process.env.APP_KEY || '').trim(), appUrl: BASE }); }
  catch (e) { console.log('[vault] failed to start: ' + e.message); }
  let child = null;
  process.once('exit', () => { try { child?.kill(); } catch {} });
  const runReader = () => {
    const at = Date.now();
    child = spawn(process.execPath, [new URL(import.meta.url).pathname], { env: { ...process.env, READER_CHILD: '1' }, stdio: 'inherit' });
    // A quick end (not linked yet, no network) waits 5 min; a normal end restarts at once.
    child.on('exit', () => setTimeout(runReader, Date.now() - at < 60_000 ? 5 * 60_000 : 15_000));
  };
  runReader();
  await new Promise(() => {}); // the supervisor never ends; systemd restarts it only on update/crash
}

// ---------- storage ----------
const seal = (obj) => JSON.stringify(obj);
const open = (v) => JSON.parse(v);
let oidc = { at: 0, v: '' };
async function idToken() {
  if (process.env.APP_KEY) return process.env.APP_KEY.trim(); // the always-on server signs in with a key, not GitHub
  if (Date.now() - oidc.at < 4 * 60_000) return oidc.v;
  const u = process.env.ACTIONS_ID_TOKEN_REQUEST_URL, t = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!u || !t) throw new Error('needs permissions: id-token: write');
  const r = await fetch(u + '&audience=school-tracker-wa', { headers: { authorization: 'Bearer ' + t } });
  oidc = { at: Date.now(), v: (await r.json()).value };
  return oidc.v;
}
async function api(path, init = {}) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(BASE + path, { ...init, headers: { authorization: 'Bearer ' + (await idToken()), 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(path.split('?')[0] + ' ' + r.status);
      return await r.json();
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
    }
  }
}
const put = (items, del = []) => api('/api/wa/put', { method: 'POST', body: JSON.stringify({ items, del }) });
async function list(prefix, limit = 1000) {
  const out = [];
  let since = 0, after = '';
  for (;;) {
    const j = await api(`/api/wa/list?order=k&prefix=${encodeURIComponent(prefix)}&since=${since}&after=${encodeURIComponent(after)}&limit=${limit}`);
    if (j.dbDown) throw new Error('database busy'); // the KV fallback copy is partial: never treat it as the full list
    out.push(...j.rows);
    if (!j.more) return out;
    after = j.rows.at(-1).k; // walk by key: cheap reads (D1 free tier)
  }
}

// The session folder travels as an encrypted tar.gz, split into chunks under state:0, state:1, ...
const CHUNK = 1_400_000;
async function loadState() {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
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
let keep = new Set(); // the school chats (Claude's list): the backfill and the hourly sweep cover these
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
const MEDIA_TYPES = new Set(['image', 'audio', 'document', 'video']);
const TYPES = { conversation: 'text', extendedTextMessage: 'text', imageMessage: 'image', videoMessage: 'video', documentMessage: 'document', documentWithCaptionMessage: 'document', audioMessage: 'audio', stickerMessage: 'sticker', pollCreationMessage: 'poll', pollCreationMessageV2: 'poll', pollCreationMessageV3: 'poll', locationMessage: 'location', contactMessage: 'contact' };
// HIS OWN POLL VOTES (his 14 Dec 15:02 "next time detect it yourself"): a vote is encrypted with the poll's secret, so
// every poll's secret + options are kept on disk (14 days) and his own vote is decrypted into a normal 'vote' message
// ("הצבעתי: <option>"). Only HIS votes are read; other people's votes are skipped.
const POLLS_FILE = DIR + '/polls.json';
let polls = {};
try { polls = JSON.parse(readFileSync(POLLS_FILE, 'utf8')); } catch {}
function savePoll(id, p) {
  polls[id] = p;
  const old = Date.now() / 1000 - 14 * 86400;
  for (const [k, v] of Object.entries(polls)) if ((v.ts || 0) < old) delete polls[k];
  try { mkdirSync(DIR, { recursive: true }); writeFileSync(POLLS_FILE, JSON.stringify(polls)); } catch {}
}
function myVote(m, upd) {
  const pk = upd.pollCreationMessageKey || {};
  const p = polls[pk.id];
  if (!p || !p.secret || !upd.vote?.encPayload) return null;
  const me = curSock?.user || {};
  const voters = [...new Set([me.id, me.lid, m.key.participant, m.key.participantAlt].filter(Boolean).map((j) => jidNormalizedUser(j)))];
  const creators = [...new Set([...(p.creators || []), pk.participant, ...(pk.fromMe ? voters : [])].filter(Boolean).map((j) => jidNormalizedUser(j)))];
  const pollEncKey = Buffer.from(p.secret, 'base64');
  for (const c of creators) for (const v of voters) {
    try {
      const vote = decryptPollVote(upd.vote, { pollEncKey, pollCreatorJid: c, pollMsgId: pk.id, voterJid: v });
      const byHash = Object.fromEntries((p.options || []).map((o) => [createHash('sha256').update(Buffer.from(o)).digest('hex'), o]));
      return { poll: p, chosen: (vote.selectedOptions || []).map((h) => byHash[Buffer.from(h).toString('hex')] || '?') };
    } catch {}
  }
  return null;
}
function take(m, live = false, bf = null) {
  const chat = m.key?.remoteJid;
  if (!chat || chat.endsWith('@broadcast') || chat.endsWith('@newsletter') || !m.message || skip.has(chat)) return;
  // 16 Dec (his "Limit it" in the school-tracker channel): save ONLY the school chats on the list (keep), his own
  // messages in them included. A new chat is saved only after he says to add it. Until the list has loaded, the
  // skip list alone applies, so nothing is lost at start.
  if (keep.size && !keep.has(chat)) return;
  if (!isJidGroup(chat) && !m.key.fromMe && m.pushName && !groups[chat]?.name) { groups[chat] = { ...groups[chat], name: m.pushName, kind: 'dm' }; groupsDirty = true; }
  // History-sync messages carry the group sender in m.participant, not m.key.participant (that left senders as '?').
  const author = m.key.fromMe ? '' : (m.key.participant || m.participant || m.key.participantAlt || (isJidGroup(chat) ? '' : chat));
  const authorAlt = m.key.participantAlt || m.key.participantPn || m.key.remoteJidAlt || '';
  if (author && m.pushName) { person(author, m.pushName); if (authorAlt) person(authorAlt, m.pushName); }
  let msg = m.message;
  if (msg.ephemeralMessage) msg = msg.ephemeralMessage.message;
  if (msg.viewOnceMessage) msg = msg.viewOnceMessage.message;
  if (msg.documentWithCaptionMessage) msg = { documentMessage: msg.documentWithCaptionMessage.message?.documentMessage };
  // 16 Dec 17:30 (his "the Rabbi's long message about tomorrow's test never reached me"): a teacher EDITS a message (adds the
  // list, fixes the time) and WhatsApp sends that as a protocolMessage (type MESSAGE_EDIT) with no text of its own, which
  // was dropped, so only the first words were ever saved. An edit is now saved as a NEW message (id <orig>e<time>, edited:true)
  // with the new text, so it is judged and alerted like any new message.
  let editOf = '';
  if (msg.editedMessage) { const pm = msg.editedMessage.message?.protocolMessage; if (pm?.editedMessage) { editOf = pm.key?.id || ''; msg = pm.editedMessage; } }
  else if (msg.protocolMessage?.editedMessage) { editOf = msg.protocolMessage.key?.id || ''; msg = msg.protocolMessage.editedMessage; }
  if (msg.pollUpdateMessage) {
    if (!m.key.fromMe) return;
    const v = myVote(m, msg.pollUpdateMessage);
    if (!v) return;
    const rec = { id: m.key.id, chat, chatName: groups[chat]?.name || '', from: '', author: '', fromMe: true, ts: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000), type: 'vote',
      text: v.chosen.length ? 'הצבעתי: ' + v.chosen.join(' / ') : 'ביטלתי את ההצבעה', fileName: '', quoted: v.poll.title || '', poll: v.poll.options };
    keepCopy(rec);
    pending.set(`msg:${chat}:${m.key.id}`, rec);
    if (live) soon();
    return;
  }
  const kind = Object.keys(msg).find((k) => TYPES[k]);
  if (!kind) return;
  const body = msg[kind] ?? {};
  const text = typeof body === 'string' ? body : body.text || body.caption || body.name || '';
  const ctx = body.contextInfo;
  const quoted = ctx?.quotedMessage ? (ctx.quotedMessage.conversation || ctx.quotedMessage.extendedTextMessage?.text || ctx.quotedMessage.imageMessage?.caption || '') : '';
  const rec = {
    id: editOf ? editOf + 'e' + createHash('md5').update(text).digest('hex').slice(0, 8) : m.key.id, ...(editOf ? { edited: true } : {}), chat, chatName: groups[chat]?.name || '', from: m.pushName || people[author] || people[authorAlt] || '', author, authorAlt: authorAlt || undefined, fromMe: !!m.key.fromMe,
    ts: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000), type: TYPES[kind], text,
    fileName: body.fileName || '', quoted, poll: kind.startsWith('poll') ? (body.options || []).map((o) => o.optionName) : undefined,
  };
  const key = `msg:${chat}:${rec.id}`;
  if (!rec.fromMe) { othersIds.set(m.key.id, chat); if (othersIds.size > 5000) othersIds.delete(othersIds.keys().next().value); }
  const secret = m.message?.messageContextInfo?.messageSecret || msg.messageContextInfo?.messageSecret;
  if (rec.poll && secret && !polls[m.key.id]) savePoll(m.key.id, { chat, ts: rec.ts, title: text, options: rec.poll, secret: Buffer.from(secret).toString('base64'), creators: [author, authorAlt].filter(Boolean) });
  keepCopy(rec);
  // 10 Dec: a re-pair pours in the WHOLE history of every chat (~55k rows in one go) and that used up the database's
  // free daily limits. Old history is never needed: store only the last 4 days (covers an outage), the rest stays in
  // the encrypted run copy.
  if (!bf && !live && rec.ts < Date.now() / 1000 - 4 * 86400) return;
  // 12 Dec (his words: Claude must be able to see every photo ever): photos/files/voice notes of live messages, and of
  // old ones through the backfill/sweep below (an expired file is asked again from his phone: reuploadRequest).
  const wantMedia = MEDIA_TYPES.has(rec.type) && (bf ? !bf.have.has('media:' + key.slice(4)) : live);
  if (bf && !wantMedia && bf.known.has(key)) return; // the backfill re-saves only what is missing
  if (wantMedia) {
    const job = media(m, rec, key, body, !!bf).then(() => bf?.ok(rec), (e) => { bf?.fail(rec, e); pending.set(key, rec); }).finally(() => { inMedia.delete(job); soon(); if (live && !bf) wake(rec); }); // saved once the photo/voice note is handled
    inMedia.add(job);
    return job;
  }
  pending.set(key, rec);
  if (live) { soon(); wake(rec); }
}
// His rule 12 Dec 18:00: a new message must be judged the same second it arrives. A live message is saved ~1 s after
// it comes in (a burst is sent together), not at the next 20 s save. The 20 s loop stays for history and retries.
let soonTimer = null, flushing = null;
// 16 Dec (his "Yes" in the school-tracker channel): on the server, each new school message from someone else also goes to
// Claude there (wake.mjs), with the voice-note transcript / file text once they are ready.
function wake(rec) { if (SERVER && MODE === 'run' && !rec.fromMe && keep.has(rec.chat)) wakeAdd(rec); }
function soon() {
  if (soonTimer || MODE === 'pair') return;
  soonTimer = setTimeout(() => { soonTimer = null; safeFlush().catch((e) => console.log('save messages failed: ' + e.message)); }, 800);
}
// ---------- SEEN + MARK READ (his ask 15 Dec 11:18 Israel: "if I already saw it, remove the alert"; "things from the
// group, you can mark them as read after they are answered") ----------
// He read a chat on his phone -> 'seen:<chat>' goes to the app, which removes that chat's alert. Known from: WhatsApp's
// own "chat marked read" sync, or a read receipt on someone else's message (only his own devices send those to us).
const othersIds = new Map(); // message id -> chat, for messages NOT from him (last 5,000)
const seenAt = new Map();
function seenChat(chat) {
  if (!chat || MODE !== 'run' || (isJidGroup(chat) && !keep.has(chat))) return;
  if (Date.now() - (seenAt.get(chat) || 0) < 60_000) return;
  seenAt.set(chat, Date.now());
  pending.set('seen:' + chat, { chat, at: Date.now() });
  soon();
}
// The app lists 'markread:<chat>' rows ({ chat, id, author, ts }: the last message it handled there) once Claude has
// handled or he has answered an item. Marked read on all his devices (WhatsApp's own "mark as read" sync, no blue ticks
// to the sender), then the row is removed. Everything up to that message counts as read.
async function markReadDone(sock) {
  const rows = await list('markread:', 50).catch(() => []);
  const done = [];
  for (const r of rows) {
    try {
      const v = open(r.v);
      const key = { remoteJid: v.chat, id: v.id, fromMe: !!v.fromMe, ...(isJidGroup(v.chat) && !v.fromMe ? { participant: v.author } : {}) };
      await sock.chatModify({ markRead: true, lastMessages: [{ key, messageTimestamp: Number(v.ts) }] }, v.chat);
      done.push(r.k);
    } catch (e) { console.log('mark read failed: ' + e.message); if (/Expected|Incomplete|Missing/.test(e.message)) done.push(r.k); }
  }
  if (done.length) await put([], done).catch(() => {});
}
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
function transcriber() {
  if (whisper) return whisper;
  // The free server has 1 GB: 'medium' doesn't fit there (it swapped or died, and the voice note stayed unread).
  const p = spawn('python3', ['transcribe.py'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, WHISPER_MODEL: process.env.WHISPER_MODEL || (SERVER ? 'small' : 'medium') } });
  const ready = new Promise((ok) => {
    createInterface({ input: p.stdout }).on('line', (l) => {
      try { const j = JSON.parse(l); if (j.ready) return ok(); waiting.get(j.path)?.(j); waiting.delete(j.path); } catch {}
    });
  });
  p.on('exit', () => { whisper = null; for (const [, f] of waiting) f({ error: 'exit' }); waiting.clear(); });
  whisper = { p, ready };
  return whisper;
}
async function transcribe(buf) {
  const path = `/tmp/voice-${Date.now()}-${Math.random().toString(36).slice(2)}.ogg`;
  writeFileSync(path, buf);
  const w = transcriber();
  await w.ready;
  return new Promise((ok) => { const t = setTimeout(() => ok(''), 180_000); waiting.set(path, (j) => { clearTimeout(t); ok(j.text || ''); }); w.p.stdin.write(path + '\n'); });
}
const PART = 1_400_000; // base64 chars per stored part (the database takes items up to 1.9 MB)
const MAX_FILE = 40_000_000;
async function media(m, rec, key, body, old = false) {
  // reuploadRequest: when the file's link on WhatsApp's servers expired (old messages), his phone uploads it again.
  // Baileys 7.0.0 checks error.status, but its own 'Failed to fetch stream' error carries output.statusCode, so its
  // reupload never fired (12 Dec: the 29.9 test board failed). Ask the phone ourselves, then download again.
  const get = () => downloadMediaMessage(m, 'buffer', {});
  const buf = await get().catch(async (e) => {
    const code = e?.output?.statusCode ?? e?.status;
    if (![403, 404, 410].includes(code) || !curSock) throw e;
    await curSock.updateMediaMessage(m); // his phone uploads the file again and the message gets the new link
    return get();
  });
  if (rec.type === 'audio') {
    // 12 Dec: transcribing old voice notes one after another on the 1 GB server swapped it to a crawl (the backfill and
    // the database stalled). Old ones keep the audio file only; Claude transcribes them itself when needed.
    if (!old) rec.transcript = await transcribe(buf).catch(() => '');
    if (!old && !rec.transcript) rec.transcribeFailed = true; // the server still judges it (who sent it, the chat around it)
    if (buf.length <= 1_000_000) { pending.set('media:' + key.slice(4), { mime: body.mimetype || '', name: '', b64: buf.toString('base64') }); rec.media = 'media:' + key.slice(4); } else rec.mediaTooBig = buf.length;
  } else {
    // His rule 12 Dec 18:14: files too ("everything it can sensibly see"): the text of a PDF / Word / PowerPoint goes
    // with the message so the server judges what the file says, not only its name.
    if (rec.type === 'document' && !/^image\//.test(body.mimetype || '')) rec.docText = await docText(buf, rec.fileName).catch(() => '') || undefined;
    const mk = 'media:' + key.slice(4);
    if (buf.length <= 1_000_000) {
      pending.set(mk, { mime: body.mimetype || '', name: rec.fileName || '', b64: buf.toString('base64') });
      rec.media = mk;
    } else if (buf.length <= MAX_FILE) {
      // 12 Dec: bigger files (teacher PDFs, videos) were kept only in the encrypted run copy, which the server doesn't
      // make, so they were lost. Now they are stored whole, in parts: mk = {mime, name, size, parts}, mk.p0, mk.p1, ...
      const b64 = buf.toString('base64'), n = Math.ceil(b64.length / PART);
      for (let i = 0; i < n; i++) pending.set(`${mk}.p${i}`, { part: i, b64: b64.slice(i * PART, (i + 1) * PART) });
      pending.set(mk, { mime: body.mimetype || '', name: rec.fileName || '', size: buf.length, parts: n });
      rec.media = mk;
    } else rec.mediaTooBig = buf.length;
    // Every photo/file also goes whole into the encrypted copy, whatever its size (5 Dec: the teacher's
    // 'ריכוז בגרויות' PDF, over the database's 1 MB, was lost).
    if (!SERVER && buf.length <= 40_000_000 && !skip.has(rec.chat)) { copyMedia.push({ key: 'media:' + key.slice(4), mime: body.mimetype || '', name: rec.fileName || '', b64: buf.toString('base64') }); copyDirty = true; }
  }
  keepCopy(rec); // again, now with the transcript / media key (the later copy wins when read)
  pending.set(key, rec);
}

// ---------- third copy, outside Cloudflare (his rule 5 Dec 22:13: Claude must ALWAYS be able to read the messages) ----------
// Every message taken in this run also goes into /tmp/wa-copy.enc, uploaded as this run's artifact (kept 3 days). It is
// encrypted with the public key in this repo (AES-256-GCM, key wrapped with RSA-OAEP); only Claude's private key, kept
// outside GitHub, opens it. So this public repo's artifacts show nothing, and the messages survive any database outage.
const copy = [];
const copyMedia = []; // photos/files over 1 MB (the database keeps only up to 1 MB)
let copyDirty = false;
function keepCopy(rec) { if (MODE === 'run' && !SERVER && !skip.has(rec.chat)) { copy.push({ ...rec }); copyDirty = true; } }
function writeCopy() {
  if (!copyDirty) return;
  try {
    const names = {};
    for (const r of copy) if (groups[r.chat]?.name) names[r.chat] = groups[r.chat].name;
    const plain = Buffer.from(JSON.stringify({ at: new Date().toISOString(), names, msgs: copy, media: copyMedia }));
    const k = randomBytes(32), iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', k, iv);
    const d = Buffer.concat([c.update(gzipSync(plain)), c.final()]);
    const wrapped = publicEncrypt({ key: readFileSync(new URL('./wa-copy-public.pem', import.meta.url)), padding: cryptoC.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, k);
    writeFileSync('/tmp/wa-copy.enc', JSON.stringify({ v: 1, k: wrapped.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), d: d.toString('base64') }));
    copyDirty = false;
  } catch (e) { console.log('copy failed: ' + e.message); }
}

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
async function status(extra) {
  await put([{ k: 'status', v: seal({ at: new Date().toISOString(), mode: MODE, chain: process.env.CHAIN === '1', server: SERVER, savedThisRun: saved, ...extra }) }]).catch(() => {});
}

// ---------- backfill: every old school photo/file (his words 12 Dec: "Claude should see every photo ever") ----------
// Claude writes the job 'backfill' = { since: <unix s>, order?: [chat], targets?: [{ chat, id }] }. Then the server reader,
// in every run until the job is done: (1) gets each target first (priority files), (2) walks every school chat back,
// 50 messages a page, until 'since': it asks his phone for that history (fetchMessageHistory) and downloads every
// photo / file / voice note that has no stored copy (an expired one is uploaded again by the phone). Messages missing
// from the database are saved too. Progress lives in 'backfill-status', so a restart goes on where it stopped.
// Every run also sweeps the last 4 days of every school chat for a photo/file that was missed (never miss one again).
let bfStarted = false, bfWait = null;
const bfLog = []; // last asks/answers, shown in 'backfill-status' (the server has no log Claude can read)
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
function bfFeed(m) {
  const w = bfWait;
  if (!w || m.key?.remoteJid !== w.chat || (Number(m.messageTimestamp) || 0) > w.beforeTs) return false;
  w.got.push(m); w.bump();
  return true;
}
function askPage(chat, anchor, count = 50) {
  return new Promise((ok) => {
    const w = { chat, beforeTs: anchor.ts, got: [], timer: null };
    const done = () => { if (bfWait === w) bfWait = null; clearTimeout(w.timer); ok(w.got); };
    w.bump = () => { clearTimeout(w.timer); w.timer = setTimeout(done, 10_000); }; // the phone's answer can come in a few parts
    bfWait = w;
    w.timer = setTimeout(done, 90_000);
    bfLog.push({ at: new Date().toISOString().slice(11, 19), ev: 'ask', chat: chat.slice(-6), id: anchor.id.slice(0, 8), ts: anchor.ts }); bfLog.splice(0, bfLog.length - 15);
    curSock.fetchMessageHistory(count, { remoteJid: chat, id: anchor.id, fromMe: !!anchor.fromMe }, anchor.ts * 1000)
      .catch((e) => { bfLog.push({ ev: 'askfail', e: String(e.message).slice(0, 80) }); done(); });
  });
}
async function bfLoad(chat, st) {
  const msgs = (await list(`msg:${chat}:`, 250)).map((r) => { try { return open(r.v); } catch { return null; } }).filter(Boolean);
  const known = new Set(msgs.map((x) => `msg:${chat}:${x.id}`));
  if (!msgs.length) throw new Error('no messages read'); // database busy: try this chat later, never walk it blind
  // 12 Dec: listing every stored file of a big chat (values included) was too big for the server (it answered dbDown,
  // empty). A message whose file is stored carries its key in 'media', so the messages alone tell what is there.
  const have = new Set(msgs.filter((x) => x.media).map((x) => x.media));
  for (const [id, n] of Object.entries(st.failed || {})) if (n >= 3 && id.startsWith(chat + ':')) have.add('media:' + id); // gave up on it
  for (const x of msgs) if (x.mediaTooBig) have.add(`media:${chat}:${x.id}`); // over 40 MB: only its name is kept
  msgs.sort((x, y) => y.ts - x.ts);
  return { msgs, known, have };
}
async function bfPages(chat, anchor, until, st, data, stopWhen = () => false, count = 50) {
  const ctx = {
    have: data.have, known: data.known,
    ok: (rec) => { data.have.add(`media:${chat}:${rec.id}`); st.got = (st.got || 0) + 1; delete (st.failed || {})[`${chat}:${rec.id}`]; },
    fail: (rec, e) => { st.failed ??= {}; const k = `${chat}:${rec.id}`; st.failed[k] = (st.failed[k] || 0) + 1; st.lastError = String(e?.message || e).slice(0, 120); },
  };
  let pages = 0, empty = 0;
  while (!stop && pages < 300) {
    const got = await askPage(chat, anchor, count);
    if (!got.length) {
      if (++empty >= 2) {
        // 12 Dec: the phone ignored some anchors. Try once more from the stored message just older than the anchor.
        const alt = data.msgs.find((x) => x.ts < anchor.ts && x.id !== anchor.id);
        if (empty === 2 && alt) { anchor = { id: alt.id, fromMe: !!alt.fromMe, ts: alt.ts }; await sleep(5000); continue; }
        return pages ? 'start' : 'silent';
      }
      await sleep(20_000); continue;
    }
    empty = 0; pages++; st.pages = (st.pages || 0) + 1;
    let oldest = anchor;
    for (const m of got) {
      const ts = Number(m.messageTimestamp) || 0;
      if (ts && ts < oldest.ts) oldest = { id: m.key.id, fromMe: !!m.key.fromMe, ts };
      if (ts && ts < until) continue;
      const job = take(m, false, ctx);
      // one download at a time (gentle on the 1 GB server and his phone), at most 3 min each: 12 Dec a re-upload the
      // phone never answered held the whole backfill for 25 min. 13 Dec: a teacher's textbook PDF ("מכניקה ניוטונית
      // כרך א") failed twice on the 3 min limit (big file, slow phone re-upload), so documents and videos get 15 min.
      const big = !!(m.message?.documentMessage || m.message?.documentWithCaptionMessage || m.message?.videoMessage);
      const limit = big ? 900_000 : 180_000;
      if (job) await Promise.race([job, sleep(limit).then(() => { ctx.fail({ id: m.key.id }, new Error(`timeout ${limit / 60_000} min`)); bfLog.push({ ev: 'timeout', id: m.key.id.slice(0, 8) }); })]);
      if (Date.now() - (st.savedAt || 0) > 60_000) { st.savedAt = Date.now(); await bfSave(st); }
      data.known.add(`msg:${chat}:${m.key.id}`);
    }
    await safeFlush().catch(() => {});
    if (oldest === anchor) return 'start';
    anchor = oldest;
    (st.chats[chat] ??= {}).cursor = anchor;
    await bfSave(st);
    if (anchor.ts < until || stopWhen()) return 'done';
    await sleep(3000);
  }
  return stop ? 'stopped' : 'done';
}
async function bfSave(st) { st.at = new Date().toISOString(); st.log = bfLog; await put([{ k: 'backfill-status', v: seal(st) }]).catch(() => {}); }
async function backfill() {
  let job = null, st = null;
  // 12 Dec: a busy database answer was read as "no job, no progress" and the empty progress was saved over the real one.
  // Load until it really answers; save nothing before that.
  // After a restart the database's tunnel address is new and the app learns it only at the next hello (up to 5 min):
  // until then reads come from a partial copy. So the school list is (re)loaded here, and an empty one means "wait".
  for (let i = 0; !st; i++) {
    try {
      let got = false;
      for (const r of await list('school')) if (r.k === 'school') got = setSchool(open(r.v)) || got;
      if (!got) throw new Error('no school list yet');
      const rows = await list('backfill');
      st = { chats: {} };
      for (const r of rows) { if (r.k === 'backfill') job = open(r.v); if (r.k === 'backfill-status') st = { chats: {}, ...open(r.v) }; }
    } catch (e) { if (stop || i > 60) return; await sleep(60_000); }
  }
  const chats = [...new Set([...(job?.order || []), ...keep])].filter((c) => keep.has(c));
  await sweep(chats, st);
  if (job && st.jobAt !== (job.at || '')) st = { chats: {}, jobAt: job.at || '', failed: st.failed || {} }; // a new job starts fresh
  if (job && !st.done) await bfJob(job, chats, st);
  // (4) from now on, every hour: the sweep (a photo/file that came while the reader was away is fetched within the hour)
  // Quiet night (his rule 16 Dec: "no checks 00:00-07:00"): no sweep then; new messages are still saved as they come.
  while (!stop) { await sleep(60 * 60_000); if (!stop && !quietNight()) await sweep(chats, st); }
}
function quietNight() {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', hourCycle: 'h23' }).format(new Date())) < 7;
}
async function sweep(chats, st) {
  // (1) the last 4 days of every school chat
  const recent = Math.floor(Date.now() / 1000) - 4 * 86400;
  for (const chat of chats) {
    if (stop) return;
    const data = await bfLoad(chat, st).catch(() => null);
    if (!data) continue;
    const miss = () => data.msgs.filter((x) => x.ts >= recent && MEDIA_TYPES.has(x.type) && !data.have.has(`media:${chat}:${x.id}`));
    if (!data.msgs.length || !miss().length) continue;
    const top = data.msgs[0];
    console.log(`sweep: ${miss().length} missed file(s) in a school chat`);
    await bfPages(chat, { id: top.id, fromMe: !!top.fromMe, ts: top.ts }, recent, st, data, () => !miss().length);
  }
  st.sweptAt = new Date().toISOString();
  await bfSave(st);
}
async function bfJob(job, chats, st) {
  bfLog.push({ at: new Date().toISOString().slice(11, 19), ev: 'job' }); await bfSave(st);
  // (2) priority targets: ask for the few messages just before the message that came after each target
  for (const t of job.targets || []) {
    if (stop) return;
    const data = await bfLoad(t.chat, st).catch(() => null);
    if (!data) continue;
    if (data.have.has(`media:${t.chat}:${t.id}`)) continue;
    const i = data.msgs.findIndex((x) => x.id === t.id);
    const after = i > 0 ? data.msgs[i - 1] : data.msgs[0];
    if (!after) continue;
    const tgtTs = i >= 0 ? data.msgs[i].ts : 0;
    await bfPages(t.chat, { id: after.id, fromMe: !!after.fromMe, ts: after.ts }, tgtTs, st, data, () => data.have.has(`media:${t.chat}:${t.id}`), 20);
    console.log('backfill target ' + (data.have.has(`media:${t.chat}:${t.id}`) ? 'saved' : 'not saved yet'));
  }
  bfLog.push({ at: new Date().toISOString().slice(11, 19), ev: 'walk' }); await bfSave(st);
  // (3) the whole walk, chat by chat
  let tries = 0, silentRow = 0;
  const queue = [...chats];
  for (const chat of queue) {
    if (stop) return;
    const c = (st.chats[chat] ??= {});
    if (c.done) continue;
    let data = null;
    for (let i = 0; i < 5 && !data; i++) data = await bfLoad(chat, st).catch(async (e) => { if (/no messages/.test(e.message)) return { msgs: [] }; bfLog.push({ at: new Date().toISOString().slice(11, 19), ev: 'loadfail', chat: chat.slice(-6), e: String(e.message).slice(0, 60) }); await bfSave(st); await sleep(60_000); return null; });
    if (!data) { queue.push(chat); if (++tries > 40) return; continue; }
    const top = data.msgs[0];
    if (!top) { c.done = 'no messages'; continue; }
    const from = c.cursor || { id: top.id, fromMe: !!top.fromMe, ts: top.ts };
    const r = await bfPages(chat, from, job.since || 0, st, data);
    if (r === 'silent') {
      // the phone didn't answer for this chat: go on with the others, come back to it at the end (rest 20 min only
      // when every chat left in the queue was silent in a row)
      c.silent = (c.silent || 0) + 1; st.note = 'phone did not answer ' + new Date().toISOString(); await bfSave(st);
      silentRow++;
      if (++tries > 40) return;
      if (silentRow >= chats.filter((ch) => !st.chats[ch]?.done).length) { silentRow = 0; await sleep(20 * 60_000); }
      queue.push(chat); continue;
    }
    silentRow = 0;
    if (r !== 'stopped') { c.done = r; await bfSave(st); }
  }
  if (chats.length && chats.every((ch) => st.chats[ch]?.done)) { st.done = true; console.log('backfill done'); }
  await bfSave(st);
}

// ---------- pairing code -> commit status (only Claude reads it; the code is useless to anyone else) ----------
async function postCode(code) {
  if (SERVER) { await put([{ k: 'pairing', v: seal({ code, at: new Date().toISOString() }) }]).catch(() => {}); console.log('Pairing code saved for Claude'); return; }
  const repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA, gh = process.env.GITHUB_TOKEN;
  const r = await fetch(`https://api.github.com/repos/${repo}/statuses/${sha}`, {
    method: 'POST', headers: { authorization: `Bearer ${gh}`, accept: 'application/vnd.github+json' },
    body: JSON.stringify({ state: 'pending', context: 'pairing-code', description: code }),
  });
  console.log('Pairing code posted: ' + r.status);
}

// ---------- main ----------
let localOk = false;
if (SERVER && MODE === 'run') {
  mkdirSync(DIR, { recursive: true });
  try { const c = JSON.parse(readFileSync(DIR + '/creds.json', 'utf8')); localOk = !!(c && c.registered && c.noiseKey); } catch {}
}
const had = MODE === 'pair' ? false : localOk ? true : await loadState();
if (SERVER && MODE === 'run' && !had && process.env.PHONE) { console.log('No session anywhere: run this server once with MODE=pair.'); }
if (MODE === 'run' && !had) { console.log('Not linked yet. Run with MODE=pair first.'); await status({ linked: false, reason: 'no session saved' }).catch(() => {}); process.exit(0); }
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
if (MODE === 'run' && !state.creds.registered) { console.log('Not linked yet. Run with MODE=pair first.'); await status({ linked: false, reason: 'session has no sign-in data' }).catch(() => {}); process.exit(0); }
const started = Date.now();
// Use WhatsApp Web's current version: an old one makes linking fail ("Couldn't link device").
const { version } = await fetchLatestWaWebVersion({}).catch(() => ({ version: undefined }));
console.log('WhatsApp Web version: ' + (version ? version.join('.') : 'default'));
let stop = false, loggedOut = false, everOpen = false, codeAsked = 0;
// Heartbeat (audit 13 Dec): on the server the status was written only at connect and at run end, so a reader that
// stayed up but lost WhatsApp looked fine for hours. While connected it now refreshes status every 5 min; the app's
// guard calls the reader stopped when a server status is over 20 min old.
let isOpen = false, lastBeat = Date.now();
let lastMarkRead = 0;
// REFETCH='chat|anchorId|anchorTsMs|targetId' (one run only): asks the phone for the messages just before anchorId,
// then downloads targetId's file again (WhatsApp re-uploads it if the old link expired) into the encrypted copy.
// 6 Dec: the teacher's 'ריכוז בגרויות' PDF came before files over 1 MB were kept.
const [rfChat, rfAnchor, rfTs, rfTarget] = String(process.env.REFETCH || '').split('|');
let rfAsked = false, rfDone = false;
async function refetchFile(m, sock) {
  if (rfDone || m.key?.id !== rfTarget) return;
  rfDone = true;
  try {
    const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
    let msg = m.message || {}; if (msg.documentWithCaptionMessage) msg = msg.documentWithCaptionMessage.message || {};
    const body = msg.documentMessage || msg.imageMessage || {};
    copyMedia.push({ key: `media:${rfChat}:${rfTarget}`, mime: body.mimetype || '', name: body.fileName || '', b64: buf.toString('base64') });
    copyDirty = true; writeCopy();
    console.log('Refetch: file saved to the encrypted copy (' + buf.length + ' bytes)');
  } catch (e) { rfDone = false; console.log('Refetch download failed: ' + e.message); }
}

let curSock = null;
function connect() {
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
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    if (MODE === 'pair' && u.qr && !state.creds.registered && Date.now() - codeAsked > 150_000) {
      codeAsked = Date.now();
      const code = await sock.requestPairingCode(String(process.env.PHONE || '').replace(/\D/g, ''));
      await postCode(code.match(/.{1,4}/g).join('-'));
    }
    if (u.connection === 'open') {
      everOpen = true; isOpen = true; lastBeat = Date.now();
      console.log('Connected');
      if (SERVER && MODE === 'run') { wakeHello(); startCal(); } // once per start: tells Claude the server is up and the wake path works
      try {
        const all = await sock.groupFetchAllParticipating();
        for (const [jid, g] of Object.entries(all)) {
          const ps = g.participants || [];
          // admins (usually the teacher / class staff) help Claude tell a teacher from a classmate
          groups[jid] = { name: g.subject, kind: 'group', size: ps.length, admins: ps.filter((p) => p.admin).map((p) => p.id) };
          // link each member's ids (lid <-> phone) so a name known under one id shows for the other; else show the number
          for (const p of ps) {
            const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean);
            const pn = ids.find((x) => x.endsWith('@s.whatsapp.net'));
            const name = ids.map((x) => people[x]).find(Boolean) || (pn ? pn.replace(/@.*/, '').replace(/^972/, '0') : '');
            for (const x of ids) if (!people[x] || /^[0-9+]+$/.test(people[x])) person(x, name);
          }
        }
        groupsDirty = true;
      } catch {}
      await saveState().catch((e) => console.log('save session failed: ' + e.message));
      if (MODE === 'run' && rfChat && !rfAsked) {
        rfAsked = true;
        await sock.fetchMessageHistory(15, { remoteJid: rfChat, id: rfAnchor, fromMe: false }, Number(rfTs)).then(() => console.log('Refetch: asked the phone')).catch((e) => console.log('Refetch ask failed: ' + e.message));
      }
      await status({ linked: true, chats: Object.keys(groups).length, lists: Object.values(labels).filter((l) => !l.deleted).map((l) => l.name) });
      if (SERVER && MODE === 'run' && !bfStarted) { bfStarted = true; setTimeout(() => backfill().catch((e) => console.log('backfill stopped: ' + e.message)), 6 * 60_000); }
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      console.log('Closed: ' + code);
      isOpen = false;
      if (code === DisconnectReason.loggedOut) { loggedOut = true; stop = true; return; }
      if (!stop) setTimeout(connect, 3000);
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
    bfLog.push({ at: new Date().toISOString().slice(11, 19), ev: 'history', syncType, n: (messages || []).length, chats: new Set((messages || []).map((x) => x.key?.remoteJid)).size }); bfLog.splice(0, bfLog.length - 15);
    contactNames(contacts || []);
    for (const c of chats || []) if (c.id && c.name && !groups[c.id]?.name) { groups[c.id] = { ...groups[c.id], name: c.name, kind: isJidGroup(c.id) ? 'group' : 'dm' }; groupsDirty = true; }
    for (const m of messages || []) { if (!bfFeed(m)) take(m); if (rfTarget) refetchFile(m, sock); }
  });
  sock.ev.on('chats.update', (ups) => { for (const c of ups) if (c.unreadCount === 0) seenChat(c.id); });
  // An edit can also arrive as an update of the original message (same id scheme as above, so it is saved once).
  sock.ev.on('messages.update', (ups) => { for (const u of ups) { const em = u.update?.message; if (u.key && (em?.editedMessage || em?.protocolMessage?.editedMessage)) { try { take({ key: u.key, message: em, messageTimestamp: Math.floor(Date.now() / 1000) }, true); } catch (e) { console.log('edit update: ' + e.message); } } } });
  sock.ev.on('messages.update', (ups) => { for (const u of ups) if ((u.update?.status ?? 0) >= 4 && othersIds.has(u.key?.id)) seenChat(othersIds.get(u.key.id)); });
  sock.ev.on('message-receipt.update', (ups) => { for (const u of ups) if (u.receipt?.readTimestamp && othersIds.has(u.key?.id)) seenChat(othersIds.get(u.key.id)); });
  sock.ev.on('messages.upsert', ({ messages, type }) => { for (const m of messages) { if (type === 'notify' || !bfFeed(m)) take(m, type === 'notify'); if (rfTarget) refetchFile(m, sock); } });
  return sock;
}
let sock = connect();

const deadline = started + (MODE === 'pair' ? 25 * 60_000 : RUN_MS); // pairing stays on longer so the whole history arrives
while (!stop && Date.now() < deadline) {
  await new Promise((ok) => setTimeout(ok, 20_000));
  if (SERVER && MODE === 'run' && isOpen && Date.now() - lastBeat > 5 * 60_000) {
    lastBeat = Date.now();
    await status({ linked: true, chats: Object.keys(groups).length, lists: Object.values(labels).filter((l) => !l.deleted).map((l) => l.name) });
  }
  writeCopy();
  await safeFlush().catch((e) => console.log('save messages failed: ' + e.message));
  if (SERVER && MODE === 'run' && isOpen && Date.now() - lastMarkRead > 60_000) { lastMarkRead = Date.now(); await markReadDone(curSock).catch((e) => console.log('mark read: ' + e.message)); }
  if (everOpen && Date.now() - lastStateSave > 120_000) { lastStateSave = Date.now(); await saveState().catch((e) => console.log('save session failed: ' + e.message)); }
}
stop = true;
await Promise.race([Promise.all([...inMedia]), new Promise((ok) => setTimeout(ok, 120_000))]);
writeCopy();
await safeFlush().catch((e) => console.log('save messages failed: ' + e.message));
if (loggedOut) {
  console.log('WhatsApp logged this device out. Pair again.');
  await put([], Array.from({ length: storedChunks }, (_, i) => 'state:' + i)).catch(() => {});
  await status({ linked: false, reason: 'logged out' });
  process.exit(1);
}
if (everOpen) await saveState().catch((e) => console.log('save session failed: ' + e.message));
await status({ linked: !!state.creds.registered && everOpen, chats: Object.keys(groups).length, lists: Object.values(labels).filter((l) => !l.deleted).map((l) => l.name) });
console.log(`Done. Saved ${saved} items. Linked: ${!!state.creds.registered}`);
try { sock.end(undefined); } catch {}
// Start the next run right away so the reader is (almost) always connected. The 30-minute schedule restarts the chain if it breaks.
if (MODE === 'run' && everOpen && process.env.CHAIN === '1') {
  const r = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/read.yml/dispatches`, {
    method: 'POST', headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' },
    body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME || 'main', inputs: { mode: 'run' } }),
  }).catch((e) => ({ status: e.message }));
  console.log('Next run: ' + r.status);
}
process.exit(everOpen ? 0 : 1);
