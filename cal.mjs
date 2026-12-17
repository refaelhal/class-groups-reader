// Apple Calendar writer on the server (16 Dec, his "Yes" in the school-tracker channel to the calendar step).
// Claude judges school messages in the channel and posts calendar changes as a comment on the never-merging
// pull request refaelhal/school-tracker #293 (marker <!-- school-cal v1 --> + a JSON block). This server checks that
// pull request every 5 s (cheap: GitHub answers 304 when nothing is new, which doesn't count), makes the change in iCloud with his app
// password (from the locked vault), and answers with a result comment (<!-- school-cal-done v1 -->), which wakes Claude.
// Only his two school calendars can be touched. Repeating events are never changed. Values are never logged.
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { vaultSecrets, vaultAdd } from './vault.mjs';

const REPO = process.env.WAKE_REPO || 'refaelhal/school-tracker';
const PR = Number(process.env.WAKE_PR || 293);
const OWNER = REPO.split('/')[0];
const ALLOWED = ['School', 'שיעורים בבית ספר'];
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
let cals = null, auth = '';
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
  const x3 = await (await dav(home, 'PROPFIND', { depth: 1, body: P + '<d:displayname/><d:resourcetype/></d:prop></d:propfind>', headers: { 'content-type': 'application/xml' } })).text();
  cals = {};
  for (const r of tag(x3, 'response')) if (/calendar/.test(tag(r, 'resourcetype')[0] || '')) cals[xmlDecode((tag(r, 'displayname')[0] || '').trim())] = new URL(hrefOf(r), home).toString();
  return cals;
}
async function calUrl(name) {
  if (!ALLOWED.includes(name)) throw new Error(`calendar "${name}" is not one of the school calendars`);
  const u = (await calendars())[name];
  if (!u) { cals = null; throw new Error(`calendar "${name}" not found in iCloud`); }
  return u;
}
async function eventsOn(name, date) { // raw events of one Israel day in one calendar: [{href, etag, ics, ev}]
  const url = await calUrl(name);
  const [a, b] = dayRange(date);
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
    notes: unesc(prop(e.ev, 'DESCRIPTION')?.value || '').slice(0, full ? 20000 : 400), extra: e.ev.split(/\r?\n/).map((l) => l.split(/[;:]/)[0]).filter((k) => k.startsWith('X-')),
    attachments: (e.ev.match(/^ATTACH[;:]/gm) || []).length };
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

async function run(o) {
  if (o.op === 'find') {
    if (o.title || o.uid) { const e = await findOne(o); return o.files ? { ...describe(e, o.full), files: await attachTexts(e.ev) } : describe(e, o.full); }
    return { events: (await eventsOn(o.calendar, o.date)).map((e) => describe(e, o.full)) };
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
    return { edited: d.title, calendar: o.calendar, before: d.start + ' - ' + d.end, after: after.start + ' - ' + after.end, title: after.title, attachments: after.attachments, ...(s.attachFrom ? { copiedFiles: copied } : {}) };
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
let lessonsAt = 0;

// ---------- the pull request inbox ----------
let token = '', etag = '', lastId = 0, since = '';
const gh = (path, init = {}) => fetch('https://api.github.com/repos/' + REPO + path, { ...init, headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'wa-reader', 'content-type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(20_000) });
async function answer(text) { await gh(`/issues/${PR}/comments`, { method: 'POST', body: JSON.stringify({ body: OUT + '\n' + text }) }).catch(() => {}); }
const save = () => writeFileSync(STATE, JSON.stringify({ lastId, since }));

async function handle(c) {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(c.body);
  let req;
  try { req = JSON.parse(m ? m[1] : c.body.slice(c.body.indexOf(IN) + IN.length)); } catch { return answer(`request ${c.id}: not valid JSON, nothing changed`); }
  const ops = Array.isArray(req.ops) ? req.ops.slice(0, 20) : [];
  const res = [];
  for (const o of ops) {
    try { res.push({ ok: true, op: o.op, ...(await run(o)) }); } catch (e) { res.push({ ok: false, op: o.op, title: o.title || '', error: e.message }); }
  }
  console.log(`[cal] request ${c.id}: ${res.filter((r) => r.ok).length}/${res.length} done`);
  await answer(`request ${c.id}${req.id ? ' (' + req.id + ')' : ''}\n\`\`\`json\n${JSON.stringify(res, null, 1).slice(0, 60000)}\n\`\`\``);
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
  const s = vaultSecrets();
  token = (s.WAKE_GH_TOKEN || '').trim();
  if (!token) return;
  const email = (s.ICLOUD_EMAIL || '').trim(), pass = (s.ICLOUD_APP_PASSWORD || '').trim();
  auth = email && pass ? 'Basic ' + Buffer.from(email + ':' + pass).toString('base64') : '';
  if (!since) { since = new Date().toISOString(); lastId = 0; save(); } // first look ever: start from now, never replay old requests
  if (auth && Date.now() - lessonsAt > 3600_000) { lessonsAt = Date.now(); if (await fillLessons().catch((e) => { console.log('[cal] lessons: ' + e.message); return false; })) lessonsAt = Date.now() - 3600_000 + 120_000; }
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
export function startCal() {
  if (started) return; started = true;
  try { ({ lastId = 0, since = '' } = JSON.parse(readFileSync(STATE, 'utf8'))); } catch {}
  let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await poll(); } catch (e) { console.log('[cal] ' + e.message); } busy = false; };
  tick(); setInterval(tick, 5_000); // 17 Dec: every 5 s (was 20); an unchanged answer (304) costs no GitHub calls
  console.log('[cal] watching for calendar requests');
}
export const _test = { lessonsFor, ilToUtc, fold, esc, setProp, times, wrap, run, describe };
