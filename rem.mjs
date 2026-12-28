// School reminders for the iPhone's Reminders app (28 Dec, his ask in the school-tracker channel: "find a way to add reminders
// like you add to the calendar, always, without me approving here", in a list called "בית ספר").
// The upgraded iCloud Reminders lists can't be reached from a server at all. But iCloud's calendar server still keeps
// plain task lists (VTODO), and an iPhone shows them once iCloud is added there as an "Other > CalDAV" account.
// So this server keeps ONE such list, "בית ספר", with the same iCloud access cal.mjs already uses. No port is opened, nothing
// is public, and no new secret is needed. Requests come like calendar requests (school-cal ops, see cal.mjs):
//   rem-info  {}                                        read-only: which task lists exist, does iCloud offer push
//   rem-mklist {}                                       makes the list (once)
//   rem-add   {title, due?, alert?, notes?, key?}       due "YYYY-MM-DD HH:MM" (Israel) or "YYYY-MM-DD"; alert = when it rings
//                                                       (default: at due; false = silent); key = the same key never adds twice
//   rem-find  {open?, q?}                               the reminders, with uid and done
//   rem-edit  {uid, set:{title?, due?, alert?, notes?}} due:null takes the date off; a new due moves the alert along
//   rem-done  {uid, done?}                              done:false opens it again
//   rem-del   {uid}
//   rem-rmlist {}                                       only when the list is empty
//   rem-newpass {}                                      a new password for the list's own server (never shown in the answer)
// Nothing outside this list can be changed here, and repeating reminders (made by him on the phone) are left alone.
import { randomUUID, randomInt, createHash } from 'node:crypto';

export const REM_LIST = 'בית ספר';
export const REM_USER = 'school';
const TZ = 'Asia/Jerusalem';
const VTZ = ['BEGIN:VTIMEZONE', 'TZID:' + TZ,
  'BEGIN:DAYLIGHT', 'DTSTART:20130329T020000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0300', 'TZNAME:IDT', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=23,24,25,26,27,28,29;BYDAY=FR', 'END:DAYLIGHT',
  'BEGIN:STANDARD', 'DTSTART:20131027T020000', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0200', 'TZNAME:IST', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD',
  'END:VTIMEZONE'];
const DAY = /^\d{4}-\d{2}-\d{2}$/, MIN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const XML = { 'content-type': 'application/xml; charset=utf-8' };

/** One VTODO as { props: [lines], alarms: [[lines]] }; every line unfolded, unknown lines kept as they are. */
export function parseTodo(ics, unfold) {
  const props = [], alarms = [];
  let on = false, al = null;
  for (const l of unfold(ics).split(/\r?\n/)) {
    if (l === 'BEGIN:VTODO') on = true;
    else if (l === 'END:VTODO') break;
    else if (!on || !l) continue;
    else if (l === 'BEGIN:VALARM') al = [];
    else if (l === 'END:VALARM') { if (al) alarms.push(al); al = null; }
    else (al || props).push(l);
  }
  return { props, alarms };
}
const at = (lines, k) => lines.findIndex((l) => l.startsWith(k + ':') || l.startsWith(k + ';'));
const val = (lines, k) => { const i = at(lines, k); return i < 0 ? '' : lines[i].slice(lines[i].indexOf(':') + 1).trim(); };
function put(lines, k, line) { // replace, add, or (line == null) remove one property
  const i = at(lines, k);
  if (line == null) { if (i >= 0) lines.splice(i, 1); } else if (i >= 0) lines[i] = line; else lines.push(line);
}

/** h = cal.mjs helpers: dav, home, ilToUtc, ilText, utc, esc, unesc, fold, unfold, tag, hrefOf, xmlDecode, xmlEsc, readWhen */
export function makeReminders(hBase, own = {}) {
  // Where the list lives: in iCloud, or (once the vault holds REM_URL + REM_PASS) on its own small server, which the
  // iPhone can add without his Apple password. own = { config() -> {url, user, pass} | null, savePass(pass), note(text) }.
  let listUrl = '', listAt = '';
  const cfg = () => (own.config ? own.config() : null);
  const h = { ...hBase,
    home: async () => { const c = cfg(); return c ? new URL('/dav/home/', c.url).toString() : hBase.home(); },
    dav: async (url, method, { depth, body, headers = {} } = {}) => {
      const c = cfg();
      if (!c) return hBase.dav(url, method, { depth, body, headers });
      if (new URL(url).origin !== new URL(c.url).origin) throw new Error('not the reminders server');
      const r = await fetch(url, { method, body, redirect: 'error', headers: { authorization: 'Basic ' + Buffer.from(c.user + ':' + c.pass).toString('base64'), 'user-agent': 'wa-reader', ...(depth != null ? { depth: String(depth) } : {}), ...headers }, signal: AbortSignal.timeout(30_000) });
      if (r.status === 401) throw new Error('the reminders server refused the password (401)');
      return r;
    } };
  const stamp = () => h.utc(new Date());
  const localStamp = (s) => s.replace(/[-:]/g, '').replace(' ', 'T') + '00';
  function check(due, what) {
    if (DAY.test(due)) { const d = new Date(due + 'T00:00:00Z'); if (!Number.isNaN(+d) && d.toISOString().slice(0, 10) === due) return due; }
    if (MIN.test(due) && h.ilText(h.ilToUtc(due)) === due) return due;
    throw new Error(`bad ${what} "${due}" (use a real YYYY-MM-DD HH:MM or YYYY-MM-DD, Israel time)`);
  }
  function setDue(props, due) {
    for (const k of ['DTSTART', 'DUE']) put(props, k, due == null ? null : DAY.test(due) ? `${k};VALUE=DATE:${due.replace(/-/g, '')}` : `${k};TZID=${TZ}:${localStamp(due)}`);
  }
  const alarmAt = (when) => { const id = randomUUID().toUpperCase(); return ['ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'TRIGGER;VALUE=DATE-TIME:' + h.utc(h.ilToUtc(when)), 'UID:' + id, 'X-WR-ALARMUID:' + id]; };
  function alarmsFor(due, alert) { // alert: undefined = at due (a day-only reminder has none), false = none, or a time
    if (alert === false || alert === null) return [];
    if (alert !== undefined) { if (!MIN.test(check(alert, 'alert'))) throw new Error('alert needs an hour: YYYY-MM-DD HH:MM'); return [alarmAt(alert)]; }
    return due && MIN.test(due) ? [alarmAt(due)] : [];
  }
  const build = ({ props, alarms }) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//wa-reader//school//EN', 'CALSCALE:GREGORIAN', ...VTZ, 'BEGIN:VTODO', ...props.map(h.fold),
    ...alarms.flatMap((a) => ['BEGIN:VALARM', ...a.map(h.fold), 'END:VALARM']), 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');

  async function lists() {
    const home = await h.home();
    const r = await h.dav(home, 'PROPFIND', { depth: 1, headers: XML, body: '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:s="http://calendarserver.org/ns/" xmlns:x="urn:school-reminders"><d:prop><x:phone/><d:displayname/><d:resourcetype/><c:supported-calendar-component-set/><s:pushkey/><s:push-transports/></d:prop></d:propfind>' });
    if (r.status !== 207) throw new Error('iCloud did not list the calendars (' + r.status + ')');
    const xml = await r.text(), out = [];
    for (const x of h.tag(xml, 'response')) {
      const comps = [...(h.tag(x, 'supported-calendar-component-set')[0] || '').matchAll(/name=["']([A-Z]+)["']/g)].map((m) => m[1]);
      if (/calendar/.test(h.tag(x, 'resourcetype')[0] || '')) out.push({ name: h.xmlDecode((h.tag(x, 'displayname')[0] || '').trim()), comps, url: new URL(h.hrefOf(x), home).toString() });
    }
    return { home, all: out, push: /<[^>]*push-transports[^>\/]*>\s*</.test(xml), pushkey: /<[^>]*pushkey[^>\/]*>[^<]/.test(xml), phone: (() => { try { return JSON.parse(h.xmlDecode(/<(?:\w+:)?phone>([^<]+)</.exec(xml)[1])); } catch { return null; } })() };
  }
  const tasksOnly = (l) => l.comps.includes('VTODO') && !l.comps.includes('VEVENT');
  async function findList() {
    const src = cfg()?.url || 'icloud';
    if (listUrl && listAt === src) return listUrl;
    listAt = src;
    const hits = (await lists()).all.filter((l) => tasksOnly(l) && l.name === REM_LIST);
    if (hits.length > 1) throw new Error(`${hits.length} task lists are named "${REM_LIST}"`);
    return (listUrl = hits[0]?.url || '');
  }
  async function need() { const u = await findList(); if (!u) throw new Error(`the list "${REM_LIST}" does not exist yet (rem-mklist makes it)`); return u; }

  async function todos() {
    const url = await need();
    const r = await h.dav(url, 'REPORT', { depth: 1, headers: XML, body: '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>' });
    if (r.status === 404) { listUrl = ''; throw new Error('the list is gone from iCloud'); }
    if (r.status !== 207) throw new Error('iCloud search failed (' + r.status + ')');
    const out = [];
    for (const x of h.tag(await r.text(), 'response')) {
      const data = h.tag(x, 'calendar-data')[0];
      if (!data) continue;
      const ics = h.xmlDecode(data.trim().replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '')).trim();
      out.push({ href: new URL(h.hrefOf(x), url).toString(), etag: (h.tag(x, 'getetag')[0] || '').trim().replace(/&quot;/g, '"'), t: parseTodo(ics, h.unfold) });
    }
    return out;
  }
  function describe({ t }) {
    const p = t.props, i = at(p, 'DUE');
    const trig = t.alarms.map((a) => a[at(a, 'TRIGGER')] || '').filter(Boolean).map((l) => (/VALUE=DATE-TIME/.test(l) || /:\d{8}T\d{6}Z$/.test(l) ? h.readWhen({ line: l, value: l.slice(l.indexOf(':') + 1) }) : l.slice(l.indexOf(':') + 1)));
    return { title: h.unesc(val(p, 'SUMMARY')), due: i < 0 ? '' : h.readWhen({ line: p[i], value: val(p, 'DUE') }), alerts: trig, done: val(p, 'STATUS') === 'COMPLETED' || at(p, 'COMPLETED') >= 0,
      notes: h.unesc(val(p, 'DESCRIPTION')), uid: val(p, 'UID'), ...(at(p, 'RRULE') >= 0 ? { repeats: true } : {}) };
  }
  async function one(uid) {
    if (!uid) throw new Error('give the uid (rem-find shows it)');
    const hit = (await todos()).filter((x) => val(x.t.props, 'UID') === uid);
    if (hit.length !== 1) throw new Error(hit.length ? 'more than one reminder has that uid' : 'no reminder with that uid');
    return hit[0];
  }
  async function saveTodo(x) {
    const p = x.t.props;
    put(p, 'DTSTAMP', 'DTSTAMP:' + stamp()); put(p, 'LAST-MODIFIED', 'LAST-MODIFIED:' + stamp());
    put(p, 'SEQUENCE', 'SEQUENCE:' + ((Number(val(p, 'SEQUENCE')) || 0) + 1));
    const r = await h.dav(x.href, 'PUT', { body: build(x.t), headers: { 'content-type': 'text/calendar; charset=utf-8', ...(x.etag ? { 'if-match': x.etag } : {}) } });
    if (r.status === 412) throw new Error('the reminder was changed on the phone just now; look again and retry');
    if (!r.ok) throw new Error('iCloud refused the change (' + r.status + ')');
    return describe(await one(val(p, 'UID'))); // what iCloud really holds now
  }

  const phoneNote = (p) => (p ? { phone: { lastFetch: p.at ? h.ilText(new Date(p.at)) : 'never', hasNewest: p.current } } : {});
  const ops = {
    // A new password for the list's own server. It is made here, kept in this server's vault and written into one event of his
    // own calendar for him to copy; the answer holds only its SHA-256, which the list's server compares with.
    async 'rem-newpass'() {
      if (!own.savePass || !own.note) throw new Error('not available');
      const ABC = 'abcdefghjkmnpqrstuvwxyz23456789', pick = () => ABC[randomInt(ABC.length)];
      const pass = Array.from({ length: 5 }, () => Array.from({ length: 4 }, pick).join('')).join('-');
      own.savePass({ REM_USER: REM_USER, REM_PASS: pass });
      const event = await own.note(pass);
      return { saved: true, event, sha256: createHash('sha256').update(REM_USER + ':' + pass).digest('hex') };
    },
    async 'rem-info'() {
      const l = await lists();
      return { exists: l.all.some((x) => tasksOnly(x) && x.name === REM_LIST), taskLists: l.all.filter((x) => x.comps.includes('VTODO')).map((x) => ({ name: x.name, comps: x.comps })), eventCalendars: l.all.filter((x) => !x.comps.includes('VTODO')).length, push: l.push, pushkey: l.pushkey, where: cfg() ? 'own server' : 'iCloud', ...phoneNote(l.phone) };
    },
    async 'rem-mklist'() {
      if (await findList()) return { exists: REM_LIST };
      const url = (await h.home()) + randomUUID().toUpperCase() + '/';
      const r = await h.dav(url, 'MKCALENDAR', { headers: XML, body: `<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>${h.xmlEsc(REM_LIST)}</d:displayname><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>` });
      if (!r.ok) throw new Error('iCloud refused the new list (' + r.status + ')');
      if (!(await findList())) throw new Error('iCloud took the new list but does not show it as a task list');
      return { made: REM_LIST };
    },
    async 'rem-add'(o) {
      const title = String(o.title || '').trim();
      if (!title) throw new Error('rem-add needs a title');
      const due = o.due == null || o.due === '' ? null : check(o.due, 'due');
      const alarms = alarmsFor(due, o.alert);
      if (o.key != null && !/^[A-Za-z0-9._-]{1,80}$/.test(o.key)) throw new Error('key: letters, digits, . _ - only');
      const uid = 'school-rem-' + (o.key || randomUUID());
      if (o.key) { const old = (await todos()).find((x) => val(x.t.props, 'UID') === uid); if (old) return { exists: true, ...describe(old) }; }
      const props = ['UID:' + uid, 'DTSTAMP:' + stamp(), 'CREATED:' + stamp(), 'LAST-MODIFIED:' + stamp(), 'SUMMARY:' + h.esc(title), 'STATUS:NEEDS-ACTION', 'SEQUENCE:0'];
      if (o.notes) props.push('DESCRIPTION:' + h.esc(o.notes));
      setDue(props, due);
      const r = await h.dav((await need()) + uid + '.ics', 'PUT', { body: build({ props, alarms }), headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } });
      if (!r.ok) throw new Error('iCloud refused the new reminder (' + r.status + ')');
      return { added: true, ...describe(await one(uid)) };
    },
    async 'rem-find'(o) {
      let l = (await todos()).map(describe);
      if (o.open) l = l.filter((x) => !x.done);
      if (o.q) l = l.filter((x) => (x.title + ' ' + x.notes).includes(o.q));
      return { count: l.length, reminders: l.sort((a, b) => (a.due || '9').localeCompare(b.due || '9')) };
    },
    async 'rem-edit'(o) {
      const x = await one(o.uid), s = o.set || {}, p = x.t.props;
      if (at(p, 'RRULE') >= 0) throw new Error('a repeating reminder is not changed here');
      if (s.title != null) { if (!String(s.title).trim()) throw new Error('the title is empty'); put(p, 'SUMMARY', 'SUMMARY:' + h.esc(String(s.title).trim())); }
      if (s.notes !== undefined) put(p, 'DESCRIPTION', s.notes ? 'DESCRIPTION:' + h.esc(s.notes) : null);
      if (s.due !== undefined) { const due = s.due === null || s.due === '' ? null : check(s.due, 'due'); setDue(p, due); x.t.alarms = alarmsFor(due, s.alert); }
      else if (s.alert !== undefined) x.t.alarms = alarmsFor(null, s.alert);
      return { edited: true, ...(await saveTodo(x)) };
    },
    async 'rem-done'(o) {
      const x = await one(o.uid), p = x.t.props, done = o.done !== false;
      if (at(p, 'RRULE') >= 0) throw new Error('a repeating reminder is not changed here');
      put(p, 'STATUS', done ? 'STATUS:COMPLETED' : 'STATUS:NEEDS-ACTION');
      put(p, 'COMPLETED', done ? 'COMPLETED:' + stamp() : null);
      put(p, 'PERCENT-COMPLETE', done ? 'PERCENT-COMPLETE:100' : null);
      return { ...(await saveTodo(x)) };
    },
    async 'rem-del'(o) {
      const x = await one(o.uid), d = describe(x);
      const r = await h.dav(x.href, 'DELETE', { headers: x.etag ? { 'if-match': x.etag } : {} });
      if (r.status === 412) throw new Error('the reminder was changed on the phone just now; look again and retry');
      if (!r.ok && r.status !== 404) throw new Error('iCloud refused the delete (' + r.status + ')');
      return { deleted: d.title, was: d.due };
    },
    async 'rem-rmlist'() {
      const n = (await todos()).length;
      if (n) throw new Error(`the list still has ${n} reminder(s): not deleted`);
      const r = await h.dav(await need(), 'DELETE');
      if (!r.ok && r.status !== 404) throw new Error('iCloud refused to delete the list (' + r.status + ')');
      listUrl = '';
      return { removed: REM_LIST };
    },
  };
  return { has: (op) => Object.hasOwn(ops, op), run: (o) => ops[o.op](o) };
}
