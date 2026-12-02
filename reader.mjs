// Read-only WhatsApp reader for Rafael's class groups. Runs on GitHub Actions as a linked device
// (like WhatsApp Web). It never sends messages, never marks anything as read and never shows "online".
// Everything it keeps (the linked-device session and the group messages) is encrypted with WA_KEY
// before it leaves the runner, and stored in the school tracker app's database (/api/wa/*).
// Nothing about messages or groups is ever printed, because this repo's logs may be public.
//
// MODE=pair  PHONE=972...  -> asks WhatsApp for an 8-letter pairing code and posts it as this commit's status
// MODE=run                 -> stays connected for RUN_MINUTES, saving new group messages every 20 s
import makeWASocket, { Browsers, DisconnectReason, useMultiFileAuthState, isJidGroup } from '@whiskeysockets/baileys';
import pino from 'pino';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { execSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';

const BASE = process.env.APP_URL || 'https://school-tracker-efi.pages.dev';
const TOKEN = process.env.WA_TOKEN?.trim();
const KEY = Buffer.from(process.env.WA_KEY?.trim() || '', 'base64');
const MODE = process.env.MODE || 'run';
const RUN_MS = (Number(process.env.RUN_MINUTES) || 20) * 60_000;
const DIR = '/tmp/wa-auth';
if (!TOKEN || KEY.length !== 32) { console.log('Missing WA_TOKEN / WA_KEY secrets'); process.exit(1); }

// ---------- encryption + storage ----------
const seal = (obj) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([c.update(gzipSync(Buffer.from(JSON.stringify(obj)))), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};
const open = (v) => {
  const b = Buffer.from(v, 'base64');
  const d = createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(gunzipSync(Buffer.concat([d.update(b.subarray(28)), d.final()])).toString('utf8'));
};
async function api(path, init = {}) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(BASE + path, { ...init, headers: { 'x-wa-token': TOKEN, 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(path.split('?')[0] + ' ' + r.status);
      return await r.json();
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
    }
  }
}
const put = (items, del = []) => api('/api/wa/put', { method: 'POST', body: JSON.stringify({ items, del }) });
async function list(prefix) {
  const out = [];
  let since = 0, after = '';
  for (;;) {
    const j = await api(`/api/wa/list?prefix=${encodeURIComponent(prefix)}&since=${since}&after=${encodeURIComponent(after)}&limit=1000`);
    out.push(...j.rows);
    if (!j.more) return out;
    since = j.rows.at(-1).at; after = j.rows.at(-1).k;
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
let lastTar = null, storedChunks = 0;
async function saveState() {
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
const groups = {};
let groupsDirty = false;
const pending = new Map();
const TYPES = { conversation: 'text', extendedTextMessage: 'text', imageMessage: 'image', videoMessage: 'video', documentMessage: 'document', documentWithCaptionMessage: 'document', audioMessage: 'audio', stickerMessage: 'sticker', pollCreationMessage: 'poll', pollCreationMessageV3: 'poll', locationMessage: 'location', contactMessage: 'contact' };
function take(m) {
  const chat = m.key?.remoteJid;
  if (!chat || !isJidGroup(chat) || !m.message) return;
  let msg = m.message;
  if (msg.ephemeralMessage) msg = msg.ephemeralMessage.message;
  if (msg.viewOnceMessage) msg = msg.viewOnceMessage.message;
  if (msg.documentWithCaptionMessage) msg = { documentMessage: msg.documentWithCaptionMessage.message?.documentMessage };
  if (msg.editedMessage) msg = msg.editedMessage.message?.protocolMessage?.editedMessage ?? msg;
  const kind = Object.keys(msg).find((k) => TYPES[k]);
  if (!kind) return;
  const body = msg[kind] ?? {};
  const text = typeof body === 'string' ? body : body.text || body.caption || body.name || '';
  const ctx = body.contextInfo;
  const quoted = ctx?.quotedMessage ? (ctx.quotedMessage.conversation || ctx.quotedMessage.extendedTextMessage?.text || ctx.quotedMessage.imageMessage?.caption || '') : '';
  const rec = {
    id: m.key.id, chat, chatName: groups[chat]?.name || '', from: m.pushName || '', fromMe: !!m.key.fromMe,
    ts: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000), type: TYPES[kind], text,
    fileName: body.fileName || '', quoted, poll: kind.startsWith('poll') ? (body.options || []).map((o) => o.optionName) : undefined,
  };
  pending.set(`msg:${chat}:${m.key.id}`, rec);
}
let saved = 0;
async function flush() {
  const items = [...pending].slice(0, 200).map(([k, v]) => ({ k, v: seal(v) }));
  if (groupsDirty) { items.push({ k: 'groups', v: seal(groups) }); groupsDirty = false; }
  if (!items.length) return;
  await put(items);
  for (const it of items) pending.delete(it.k);
  saved += items.length;
  if (pending.size) await flush();
}
async function status(extra) {
  await put([{ k: 'status', v: seal({ at: new Date().toISOString(), mode: MODE, savedThisRun: saved, ...extra }) }]).catch(() => {});
}

// ---------- pairing code -> commit status (only Claude reads it; the code is useless to anyone else) ----------
async function postCode(code) {
  const repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA, gh = process.env.GITHUB_TOKEN;
  const r = await fetch(`https://api.github.com/repos/${repo}/statuses/${sha}`, {
    method: 'POST', headers: { authorization: `Bearer ${gh}`, accept: 'application/vnd.github+json' },
    body: JSON.stringify({ state: 'pending', context: 'pairing-code', description: code }),
  });
  console.log('Pairing code posted: ' + r.status);
}

// ---------- main ----------
const had = await loadState();
if (MODE === 'run' && !had) { console.log('Not linked yet. Run with MODE=pair first.'); process.exit(0); }
if (MODE === 'pair') { rmSync(DIR, { recursive: true, force: true }); mkdirSync(DIR, { recursive: true }); }

const { state, saveCreds } = await useMultiFileAuthState(DIR);
if (MODE === 'run' && !state.creds.registered) { console.log('Not linked yet. Run with MODE=pair first.'); process.exit(0); }
const started = Date.now();
let stop = false, loggedOut = false, everOpen = false, codeAsked = false;

function connect() {
  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Desktop'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    printQRInTerminal: false,
    generateHighQualityLinkPreview: false,
    shouldIgnoreJid: (jid) => !isJidGroup(jid),
    getMessage: async () => undefined,
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    if (MODE === 'pair' && u.qr && !codeAsked && !state.creds.registered) {
      codeAsked = true;
      const code = await sock.requestPairingCode(String(process.env.PHONE || '').replace(/\D/g, ''));
      await postCode(code.match(/.{1,4}/g).join('-'));
    }
    if (u.connection === 'open') {
      everOpen = true;
      console.log('Connected');
      try {
        const all = await sock.groupFetchAllParticipating();
        for (const [jid, g] of Object.entries(all)) groups[jid] = { name: g.subject, size: g.participants?.length || 0 };
        groupsDirty = true;
      } catch {}
      await saveState().catch((e) => console.log('save session failed: ' + e.message));
      await status({ linked: true, groups: Object.keys(groups).length });
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      console.log('Closed: ' + code);
      if (code === DisconnectReason.loggedOut) { loggedOut = true; stop = true; return; }
      if (!stop) setTimeout(connect, 3000);
    }
  });
  sock.ev.on('groups.update', (ups) => { for (const g of ups) if (g.id && g.subject) { groups[g.id] = { ...groups[g.id], name: g.subject }; groupsDirty = true; } });
  sock.ev.on('messaging-history.set', ({ chats, messages }) => {
    for (const c of chats || []) if (isJidGroup(c.id) && c.name && !groups[c.id]) { groups[c.id] = { name: c.name }; groupsDirty = true; }
    for (const m of messages || []) take(m);
  });
  sock.ev.on('messages.upsert', ({ messages }) => { for (const m of messages) take(m); });
  return sock;
}
let sock = connect();

const deadline = started + (MODE === 'pair' ? 10 * 60_000 : RUN_MS);
while (!stop && Date.now() < deadline) {
  await new Promise((ok) => setTimeout(ok, 20_000));
  if (MODE === 'pair' && everOpen && state.creds.registered && Date.now() - started > 4 * 60_000) break; // let the first history sync land
  await flush().catch((e) => console.log('save messages failed: ' + e.message));
  if (everOpen) await saveState().catch((e) => console.log('save session failed: ' + e.message));
}
stop = true;
await flush().catch((e) => console.log('save messages failed: ' + e.message));
if (loggedOut) {
  console.log('WhatsApp logged this device out. Pair again.');
  await put([], Array.from({ length: storedChunks }, (_, i) => 'state:' + i)).catch(() => {});
  await status({ linked: false, reason: 'logged out' });
  process.exit(1);
}
if (everOpen) await saveState().catch((e) => console.log('save session failed: ' + e.message));
await status({ linked: !!state.creds.registered && everOpen });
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
