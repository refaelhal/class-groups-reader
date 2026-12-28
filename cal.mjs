// Apple Calendar writer on the server (16 Dec, his "Yes" in the school-tracker channel to the calendar step).
// Claude judges school messages in the channel and posts calendar changes as a comment on the never-merging
// pull request refaelhal/school-tracker #293 (marker <!-- school-cal v1 --> + a JSON block). This server checks that
// pull request every 5 s (cheap: GitHub answers 304 when nothing is new, which doesn't count), makes the change in iCloud with his app
// password (from the locked vault), and answers with a result comment (<!-- school-cal-done v1 -->), which wakes Claude.
// Only his school calendars can be touched (21 Dec: a third one, "פעולות - פנימיה / בית ספר", for trips and school events;
// 22 Dec: "School" renamed "מטלות בית ספר", plus "מטלות בית ספר - הושלמו" for finished items). Repeating events are never changed. Values are never logged.
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { vaultSecrets, vaultAdd, vaultSet } from './vault.mjs';
import { track, outboxAdd, inboxCopy, ack, pending, outboxCount } from './ledger.mjs';
import { makeReminders } from './rem.mjs';

const REPO = process.env.WAKE_REPO || 'refaelhal/school-tracker';
const PR = Number(process.env.WAKE_PR || 293);
const OWNER = REPO.split('/')[0];
// 21 Dec (his ask in the school-tracker channel): third calendar for school and dorm events (trips, activities).
const EVENTS_CAL = 'פעולות - פנימיה / בית ספר';
// 22 Dec (his ask in the school-tracker channel): "School" is renamed "מטלות בית ספר" (darker green), and finished items
// move to a new calendar "מטלות בית ספר - הושלמו". Each calendar is a group of names, so an old name still finds it.
const TASKS_CAL = 'מטלות בית ספר', DONE_CAL = 'מטלות בית ספר - הושלמו';
const NAMES = [[TASKS_CAL, 'School'], [DONE_CAL], ['שיעורים בבית ספר'], [EVENTS_CAL]];
const ALLOWED = NAMES.flat();
// Names are compared loosely (spaces, dash and slash kinds, Hebrew geresh/gershayim), so a typed name finds the iCloud one.
const calKey = (s) => String(s || '').normalize('NFC').replace(/[\s\u200e\u200f\-\u2010-\u2015\/\\|]+/g, '').replace(/[״“”"]/g, '"').replace(/[׳’']/g, "'").toLowerCase();
export const calGroup = (name) => NAMES.find((g) => g.some((a) => calKey(a) === calKey(name))) || null;
const STATE = (process.env.WA_DIR || '/tmp') + '/cal-seen.json';
const IN = '<!-- school-cal v1 -->';
const OUT = '<!-- school-cal-done v1 -->';
const BOX = '<!-- school-vault-box v1 -->';      // a locked secret from school-tracker's wa-vault workflow
const BOX_DONE = '<!-- school-vault-done v1 -->'; // our answer: names only

// ---------- time (his times are Israel local, written to iCloud as UTC) ----------
const il = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const ilText = (d) => il.format(d).replace(',', '');
function ilToUtc(s) { // "2026-12-17 10:30" (Israel) -> Date
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) throw new Error('bad time "' + s + '" (use YYYY-MM-DD HH:MM, Israel time)');
  const want = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(ilText(new Date(t)));
    t += want - Date.UTC(+p[1], +p[2] - 1, +p[3], +p[4], +p[5]);
  }
  return new Date(t);
}
const utc = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const dayRange = (date) => { const a = ilToUtc(date + ' 00:00'); return [a, new Date(a.getTime() + 86400_000)]; };

// ---------- iCalendar text ----------
const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const unesc = (s) => String(s ?? '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
function fold(line) { // 75-octet lines, never splitting a character
  const out = []; let cur = ''; let n = 0;
  for (const ch of line) { const b = Buffer.byteLength(ch); if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; n = 0; } cur += ch; n += b; }
  out.push(cur);
  return out.join('\r\n ');
}
const unfold = (s) => s.replace(/\r?\n[ \t]/g, '');
const norm = (s) => String(s || '').replace(/[״“”]/g, '"').replace(/[׳’]/g, "'").replace(/\s+/g, ' ').trim();
const prop = (ev, k) => { const l = ev.split(/\r?\n/).find((x) => x.startsWith(k + ':') || x.startsWith(k + ';')); return l == null ? null : { line: l, value: l.slice(l.indexOf(':') + 1) }; };
function setProp(ev, k, line) { // replace (or add before END) one property line
  const lines = ev.split(/\r?\n/).filter((x) => x !== '');
  const i = lines.findIndex((x) => x.startsWith(k + ':') || x.startsWith(k + ';'));
  if (line == null) { if (i >= 0) lines.splice(i, 1); }
  else if (i >= 0) lines[i] = line; else lines.push(line);
  return lines.join('\r\n');
}
function readWhen(p) {
  if (!p) return null;
  const v = p.value.trim();
  if (/VALUE=DATE(?!-)/.test(p.line) || /^\d{8}$/.test(v)) return v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6, 8);
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return v;
  if (m[7]) return ilText(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])));
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`; // floating / TZID time (his calendars use Israel time)
}

// ---------- CalDAV ----------
let cals = null, auth = '', homeUrl = '', colors = {};
async function dav(url, method, { depth, body, headers = {} } = {}) {
  const r = await fetch(url, { method, headers: { authorization: auth, ...(depth != null ? { depth: String(depth) } : {}), ...headers }, body, signal: AbortSignal.timeout(30_000) });
  if (r.status === 401) throw new Error('iCloud refused the email or app password (401)');
  return r;
}
const tag = (xml, name) => [...xml.matchAll(new RegExp(`<(?:[A-Za-z0-9]+:)?${name}[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?${name}>`, 'g'))].map((m) => m[1]);
const hrefOf = (xml) => tag(xml, 'href')[0]?.trim();
const xmlDecode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#13;/g, '').replace(/&#x0*D;/gi, '').replace(/&amp;/g, '&');
async function calendars() {
  if (cals) return cals;
  const root = 'https://caldav.icloud.com/';
  const P = '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>';
  const x1 = await (await dav(root, 'PROPFIND', { depth: 0, body: P + '<d:current-user-principal/></d:prop></d:propfind>', headers: { 'content-type': 'application/xml' } })).text();
  const principal = new URL(hrefOf(tag(x1, 'current-user-principal')[0]), root).toString();
  const x2 = await (await dav(principal, 'PROPFIND', { depth: 0, body: P + '<c:calendar-home-set/></d:prop></d:propfind>', headers: { 'content-type': 'application/xml' } })).text();
  const home = new URL(hrefOf(tag(x2, 'calendar-home-set')[0]), principal).toString();
  const x3 = await (await dav(home, 'PROPFIND', { depth: 1, body: '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:prop><d:displayname/><d:resourcetype/><a:calendar-color/></d:prop></d:propfind>', headers: { 'content-type': 'application/xml' } })).text();
  homeUrl = home; cals = {}; colors = {};
  for (const r of tag(x3, 'response')) if (/calendar/.test(tag(r, 'resourcetype')[0] || '')) {
    const n = xmlDecode((tag(r, 'displayname')[0] || '').trim());
    cals[n] = new URL(hrefOf(r), home).toString();
    colors[n] = (tag(r, 'calendar-color')[0] || '').trim();
  }
  return cals;
}
async function calFind(name) { // [iCloud name, url] of a school calendar, by any of its names (null if it isn't there)
  const g = calGroup(name);
  if (!g) throw new Error(`calendar "${name}" is not one of the school calendars (${ALLOWED.join(' | ')})`);
  for (let pass = 0; pass < 2; pass++) {
    const all = await calendars();
    for (const want of [name, ...g]) { const hit = Object.entries(all).find(([k]) => calKey(k) === calKey(want)); if (hit) return hit; }
    cals = null; // maybe renamed or made since the last look
  }
  return null;
}
async function calUrl(name) {
  const hit = await calFind(name);
  if (!hit) throw new Error(`calendar "${name}" not found in iCloud`);
  return hit[1];
}
async function eventsOn(name, date, to) { // raw events of one Israel day (or date..to) in one calendar: [{href, etag, ics, ev}]
  const url = await calUrl(name);
  const a = dayRange(date)[0], b = dayRange(to || date)[1];
  const q = `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${utc(a)}" end="${utc(b)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  const r = await dav(url, 'REPORT', { depth: 1, body: q, headers: { 'content-type': 'application/xml; charset=utf-8' } });
  if (r.status !== 207 && !r.ok) throw new Error('iCloud search failed (' + r.status + ')');
  const out = [];
  for (const resp of tag(await r.text(), 'response')) {
    const data = tag(resp, 'calendar-data')[0];
    if (!data) continue;
    const ics = unfold(xmlDecode(data.trim().replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, ''))).trim(); // iCloud wraps it in CDATA
    const ev = ics.split('BEGIN:VEVENT')[1]?.split('END:VEVENT')[0] || '';
    out.push({ href: new URL(hrefOf(resp), url).toString(), etag: (tag(resp, 'getetag')[0] || '').trim().replace(/&quot;/g, '"'), ics, ev });
  }
  return out;
}
const summary = (e) => unesc(prop(e.ev, 'SUMMARY')?.value || '');
function describe(e, full) {
  return { title: summary(e), start: readWhen(prop(e.ev, 'DTSTART')), end: readWhen(prop(e.ev, 'DTEND')), uid: prop(e.ev, 'UID')?.value || '',
    repeats: !!prop(e.ev, 'RRULE') || /RECURRENCE-ID/.test(e.ev) || (e.ics.match(/BEGIN:VEVENT/g) || []).length > 1,
    notes: prop(e.ev, 'X-SCHOOL-SECRET') ? '(private, not shown)' : unesc(prop(e.ev, 'DESCRIPTION')?.value || '').slice(0, full ? 20000 : 400), extra: e.ev.split(/\r?\n/).map((l) => l.split(/[;:]/)[0]).filter((k) => k.startsWith('X-')),
    attachments: (e.ev.match(/^ATTACH[;:]/gm) || []).length, files: attachNames(e.ev) };
}
function attachNames(ev) {
  return ev.split(/\r?\n/).filter((l) => /^ATTACH[;:]/.test(l)).map((l) => {
    const params = l.slice(0, l.search(/:(?=[^"]*("[^"]*"[^"]*)*$)/));
    const v = (/(?:FILENAME|X-APPLE-FILENAME)=("?)([^";:]+)\1/i.exec(params) || [])[2] || '';
    try { return decodeURIComponent(v); } catch { return v; }
  });
}
// 17 Dec (his "attach the file to the event"): a school file from WhatsApp becomes a real attachment of the event
// (iCloud managed attachment, the same kind the math event's files are), then the event is read again to check it.
const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/msword': 'doc', 'application/vnd.ms-powerpoint': 'ppt', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx' };
function dispositions(name, mime) {
  const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name || '') || [])[1] || EXT[(mime || '').split(';')[0]] || 'bin';
  const base = String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/["\\\/\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 100) || 'file';
  const ascii = base.replace(/[^A-Za-z0-9._ (),-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[- ]+|[- ]+$/g, '') || 'file';
  const out = [];
  // 17 Dec: the raw-UTF-8 form was accepted by iCloud but stored garbled (a Hebrew name became Ã—...), so it is no longer sent
  if (!/^[ -~]*$/.test(base)) out.push(`attachment; filename*=UTF-8''${encodeURIComponent(base + '.' + ext)}`);
  out.push(`attachment; filename="${ascii}.${ext}"`);
  return out;
}
let hooks = {};
const msgRef = (k) => { const m = /^msg:(.+@[a-z.]+):([^:]+)$/.exec(String(k || '')); if (!m) throw new Error('bad message key "' + k + '" (use msg:<chat>:<id>)'); return { chat: m[1], id: m[2] }; };
async function attachMsgs(href, list) {
  if (!hooks.getFile) throw new Error('the WhatsApp reader is not connected to the calendar yet');
  const out = [];
  for (const a of list) {
    const { chat, id } = msgRef(a.msg);
    const f = await hooks.getFile(chat, id, a);
    const name = a.name || f.name || 'file';
    const g0 = await dav(href, 'GET');
    const before = attachNames(unfold(await g0.text()));
    if (before.includes(name) || before.includes(name.replace(/\.[A-Za-z0-9]{1,5}$/, ''))) { out.push({ name, already: true }); continue; }
    if (f.buf.length > 19_000_000) throw new Error(`"${name}" is ${Math.round(f.buf.length / 1e6)} MB, over iCloud's limit for one event`);
    let r = null, err = '';
    for (const disp of dispositions(name, f.mime)) {
      try { r = await dav(href + '?action=attachment-add', 'POST', { body: f.buf, headers: { 'content-type': (f.mime || 'application/octet-stream').split(';')[0], 'content-disposition': disp } }); } catch (e) { err = e.message; r = null; continue; }
      if (r.ok) break;
      err = r.status + ' ' + (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
    }
    if (!r?.ok) throw new Error(`iCloud refused the file "${name}" (${err})`);
    out.push({ name, bytes: f.buf.length, source: f.source });
  }
  const g = await dav(href, 'GET');
  const names = attachNames(unfold(await g.text()));
  return { added: out, files: names };
}
// 17 Dec 14:30 (his "change the names of the files so I know by them"): rename an event's file. The bytes are read
// back from iCloud, added again under the new name, and the old copy is taken off the event.
async function fileBytes(params, value) {
  if (/VALUE=BINARY|ENCODING=BASE64/i.test(params)) return Buffer.from(value, 'base64');
  if (!/^https:\/\//.test(value)) throw new Error('not a file link');
  const host = new URL(value).hostname;
  const r = await fetch(value, { headers: /(^|\.)icloud\.com$/.test(host) ? { authorization: auth } : {}, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error('download refused (' + r.status + ')');
  return Buffer.from(await r.arrayBuffer());
}
const attachLines = (ics) => unfold(ics).split(/\r?\n/).filter((l) => /^ATTACH[;:]/.test(l));
async function renameFiles(href, list) {
  // 17 Dec: iCloud keeps a Hebrew name sent in the upload header only as "UTF-8''..." or garbled, so the name is
  // changed in the event itself: the file's FILENAME is rewritten and the event saved, the file stays where it is.
  const out = [];
  for (const { from, to } of list) {
    const g = await dav(href, 'GET');
    const et = g.headers.get('etag');
    const lines = unfold(await g.text()).split(/\r?\n/);
    const k = lines.findIndex((l) => /^ATTACH[;:]/.test(l) && attachNames(l)[0] === from);
    if (k < 0) { out.push({ from, error: 'no file with that name' }); continue; }
    const old = lines[k];
    const i = old.search(/:(?=[^"]*("[^"]*"[^"]*)*$)/);
    let params = old.slice(0, i);
    const safe = String(to).replace(/["\\\r\n;:]+/g, ' ').trim();
    if (/;(?:X-APPLE-)?FILENAME=/i.test(params)) params = params.replace(/;((?:X-APPLE-)?FILENAME)=("[^"]*"|[^;:]*)/gi, (_m, key) => `;${key}="${safe}"`);
    else params += `;FILENAME="${safe}"`;
    lines[k] = params + old.slice(i);
    const p = await dav(href, 'PUT', { body: lines.filter(Boolean).map(fold).join('\r\n') + '\r\n', headers: { 'content-type': 'text/calendar; charset=utf-8', ...(et ? { 'if-match': et } : {}) } });
    if (!p.ok) { out.push({ from, to, error: 'iCloud refused the change (' + p.status + ')' }); continue; }
    const g2 = await dav(href, 'GET');
    const now = attachNames(unfold(await g2.text()));
    out.push(now.includes(safe) ? { from, to: safe } : { from, to: safe, error: 'iCloud put the old name back' });
  }
  const g = await dav(href, 'GET');
  return { renamed: out, files: attachNames(unfold(await g.text())) };
}
// 17 Dec (his "go over all the tests and find what's needed in the groups"): read the school messages the old database
// kept (saved until the morning of 17 Dec), filtered by chat, time and words. Read-only; values are never logged.
async function readMsgs(o) {
  if (!hooks.rows) throw new Error('message history is not available');
  const sc = hooks.school();
  const chats = (o.chats && o.chats.length) ? o.chats : sc.keep;
  const t = (x, end) => x ? ilToUtc(/^\d{4}-\d{2}-\d{2}$/.test(x) ? x + (end ? ' 23:59' : ' 00:00') : x).getTime() / 1000 : null;
  const since = t(o.since), until = t(o.until, true);
  const words = (o.q || []).map(norm).filter(Boolean);
  const all = [];
  for (const chat of chats) {
    if (!sc.keep.includes(chat)) continue;
    for (const r of await hooks.rows(`msg:${chat}:`)) {
      let m; try { m = JSON.parse(r.v); } catch { continue; }
      if (!m || (since && m.ts < since) || (until && m.ts > until)) continue;
      if (o.fromMe === false && m.fromMe) continue;
      const hay = norm([m.text, m.fileName, m.docText, m.transcript, m.quoted].filter(Boolean).join(' '));
      if (words.length && !words.some((w) => hay.includes(w))) continue;
      if (o.types && !o.types.includes(m.type)) continue;
      all.push({ chat, m });
    }
  }
  all.sort((a, b) => a.m.ts - b.m.ts);
  const max = o.max || 500, doc = o.doc ?? 300, budget = o.budget || 38000;
  const out = []; let used = 0, i = o.offset || 0;
  for (; i < all.length; i++) {
    const { chat, m } = all[i];
    const x = { k: `msg:${chat}:${m.id}`, c: (sc.names[chat] || '').slice(0, 30), t: ilText(new Date(m.ts * 1000)), f: m.fromMe ? 'me' : (m.from || ''), ty: m.type,
      x: String(m.text || '').slice(0, max) };
    if (o.authors && m.author) x.a = m.author;
    if (m.fileName) x.fn = m.fileName;
    if (m.media) x.file = 1;
    if (m.mediaTooBig) x.big = 1;
    if (m.quoted) x.q = String(m.quoted).slice(0, 120);
    if (doc && m.docText) x.d = String(m.docText).slice(0, doc);
    if (doc && m.transcript) x.tr = String(m.transcript).slice(0, doc);
    const n = JSON.stringify(x).length;
    if (used + n > budget && out.length) break;
    used += n; out.push(x);
  }
  return { total: all.length, from: o.offset || 0, count: out.length, next: i < all.length ? i : null, msgs: out };
}
// 17 Dec (his "check the group and the calendar for the files"): read-only, returns the text of an event's attached files.
function fileText(buf, name) {
  const f = '/tmp/cal-att-' + randomUUID();
  writeFileSync(f, buf);
  return new Promise((ok) => {
    const p = spawn('python3', ['doctext.py', f, name || ''], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, DOC_FULL: '1' } });
    let out = ''; p.stdout.on('data', (d) => { out += d; });
    const t = setTimeout(() => { p.kill(); }, 90_000);
    p.on('close', () => { clearTimeout(t); rmSync(f, { force: true }); ok(out.trim()); });
    p.on('error', () => { clearTimeout(t); rmSync(f, { force: true }); ok(''); });
  });
}
async function attachTexts(ev) {
  const out = [];
  for (const line of ev.split(/\r?\n/).filter((l) => /^ATTACH[;:]/.test(l))) {
    const i = line.search(/:(?=[^"]*("[^"]*"[^"]*)*$)/);
    const params = line.slice(0, i), value = line.slice(i + 1).trim();
    const name = (/(?:FILENAME|X-APPLE-FILENAME)=("?)([^";:]+)\1/i.exec(params) || [])[2] || '';
    try {
      let buf;
      if (/VALUE=BINARY|ENCODING=BASE64/i.test(params)) buf = Buffer.from(value, 'base64');
      else if (/^https:\/\//.test(value)) {
        const host = new URL(value).hostname;
        const r = await fetch(value, { headers: /(^|\.)icloud\.com$/.test(host) ? { authorization: auth } : {}, signal: AbortSignal.timeout(60_000) });
        if (!r.ok) { out.push({ name, host, error: 'download refused (' + r.status + ')' }); continue; }
        buf = Buffer.from(await r.arrayBuffer());
      } else { out.push({ name, error: 'not a file link' }); continue; }
      out.push({ name, bytes: buf.length, text: (await fileText(buf, name)).slice(0, 25000) });
    } catch (e) { out.push({ name, error: e.message }); }
  }
  return out;
}
// 20 Dec (his "show me the exact page"): return a school file's bytes, base64 in chunks, so the agent can
// render the original page itself. Sources: a WhatsApp message file (msg) or an event attachment
// (calendar+date+title/uid+name). Chunk by byte offset; caller reassembles. Read-only.
async function attachBuf(ev, name) {
  for (const line of ev.split(/\r?\n/).filter((l) => /^ATTACH[;:]/.test(l))) {
    const i = line.search(/:(?=[^"]*("[^"]*"[^"]*)*$)/);
    const params = line.slice(0, i), value = line.slice(i + 1).trim();
    const n = (/(?:FILENAME|X-APPLE-FILENAME)=("?)([^";:]+)\1/i.exec(params) || [])[2] || '';
    let dec = n; try { dec = decodeURIComponent(n); } catch {}
    if (name && dec !== name && n !== name) continue;
    return { name: dec || name || 'file', buf: await fileBytes(params, value) };
  }
  throw new Error('no attachment "' + (name || '') + '" on that event');
}
async function fileBin(o) {
  let f;
  if (o.msg) { const { chat, id } = msgRef(o.msg); f = await hooks.getFile(chat, id, o); }
  else if (o.calendar && o.date) { const e = await findOne(o); f = await attachBuf(e.ev, o.name); f.mime = ''; f.source = 'calendar'; }
  else throw new Error('filebin needs msg, or calendar+date+title+name');
  const total = f.buf.length, offset = Math.max(0, o.offset || 0);
  const budget = Math.min(Math.max(1000, o.budget || 30000), 45000); // base64 chars; GitHub comment limit
  const bytes = Math.floor(budget / 4) * 3;
  const slice = f.buf.subarray(offset, offset + bytes);
  return { name: f.name, mime: f.mime || '', source: f.source || '', bytes: total, offset, next: offset + slice.length < total ? offset + slice.length : null, b64: slice.toString('base64') };
}
async function findOne(o) {
  const list = (await eventsOn(o.calendar, o.date)).filter((e) => (o.uid ? prop(e.ev, 'UID')?.value === o.uid : norm(summary(e)) === norm(o.title)));
  if (!list.length) throw new Error(`no event "${o.title || o.uid}" on ${o.date} in ${o.calendar}`);
  if (list.length > 1) throw new Error(`${list.length} events match "${o.title}" on ${o.date}: give its uid`);
  return list[0];
}
function times(ev, start, end) {
  if (start != null) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(start)) { ev = setProp(ev, 'DTSTART', 'DTSTART;VALUE=DATE:' + start.replace(/-/g, '')); }
    else ev = setProp(ev, 'DTSTART', 'DTSTART:' + utc(ilToUtc(start)));
  }
  if (end != null) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(end)) ev = setProp(ev, 'DTEND', 'DTEND;VALUE=DATE:' + end.replace(/-/g, ''));
    else ev = setProp(ev, 'DTEND', 'DTEND:' + utc(ilToUtc(end)));
    ev = setProp(ev, 'DURATION', null);
  }
  return ev;
}
const wrap = (ev) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//wa-reader//school//EN', 'BEGIN:VEVENT', ...ev.split(/\r?\n/).filter(Boolean).map(fold), 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');

// ---------- 22 Dec: the tasks calendar, its color, and the finished-tasks calendar ----------
// His ask: "School" a darker green and named "מטלות בית ספר"; a new calendar for everything finished, and every
// item that has passed (or that he says is done) moved there. Only the school calendars' own names are accepted.
const COLOR_RE = /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/;
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const colorProp = (c) => `<a:calendar-color${/^#/.test(c) ? ' symbolic-color="custom"' : ''}>${xmlEsc(c.length === 7 ? c + 'FF' : c)}</a:calendar-color>`;
async function calInfo() {
  cals = null; await calendars();
  return NAMES.map((g) => { const hit = Object.keys(cals).find((k) => g.some((a) => calKey(a) === calKey(k))); return { names: g, found: hit || null, color: hit ? colors[hit] : null }; });
}
async function calSet(o) { // {calendar, name?, color?}
  const hit = await calFind(o.calendar);
  if (!hit) throw new Error(`calendar "${o.calendar}" not found in iCloud`);
  if (o.name != null && calGroup(o.name) !== calGroup(o.calendar)) throw new Error(`"${o.name}" is not a name of that calendar (${calGroup(o.calendar).join(' | ')})`);
  if (o.color != null && !COLOR_RE.test(o.color)) throw new Error('color must look like #1B5E20');
  const props = (o.name != null ? `<d:displayname>${xmlEsc(o.name)}</d:displayname>` : '') + (o.color != null ? colorProp(o.color) : '');
  if (!props) throw new Error('calset needs name or color');
  const r = await dav(hit[1], 'PROPPATCH', { body: `<d:propertyupdate xmlns:d="DAV:" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop>${props}</d:prop></d:set></d:propertyupdate>`, headers: { 'content-type': 'application/xml; charset=utf-8' } });
  const txt = await r.text().catch(() => '');
  if (!(r.status === 207 || r.ok) || /HTTP\/1\.1 (4|5)\d\d/.test(txt)) throw new Error('iCloud refused the change (' + r.status + '): ' + txt.replace(/\s+/g, ' ').slice(0, 300));
  const after = await calInfo();
  return { was: hit[0], calendars: after };
}
async function mkCal(o) { // {name, color?}
  if (!calGroup(o.name)) throw new Error(`"${o.name}" is not one of the school calendars`);
  if (o.color != null && !COLOR_RE.test(o.color)) throw new Error('color must look like #8E8E93');
  const have = await calFind(o.name);
  if (have) return { exists: have[0], calendars: await calInfo() };
  const url = homeUrl + randomUUID().toUpperCase() + '/';
  const body = `<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop><d:displayname>${xmlEsc(o.name)}</d:displayname>${o.color ? colorProp(o.color) : ''}<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`;
  const r = await dav(url, 'MKCALENDAR', { body, headers: { 'content-type': 'application/xml; charset=utf-8' } });
  if (!r.ok) throw new Error('iCloud refused the new calendar (' + r.status + '): ' + (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300));
  return { made: o.name, calendars: await calInfo() };
}
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
async function moveEvent(e, toName) { // the whole event, files included, into another school calendar; the original goes only once the copy is checked
  const d = describe(e);
  if (d.repeats) throw new Error(`"${d.title}" is a repeating event: not moved`);
  const dest = await calUrl(toName);
  if (e.href.startsWith(dest)) return { title: d.title, how: 'already there', files: d.files };
  let target = dest + e.href.split('/').filter(Boolean).pop();
  // 22 Dec: WebDAV MOVE was tried first, but iCloud then rebuilt the files from its own store: names went back to the
  // first upload's and files shared with another event were dropped. So an event is always copied file by file.
  // copy without the files, add each file again from its bytes under its own name, check, then delete the original
  const lines = e.ics.split(/\r?\n/).filter(Boolean);
  const att = lines.filter((l) => /^ATTACH[;:]/.test(l));
  let body = lines.filter((l) => !/^ATTACH[;:]/.test(l)).map(fold).join('\r\n') + '\r\n';
  let p = await dav(target, 'PUT', { body, headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } });
  if (p.status === 412) { // iCloud allows one UID per account, and the original still holds it until the copy is checked
    const uid = (prop(e.ev, 'UID')?.value || 'event').replace(/~m[0-9a-z]+$/, '') + '~m' + Date.now().toString(36);
    body = body.replace(/^UID:.*$/m, 'UID:' + uid);
    target = dest + encodeURIComponent(uid.replace(/[@~]/g, '-')) + '.ics';
    p = await dav(target, 'PUT', { body, headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } });
  }
  if (!p.ok) throw new Error(`"${d.title}": iCloud refused the copy (${p.status}): ` + (await p.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200));
  const want = [];
  try {
    for (const line of att) {
      const i = line.search(/:(?=[^"]*("[^"]*"[^"]*)*$)/);
      const params = line.slice(0, i), value = line.slice(i + 1).trim();
      const name = (attachNames(line)[0] || 'file').replace(/^UTF-8''/i, ''); // an old upload's leftover prefix goes too
      const buf = await fileBytes(params, value);
      const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1] || '';
      const mime = (/FMTTYPE=([^;:]+)/i.exec(params) || [])[1] || MIME[ext.toLowerCase()] || 'application/octet-stream';
      let ok = false, err = '';
      for (const disp of dispositions(name, mime)) {
        const r = await dav(target + '?action=attachment-add', 'POST', { body: buf, headers: { 'content-type': mime, 'content-disposition': disp } });
        if (r.ok) { ok = true; break; }
        err = String(r.status);
      }
      if (!ok) throw new Error(`file "${name}" (${err})`);
      want.push(name);
    }
    // the upload header can't carry a Hebrew name cleanly, so put each file's own name back
    const g = await dav(target, 'GET');
    const now = attachNames(unfold(await g.text()));
    const fixes = now.map((n, k) => ({ from: n, to: want[k] })).filter((x) => x.to && x.from !== x.to);
    if (fixes.length) await renameFiles(target, fixes);
    const g2 = await dav(target, 'GET');
    const files = attachNames(unfold(await g2.text()));
    if (files.length !== att.length) throw new Error(`copy has ${files.length} of ${att.length} files`);
    const del = await dav(e.href, 'DELETE', { headers: e.etag ? { 'if-match': e.etag } : {} });
    if (!del.ok && del.status !== 404) throw new Error('iCloud refused to delete the original (' + del.status + '); the copy stays too');
    return { title: d.title, how: 'copy', files, uid: (/^UID:(.*)$/m.exec(body) || [])[1]?.trim() || d.uid };
  } catch (err) {
    await dav(target, 'DELETE').catch(() => {}); // undo the half copy; the original was not touched
    throw new Error(`"${d.title}" not moved: ${err.message}`);
  }
}
const endOf = (e) => { // the moment an event ends (all-day: the start of its end date, Israel time)
  const s = readWhen(prop(e.ev, 'DTEND')) || readWhen(prop(e.ev, 'DTSTART')) || '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return ilToUtc(s + ' 00:00').getTime() + (prop(e.ev, 'DTEND') ? 0 : 86400_000);
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s) ? ilToUtc(s).getTime() : NaN;
};
async function sweep(o = {}) { // move every event of the tasks calendar that ended by `before` (default now) to the finished calendar
  if (!(await calFind(DONE_CAL))) throw new Error(`calendar "${DONE_CAL}" not found in iCloud`);
  const before = o.before ? ilToUtc(o.before).getTime() : Date.now();
  const from = o.from || '2025-08-01';
  const list = (await eventsOn(TASKS_CAL, from, ilDate(new Date(before)))).filter((e) => endOf(e) <= before);
  const max = Math.min(o.max || 25, 60);
  const moved = [], failed = [], skipped = [];
  for (const e of list) {
    if (describe(e).repeats) { skipped.push(summary(e)); continue; }
    if (moved.length + failed.length >= max) break;
    if (o.dry) { moved.push({ title: summary(e), end: readWhen(prop(e.ev, 'DTEND')) }); continue; }
    try { moved.push(await moveEvent(e, DONE_CAL)); } catch (err) { failed.push(err.message); }
  }
  return { due: list.length, moved: moved.length, failed, skipped, left: Math.max(0, list.length - skipped.length - moved.length - failed.length), items: moved };
}

// 28 Dec (his ask): the "בית ספר" list of the iPhone's Reminders app, kept with the same iCloud access (rem.mjs).
export const remHelpers = { dav, home: async () => { await calendars(); return homeUrl; }, ilToUtc, ilText, utc, esc, unesc, fold, unfold, tag, hrefOf, xmlDecode, xmlEsc, readWhen };
const reminders = makeReminders(remHelpers, {
  config: () => { const s = vaultSecrets(); return s.REM_URL && s.REM_PASS && /^https:\/\//.test(s.REM_URL) ? { url: s.REM_URL, user: s.REM_USER || 'school', pass: s.REM_PASS } : null; },
  savePass: vaultSet,
  note: async (pass) => { // for him alone: an event in his own calendar. X-SCHOOL-SECRET keeps its text out of every answer here.
    const uid = 'school-wa-' + randomUUID(), day = ilDate(), next = addDays(day, 1);
    const ev = times([`UID:${uid}`, `DTSTAMP:${utc(new Date())}`, 'X-SCHOOL-SECRET:1', 'SUMMARY:' + esc('סיסמה לרשימת התזכורות "בית ספר"'), 'DESCRIPTION:' + esc(pass)].join('\r\n'), day, next);
    const r = await dav((await calUrl(EVENTS_CAL)) + uid + '.ics', 'PUT', { body: wrap(ev), headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } });
    if (!r.ok) throw new Error('iCloud refused the password event (' + r.status + ')');
    return { calendar: EVENTS_CAL, date: day, uid };
  },
});

async function run(o) {
  if (reminders.has(o.op)) return reminders.run(o);
  if (o.op === 'find') {
    if (o.title || o.uid) { const e = await findOne(o); return o.files ? { ...describe(e, o.full), fileTexts: await attachTexts(e.ev) } : describe(e, o.full); }
    return { events: (await eventsOn(o.calendar, o.date, o.to)).map((e) => ({ ...describe(e, o.full), ...(o.to ? { date: readWhen(prop(e.ev, 'DTSTART'))?.slice(0, 10) } : {}) })) };
  }
  if (o.op === 'calinfo') return { calendars: await calInfo() };
  if (o.op === 'calset') return calSet(o);
  if (o.op === 'mkcal') return mkCal(o);
  if (o.op === 'move') { const e = await findOne(o); return { moved: await moveEvent(e, o.to), from: o.calendar, to: o.to }; }
  if (o.op === 'sweep') return sweep(o);
  if (o.op === 'chats') { const sc = hooks.school ? hooks.school() : { keep: [], names: {} }; return { chats: sc.keep.map((j) => ({ jid: j, name: sc.names[j] })) }; }
  if (o.op === 'msgs') return readMsgs(o);
  if (o.op === 'relink') { // 21 Dec: start a 20-minute pairing window (the device is logged out by him on his phone, never here)
    if (!hooks.relink) throw new Error('relink is not available');
    return hooks.relink({ phone: o.phone });
  }
  if (o.op === 'ack') return ack(o.upTo); // 27 Dec: the watcher handled every #293 comment up to this id
  if (o.op === 'allchats') return { groups: hooks.allGroups ? hooks.allGroups() : [] }; // 27 Dec: every group of his, names only (no messages)
  if (o.op === 'keepadd') { if (!hooks.keepAdd) throw new Error('not available'); return await hooks.keepAdd(o.jid); } // only a group he named
  if (o.op === 'pending') return { pending: pending(), outbox: outboxCount() };
  if (o.op === 'log') return { log: hooks.log ? hooks.log(o) : [] }; // 27 Dec: the reader's own recent log lines (never message text)
  if (o.op === 'wakeme') { // 24 Dec: test the wake. 27 Dec: delayMin [n, ...] posts the same test comment n minutes later (max 120)
    const later = [].concat(o.delayMin || []).map(Number).filter((n) => n > 0 && n <= 120).slice(0, 5);
    if (o.inbox) { // 27 Dec: the same test on the wake inbox pull request
      const test = (n) => inboxCopy('<!-- school-wa v1 test -->\nTest, not a school message: ' + String(o.tag || 'op').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 40) + (n ? ', posted after ' + n + ' min' : ''));
      for (const n of later) setTimeout(() => test(n), n * 60_000).unref?.();
      return later.length ? { scheduled: later, inbox: true } : { inbox: await test(0) };
    }
    for (const n of later) setTimeout(() => wakeNow('test-' + String(o.tag || 'op') + '-after-' + n + 'm').catch((e) => console.log('[wake] ' + e.message)), n * 60_000).unref?.();
    if (later.length) return { scheduled: later };
    return { wake: await wakeNow('test-' + String(o.tag || 'op')) };
  }
  if (o.op === 'selfnotify') { // 23 Dec (his yes): teacher messages also go to his own "message yourself" chat
    if (!hooks.selfNotify) throw new Error('self notes are not available');
    return { selfnotify: await hooks.selfNotify(o) };
  }
  if (o.op === 'status') { // 21 Dec: counts only (never names or text): is WhatsApp delivering live, and why a school message is dropped
    if (!hooks.status) throw new Error('status is not available');
    const st = await hooks.status(); const ago = (t) => (t ? Math.round((st.now - t) / 1000) + 's ago' : 'never');
    return { status: { ...st, unanswered: pending(), outbox: outboxCount(), lastUpsert: ago(st.lastUpsertAt), lastSchool: ago(st.lastSchoolAt), lastSchoolLive: ago(st.lastSchoolLiveAt), lastHistory: ago(st.lastHistoryAt), lastGroup: ago(st.lastGroupAt), lastGroupLive: ago(st.lastGroupLiveAt), lastDm: ago(st.lastDmAt), lastOpen: ago(st.lastOpenAt), lastClose: ago(st.lastCloseAt), lastBeatAgo: ago(st.lastBeat), up: ago(st.startedAt) } };
  }
  if (o.op === 'file') { // the full text of one school file (read-only)
    const { chat, id } = msgRef(o.msg);
    const f = await hooks.getFile(chat, id, o);
    return { name: f.name, mime: f.mime, bytes: f.buf.length, source: f.source, text: (await fileText(f.buf, f.name)).slice(o.offset || 0, (o.offset || 0) + (o.budget || 40000)) };
  }
  if (o.op === 'filebin') return fileBin(o);
  if (o.op === 'transcribe') { // 21 Dec (his "voice notes"): the transcript of one school voice note or video, made again on demand (read-only)
    if (!hooks.transcribe) throw new Error('transcription is not available');
    const { chat, id } = msgRef(o.msg);
    const f = await hooks.getFile(chat, id, o);
    const text = await Promise.race([hooks.transcribe(f.buf), new Promise((_, no) => setTimeout(() => no(new Error('transcription took over 5 min')), 300_000))]);
    if (!text) throw new Error('the voice note could not be transcribed' + (hooks.transcribeError && hooks.transcribeError() ? ': ' + hooks.transcribeError() : ' (no words heard)'));
    return { name: f.name || '', mime: f.mime || '', bytes: f.buf.length, source: f.source || '', transcript: text };
  }
  if (o.op === 'add') {
    if (!o.title || !o.start) throw new Error('add needs title and start');
    const uid = 'school-wa-' + randomUUID();
    const allDay = /^\d{4}-\d{2}-\d{2}$/.test(o.start);
    let ev = [`UID:${uid}`, `DTSTAMP:${utc(new Date())}`, fold('SUMMARY:' + esc(o.title)), 'X-SCHOOL-WA:1'].join('\r\n');
    if (o.notes) ev += '\r\nDESCRIPTION:' + esc(o.notes);
    ev = times(ev, o.start, o.end || (allDay ? null : null));
    if (!o.end && allDay) { const d = new Date(o.start + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); ev = setProp(ev, 'DTEND', 'DTEND;VALUE=DATE:' + d.toISOString().slice(0, 10).replace(/-/g, '')); }
    const url = (await calUrl(o.calendar)) + uid + '.ics';
    const r = await dav(url, 'PUT', { body: wrap(ev), headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } });
    if (!r.ok) throw new Error('iCloud refused the new event (' + r.status + ')');
    return { added: o.title, calendar: o.calendar, start: o.start, end: o.end || '', uid };
  }
  if (o.op === 'edit' || o.op === 'delete') {
    const e = await findOne(o);
    const d = describe(e);
    if (d.repeats) throw new Error(`"${d.title}" is a repeating event: not changed`);
    if (o.op === 'delete') {
      const r = await dav(e.href, 'DELETE', { headers: e.etag ? { 'if-match': e.etag } : {} });
      if (!r.ok && r.status !== 404) throw new Error('iCloud refused the delete (' + r.status + ')');
      return { deleted: d.title, calendar: o.calendar, was: d.start + ' - ' + d.end };
    }
    const s = o.set || {};
    let ev = e.ev;
    if (s.title != null) ev = setProp(ev, 'SUMMARY', fold('SUMMARY:' + esc(s.title)));
    if (s.notes != null) ev = setProp(ev, 'DESCRIPTION', s.notes === '' ? null : fold('DESCRIPTION:' + esc(s.notes)));
    ev = times(ev, s.start, s.end);
    let copied = 0;
    let removed = 0;
    const seen = new Set();
    if ((s.detach && s.detach.length) || s.detachGarbled || s.dedupe) { // 17 Dec: take a wrong file off an event (e.g. one whose name came out garbled)
      const want = new Set((s.detach || []).map(String));
      ev = ev.split(/\r?\n/).filter((l) => {
        if (!/^ATTACH[;:]/.test(l)) return true;
        const n = attachNames(l)[0] || '';
        const drop = want.has(n) || (s.detachGarbled && /[\u0080-\u00ff]/.test(n)) || (s.dedupe && seen.has(n));
        seen.add(n);
        if (drop) removed++;
        return !drop;
      }).join('\r\n');
    }
    if (s.attachFrom) { // 17 Dec (his "merge the math test and the assignment ... and all the files"): copy another event's files onto this one
      const src = await findOne({ calendar: o.calendar, ...s.attachFrom });
      const have = new Set(ev.split(/\r?\n/).filter((l) => /^ATTACH[;:]/.test(l)));
      const add = src.ev.split(/\r?\n/).filter((l) => /^ATTACH[;:]/.test(l) && !have.has(l));
      if (add.length) { ev = ev.trimEnd() + '\r\n' + add.join('\r\n'); copied = add.length; }
    }
    ev = setProp(ev, 'DTSTAMP', 'DTSTAMP:' + utc(new Date()));
    ev = setProp(ev, 'LAST-MODIFIED', 'LAST-MODIFIED:' + utc(new Date()));
    const seq = Number(prop(ev, 'SEQUENCE')?.value || 0) + 1;
    ev = setProp(ev, 'SEQUENCE', 'SEQUENCE:' + seq);
    const ok = (l) => /^[A-Za-z0-9-]+[;:]/.test(l); // keep only real iCalendar lines around the event
    const head = e.ics.split('BEGIN:VEVENT')[0].trim().split(/\r?\n/).filter((l) => ok(l) && l !== 'BEGIN:VCALENDAR');
    const tail = e.ics.split('END:VEVENT').slice(1).join('END:VEVENT').trim().split(/\r?\n/).filter((l) => ok(l) && l !== 'END:VCALENDAR');
    const body = ['BEGIN:VCALENDAR', ...head.map(fold), 'BEGIN:VEVENT', ...ev.split(/\r?\n/).filter(Boolean).map(fold), 'END:VEVENT', ...tail.map(fold), 'END:VCALENDAR', ''].join('\r\n');
    const r = await dav(e.href, 'PUT', { body, headers: { 'content-type': 'text/calendar; charset=utf-8', ...(e.etag ? { 'if-match': e.etag } : {}) } });
    if (!r.ok) throw new Error('iCloud refused the change (' + r.status + '): ' + (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200));
    const after = describe({ ev, ics: body });
    const ren = s.rename && s.rename.length ? await renameFiles(e.href, s.rename) : null;
    const att = s.attachMsg && s.attachMsg.length ? await attachMsgs(e.href, s.attachMsg) : null;
    return { edited: d.title, calendar: o.calendar, before: d.start + ' - ' + d.end, after: after.start + ' - ' + after.end, title: after.title,
      attachments: att ? att.files.length : after.attachments, files: att ? att.files : after.files, ...(att ? { attached: att.added } : {}), ...(s.attachFrom ? { copiedFiles: copied } : {}), ...((s.detach || s.detachGarbled || s.dedupe) ? { removedFiles: removed } : {}), ...(ren ? { renamed: ren.renamed, files: att ? att.files : ren.files } : {}) };
  }
  throw new Error('unknown op "' + o.op + '"');
}


// ---------- the gray lessons calendar (16 Dec 21:56, his "only Claude Duet, GitHub and Oracle") ----------
// Took over from the old Cloudflare app: keeps "שיעורים בבית ספר" filled from his weekly timetable to the end of the school year.
// Each date is filled ONCE: a date that already has any event there is left alone, and a date once filled is never
// written again. So a change Claude makes for one day (a test, a cancelled lesson, a day off) always stays.
const LES = 'שיעורים בבית ספר', LES_SUFFIX = '@school-tracker-lessons';
// 16 Dec 22:42, his "Yes": fill through the end of the school year (high schools break for summer on Mon 21.06.2027).
const LES_END = process.env.LES_END || '2027-06-20';
const LES_PER_RUN = 30; // dates per run, so iCloud is never flooded; the next run follows 2 minutes later until done
// Official school breaks of 2026-27 for high schools (no lessons): Purim, Passover, Independence Day, Lag BaOmer, Shavuot.
const LES_OFF = [['2027-03-23', '2027-03-24'], ['2027-04-13', '2027-04-28'], ['2027-05-12', '2027-05-12'], ['2027-05-25', '2027-05-25'], ['2027-06-10', '2027-06-12']];
const offDay = (d) => LES_OFF.some(([a, b]) => d >= a && d <= b);
const LES_STATE = (process.env.WA_DIR || '/tmp') + '/lessons-filled.json';
const L = (title, start, end) => ({ title, start, end });
const G = 'שיעור גמרא', EN = 'שיעור אנגלית', PH = 'שיעור פיזיקה', MA = 'שיעור מתמטיקה', LA = 'שיעור לשון', HI = 'שיעור היסטוריה',
  LI = 'שיעור ספרות', TA = 'שיעור תנ״ך', PE = 'שיעור חינוך גופני', MY = 'שיעור מסילת ישרים';
export const TIMETABLE = [ // index = day of week, 0 = Sunday (same as the old app's school.ts)
  [L(G, '09:45', '10:35'), L(EN, '10:40', '12:00'), L(PH, '12:10', '13:40'), L(PH, '14:30', '15:15'), L(HI, '15:30', '17:00')],
  [L(G, '08:45', '10:15'), L('סדר לימוד', '10:30', '11:15'), L(MA, '11:15', '12:55'), L(PE, '12:55', '13:40'), L(LA, '14:30', '15:15'), L(HI, '15:30', '17:00'), L('שעת מחנך', '17:15', '18:00')],
  [L(G, '08:45', '10:15'), L(EN, '10:30', '12:00'), L(MA, '12:10', '13:40'), L(PH, '14:30', '17:00')],
  [L(G, '08:45', '09:30'), L('שיעור כללי', '09:30', '10:15'), L(MA, '10:30', '12:00'), L(PE, '12:10', '12:55'), L(LI, '12:55', '13:40'), L(LI, '14:30', '15:15'), L(LA, '15:30', '17:00'), L('שיעור חינוך', '17:15', '18:00')],
  [L(G, '08:45', '10:15'), L(MY, '10:30', '11:15'), L(TA, '11:15', '12:55'), L(LA, '12:55', '13:40'), L(TA, '14:30', '16:15')],
  [L('שיעור גמרא (זום)', '09:15', '10:00')], // his Friday Zoom class (16 Dec)
  [],
];
const ilDate = (t = new Date()) => ilText(t).slice(0, 10);
const addDays = (date, n) => new Date(Date.parse(date + 'T12:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
export function lessonsFor(date) {
  return (TIMETABLE[new Date(date + 'T12:00:00Z').getUTCDay()] || []).map((l) => ({
    uid: `les-${date}-${l.start.replace(':', '')}${LES_SUFFIX}`, title: l.title, start: date + ' ' + l.start, end: date + ' ' + l.end,
  }));
}
async function fillLessons() {
  let filled = [];
  try { filled = JSON.parse(readFileSync(LES_STATE, 'utf8')).dates || []; } catch {}
  const today = ilDate();
  filled = filled.filter((d) => d >= addDays(today, -7));
  let wrote = 0, done = 0;
  for (let date = today; date <= LES_END; date = addDays(date, 1)) {
    if (filled.includes(date)) continue;
    if (done++ >= LES_PER_RUN) return true; // more to do
    const want = offDay(date) ? [] : lessonsFor(date);
    if (want.length && !(await eventsOn(LES, date)).length) {
      const base = await calUrl(LES);
      for (const l of want) {
        let ev = [`UID:${l.uid}`, `DTSTAMP:${utc(new Date())}`, fold('SUMMARY:' + esc(l.title)), 'TRANSP:OPAQUE'].join('\r\n');
        ev = times(ev, l.start, l.end);
        const r = await dav(base + encodeURIComponent(l.uid.replace(/@/g, '-')) + '.ics', 'PUT', { body: wrap(ev), headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } });
        if (!r.ok && r.status !== 412) throw new Error(`lessons ${date}: iCloud refused (${r.status})`);
        wrote++;
      }
    }
    filled.push(date);
    writeFileSync(LES_STATE, JSON.stringify({ dates: filled }));
  }
  if (wrote) console.log(`[cal] lessons: wrote ${wrote}`);
  return false;
}
let lessonsAt = 0, sweepAt = 0;
// 22 Dec (his ask): from now on, an item of "מטלות בית ספר" moves to "מטלות בית ספר - הושלמו" once it has passed.
async function autoSweep() {
  if (!(await calFind(DONE_CAL))) return;
  const r = await sweep({ max: 20 });
  if (r.moved || r.failed.length) {
    console.log(`[cal] sweep: moved ${r.moved}, failed ${r.failed.length}`);
    await answer(`auto sweep (passed items to "${DONE_CAL}")\n\`\`\`json\n${JSON.stringify({ moved: r.items.map((m) => m.title), failed: r.failed, left: r.left }, null, 1)}\n\`\`\``);
  }
  if (r.left) sweepAt = Date.now() - 3600_000 + 120_000; // the rest 2 minutes later
}

// ---------- the pull request inbox ----------
let token = '', etag = '', lastId = 0, since = '';
const gh = (path, init = {}) => fetch('https://api.github.com/repos/' + REPO + path, { ...init, headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'wa-reader', 'content-type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(20_000) });
// 27 Dec: an alert, pairing code or relink note waits on the unanswered list until the watcher acks it; any answer
// GitHub does not take is kept in the outbox and sent later instead of being lost (ledger.mjs).
const ALERT = /<!-- school-wa v1 (alert|pairing|relink) -->/;
async function answer(text) {
  const body = OUT + '\n' + text, kind = ALERT.test(text) ? 'alert' : '';
  for (let i = 0; i < 3; i++) {
    try {
      const r = await gh(`/issues/${PR}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
      if (r.ok) { if (kind) { const id = (await r.json()).id; track(id, kind); await inboxCopy(body, id, token); } return; }
      console.log('[cal] answer: GitHub answered ' + r.status);
      if (r.status === 401 || r.status === 404) break;
    } catch (e) { console.log('[cal] answer post failed: ' + e.message); }
    await new Promise((ok) => setTimeout(ok, 2000 * 2 ** i));
  }
  outboxAdd(PR, body, kind);
}
/** Post a school-cal-done diagnostic (e.g. a rejected muse-mail request) so Muse can see it on PR #293. */
export async function postDone(text) { refreshAuth(); await answer(text); } // alerts also wake the thread (wake-on-comment.yml)
// 24 Dec (his "a teacher sends a message, it wakes you at once, you do it and tell me"): comments written under his own
// account never wake the Claude thread that watches PR #293, but a comment by github-actions[bot] does (about 2 s after
// it is posted). This server's key can't start workflows, so for each new teacher/staff message it posts a short
// "school-wa v1 wake" comment, and school-tracker's wake-on-comment.yml answers it with one bot comment (no message
// text). Alerts, pairing codes and relink notes start that workflow by themselves. Each wake costs about a minute of
// the repo's free Actions minutes, so messages within 15 s share one wake, and at most 40 wakes an hour go out.
const wakeLog = [];
let wakeTags = [], wakeTimer = null;
export async function wakeNow(tag) {
  refreshAuth();
  if (!token) throw new Error('no GitHub key on the server');
  const now = Date.now();
  while (wakeLog.length && now - wakeLog[0] > 3600_000) wakeLog.shift();
  if (wakeLog.length >= 40) throw new Error('40 wakes this hour, left for the hourly check');
  const ref = String(tag || 'wake').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 60) || 'wake';
  wakeLog.push(now);
  await answer('<!-- school-wa v1 wake --> ' + ref);
  console.log('[wake] posted (' + ref + ')');
  return { posted: true, ref };
}
export function queueWake(tag) {
  wakeTags.push(tag);
  if (wakeTimer) return;
  wakeTimer = setTimeout(() => {
    const tags = wakeTags; wakeTags = []; wakeTimer = null;
    wakeNow(tags.length + 'x-' + tags[0]).catch((e) => console.log('[wake] ' + e.message));
  }, 15_000);
  wakeTimer.unref?.();
}
const save = () => writeFileSync(STATE, JSON.stringify({ lastId, since }));

function refreshAuth() {
  const s = vaultSecrets();
  token = (s.WAKE_GH_TOKEN || '').trim();
  const email = (s.ICLOUD_EMAIL || '').trim(), pass = (s.ICLOUD_APP_PASSWORD || '').trim();
  auth = email && pass ? 'Basic ' + Buffer.from(email + ':' + pass).toString('base64') : '';
  return !!auth;
}
// Run one calendar request {id, ops} and post the school-cal-done result to PR #293. Used by the PR comment
// route below and by muse-cal.mjs (requests arriving in Muse's WhatsApp chat, 20 Dec).
export async function handleOps(req, label) {
  if (!refreshAuth()) { await answer(`request ${label}: the server does not hold the iCloud password yet, nothing changed`); return; }
  const ops = Array.isArray(req.ops) ? req.ops.slice(0, 20) : [];
  const res = [];
  for (const o of ops) {
    try { res.push({ ok: true, op: o.op, ...(await run(o)) }); } catch (e) { res.push({ ok: false, op: o.op, title: o.title || '', error: e.message }); }
  }
  console.log(`[cal] request ${label}: ${res.filter((r) => r.ok).length}/${res.length} done`);
  await answer(`request ${label}${req.id ? ' (' + req.id + ')' : ''}\n\`\`\`json\n${JSON.stringify(res, null, 1).slice(0, 60000)}\n\`\`\``);
}
async function handle(c) {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(c.body);
  let req;
  try { req = JSON.parse(m ? m[1] : c.body.slice(c.body.indexOf(IN) + IN.length)); } catch { return answer(`request ${c.id}: not valid JSON, nothing changed`); }
  await handleOps(req, c.id);
}

async function openBoxComment(c) {
  let names = [];
  try {
    const m = /```(?:json)?\s*([\s\S]*?)```/.exec(c.body);
    names = vaultAdd(JSON.parse(m ? m[1] : ''));
    console.log('[vault] saved from pull request: ' + names.join(', '));
  } catch (e) { console.log('[vault] box ' + c.id + ': ' + e.message); }
  await gh(`/issues/comments/${c.id}`, { method: 'DELETE' }).catch(() => {}); // the locked box is not needed once opened
  const have = Object.keys(vaultSecrets());
  await gh(`/issues/${PR}/comments`, { method: 'POST', body: JSON.stringify({ body: `${BOX_DONE}\n${names.length ? 'Saved: ' + names.join(', ') : 'Could not open the box ' + c.id}. Server now holds: ${have.join(', ') || 'nothing'}. Not a school message.` }) }).catch(() => {});
}

async function poll() {
  refreshAuth();
  if (!token) return;
  if (!since) { since = new Date().toISOString(); lastId = 0; save(); } // first look ever: start from now, never replay old requests
  if (auth && Date.now() - lessonsAt > 3600_000) { lessonsAt = Date.now(); if (await fillLessons().catch((e) => { console.log('[cal] lessons: ' + e.message); return false; })) lessonsAt = Date.now() - 3600_000 + 120_000; }
  if (auth && Date.now() - sweepAt > 3600_000) { sweepAt = Date.now(); await autoSweep().catch((e) => console.log('[cal] sweep: ' + e.message)); }
  const r = await gh(`/issues/${PR}/comments?per_page=100&since=${encodeURIComponent(since)}`, { headers: etag ? { 'if-none-match': etag } : {} });
  if (r.status === 304 || !r.ok) return;
  etag = r.headers.get('etag') || '';
  const list = (await r.json()).sort((a, b) => a.id - b.id);
  for (const c of list) {
    if (c.id <= lastId || c.created_at < since) continue;
    lastId = c.id;
    const who = c.user?.login;
    if ((who === OWNER || who === 'github-actions[bot]') && c.body?.startsWith(BOX)) await openBoxComment(c);
    else if (who === OWNER && c.body?.startsWith(IN)) {
      if (!auth) await answer(`request ${c.id}: the server does not hold the iCloud password yet, nothing changed`);
      else await handle(c);
    }
  }
  if (list.length) { const newest = list.map((c) => c.created_at).sort().pop(); if (newest > since) { since = newest; etag = ''; } }
  save();
}

let started = false;
export function startCal(h) {
  if (h) hooks = h;
  if (started) return; started = true;
  try { ({ lastId = 0, since = '' } = JSON.parse(readFileSync(STATE, 'utf8'))); } catch {}
  let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await poll(); } catch (e) { console.log('[cal] ' + e.message); } busy = false; };
  tick(); setInterval(tick, 5_000); // 17 Dec: every 5 s (was 20); an unchanged answer (304) costs no GitHub calls
  console.log('[cal] watching for calendar requests');
}
export const _test = { calGroup, endOf, lessonsFor, ilToUtc, fold, esc, setProp, times, wrap, run, describe, setHooks: (h) => { hooks = h; }, dispositions, attachNames, fileBin };
