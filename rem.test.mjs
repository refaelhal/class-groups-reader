import test from 'node:test';
import assert from 'node:assert/strict';
import { makeReminders, parseTodo, REM_LIST } from './rem.mjs';
import { remHelpers } from './cal.mjs';

// A small stand-in for iCloud: collections and objects in memory, with etags like the real one.
function fake() {
  const cols = new Map([['/h/a/', { name: 'מטלות בית ספר', comps: ['VEVENT'] }], ['/h/old/', { name: 'Reminders ⚠️', comps: ['VTODO'] }]]), objs = new Map();
  let n = 0;
  const res = (status, body = '') => new Response([204, 304].includes(status) ? null : body, { status });
  const x = remHelpers.xmlEsc;
  const dav = async (url, method, { body = '', headers = {} } = {}) => {
    const p = new URL(url).pathname;
    if (method === 'PROPFIND') return res(207, '<multistatus xmlns="DAV:">' + [...cols].map(([k, c]) => `<response><href>${k}</href><propstat><prop><displayname>${x(c.name)}</displayname><resourcetype><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype><supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav">${c.comps.map((q) => `<comp name='${q}'/>`).join('')}</supported-calendar-component-set></prop></propstat></response>`).join('') + '</multistatus>');
    if (method === 'MKCALENDAR') { cols.set(p, { name: /displayname>([^<]*)</.exec(body)[1], comps: [...body.matchAll(/comp name="(\w+)"/g)].map((m) => m[1]) }); return res(201); }
    if (method === 'REPORT') return cols.has(p) ? res(207, '<multistatus xmlns="DAV:">' + [...objs].filter(([k]) => k.startsWith(p)).map(([k, o]) => `<response><href>${k}</href><propstat><prop><getetag>&quot;${o.etag}&quot;</getetag><calendar-data xmlns="urn:ietf:params:xml:ns:caldav"><![CDATA[${o.ics}]]></calendar-data></prop></propstat></response>`).join('') + '</multistatus>') : res(404);
    if (method === 'PUT') {
      const o = objs.get(p);
      if ((headers['if-none-match'] === '*' && o) || (headers['if-match'] && headers['if-match'] !== `"${o?.etag}"`)) return res(412);
      objs.set(p, { ics: body, etag: 'e' + ++n }); return res(o ? 204 : 201);
    }
    if (method === 'DELETE') { cols.delete(p); return res(objs.delete(p) || !p.endsWith('.ics') ? 204 : 404); }
    return res(405);
  };
  return { cols, objs, run: ((r) => (op, o = {}) => r.run({ op, ...o }))(makeReminders({ ...remHelpers, dav, home: async () => 'https://x.test/h/' })) };
}

test('info is read-only, the list is made once, and only as a task list', async () => {
  const f = fake();
  assert.equal((await f.run('rem-info')).exists, false);
  await assert.rejects(f.run('rem-add', { title: 'x' }), /does not exist yet/);
  assert.equal((await f.run('rem-mklist')).made, REM_LIST);
  assert.equal((await f.run('rem-mklist')).exists, REM_LIST);
  assert.equal([...f.cols.values()].filter((c) => c.name === REM_LIST).length, 1);
  assert.deepEqual([...f.cols.values()].find((c) => c.name === REM_LIST).comps, ['VTODO']);
});

test('add: Hebrew, Israel time, alert at due, long notes, no doubles by key', async () => {
  const f = fake(); await f.run('rem-mklist');
  const notes = 'שורה א, עם פסיק; ונקודה\nשורה ב\\ ' + 'ציוד '.repeat(60).trim();
  const a = await f.run('rem-add', { title: 'להביא לאנגלית מחברת ומילון', due: '2026-12-29 08:15', notes, key: 'k1' });
  assert.equal(a.due, '2026-12-29 08:15'); assert.deepEqual(a.alerts, ['2026-12-29 08:15']); assert.equal(a.notes, notes); assert.equal(a.done, false);
  const ics = [...f.objs.values()][0].ics;
  assert.match(ics, /DUE;TZID=Asia\/Jerusalem:20261229T081500/); assert.match(ics, /TRIGGER;VALUE=DATE-TIME:20261229T061500Z/);
  assert.ok(ics.split('\r\n').every((l) => Buffer.byteLength(l) <= 75));
  assert.equal((await f.run('rem-add', { title: 'again', key: 'k1' })).exists, true);
  assert.equal((await f.run('rem-find')).count, 1);
  const summer = await f.run('rem-add', { title: 'קיץ', due: '2027-06-01 08:00' });
  assert.deepEqual(summer.alerts, ['2027-06-01 08:00']);
  assert.match([...f.objs.values()][1].ics, /TRIGGER;VALUE=DATE-TIME:20270601T050000Z/);
});

test('day-only, silent and separate alert; bad dates are refused', async () => {
  const f = fake(); await f.run('rem-mklist');
  assert.deepEqual((await f.run('rem-add', { title: 'a', due: '2027-01-02' })).alerts, []);
  assert.deepEqual((await f.run('rem-add', { title: 'b', due: '2027-01-02 19:30', alert: false })).alerts, []);
  assert.deepEqual((await f.run('rem-add', { title: 'c', due: '2027-01-02', alert: '2027-01-01 20:00' })).alerts, ['2027-01-01 20:00']);
  for (const due of ['2027-02-30', '2027-01-02 25:00', 'tomorrow', '2.1']) await assert.rejects(f.run('rem-add', { title: 'x', due }), /bad due/);
  assert.equal((await f.run('rem-find')).count, 3);
});

test('edit, done, reopen, delete; lines the phone added stay', async () => {
  const f = fake(); await f.run('rem-mklist');
  const { uid } = await f.run('rem-add', { title: 'ישן', due: '2026-12-30 10:00', notes: 'n' });
  const o = [...f.objs.values()][0]; o.ics = o.ics.replace('SEQUENCE:0', 'SEQUENCE:0\r\nX-APPLE-SORT-ORDER:77');
  const e = await f.run('rem-edit', { uid, set: { title: 'חדש', due: '2026-12-31 11:00' } });
  assert.equal(e.title, 'חדש'); assert.deepEqual(e.alerts, ['2026-12-31 11:00']); assert.equal(e.notes, 'n');
  assert.match([...f.objs.values()][0].ics, /X-APPLE-SORT-ORDER:77/);
  assert.equal((await f.run('rem-done', { uid })).done, true);
  assert.equal((await f.run('rem-find', { open: true })).count, 0);
  assert.equal((await f.run('rem-done', { uid, done: false })).done, false);
  const off = await f.run('rem-edit', { uid, set: { due: null } });
  assert.equal(off.due, ''); assert.deepEqual(off.alerts, []);
  await assert.rejects(f.run('rem-rmlist'), /still has 1/);
  await f.run('rem-del', { uid });
  await assert.rejects(f.run('rem-del', { uid }), /no reminder/);
  assert.equal((await f.run('rem-rmlist')).removed, REM_LIST);
  assert.equal(f.cols.size, 2);
});

test('a repeating reminder made on the phone is not changed', async () => {
  const f = fake(); await f.run('rem-mklist');
  const { uid } = await f.run('rem-add', { title: 'x', due: '2026-12-30 10:00' });
  const o = [...f.objs.values()][0]; o.ics = o.ics.replace('SEQUENCE:0', 'SEQUENCE:0\r\nRRULE:FREQ=DAILY');
  await assert.rejects(f.run('rem-done', { uid }), /repeating/);
  await assert.rejects(f.run('rem-edit', { uid, set: { title: 'y' } }), /repeating/);
  assert.equal((await f.run('rem-find')).reminders[0].repeats, true);
});

test('a phone-made reminder reads well (alarm text is not taken for the notes)', () => {
  const t = parseTodo('BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:1\r\nSUMMARY:a\r\nBEGIN:VALARM\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT5M\r\nEND:VALARM\r\nEND:VTODO\r\nEND:VCALENDAR', remHelpers.unfold);
  assert.deepEqual(t.props, ['UID:1', 'SUMMARY:a']); assert.equal(t.alarms.length, 1);
});

test('its own server: used only when configured, never with the iCloud access; the password never shows in an answer', async () => {
  let conf = null, saved = null, noted = null, iCloudCalls = 0;
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, o) => { calls.push({ url: String(url), auth: o.headers.authorization }); return new Response('', { status: 401 }); };
  try {
    const r = makeReminders({ ...remHelpers, home: async () => 'https://x.test/h/', dav: async () => { iCloudCalls++; return new Response('<multistatus xmlns="DAV:"></multistatus>', { status: 207 }); } },
      { config: () => conf, savePass: (v) => { saved = v; }, note: async (p) => { noted = p; return { uid: 'e' }; } });
    assert.equal((await r.run({ op: 'rem-info' })).where, 'iCloud');
    const a = await r.run({ op: 'rem-newpass' });
    assert.match(saved.REM_PASS, /^([a-z2-9]{4}-){4}[a-z2-9]{4}$/); assert.equal(noted, saved.REM_PASS); assert.ok(!JSON.stringify(a).includes(saved.REM_PASS)); assert.match(a.sha256, /^[0-9a-f]{64}$/);
    conf = { url: 'https://list.test', user: 'school', pass: saved.REM_PASS };
    const before = iCloudCalls;
    await assert.rejects(r.run({ op: 'rem-info' }), /refused the password/);
    assert.equal(iCloudCalls, before); assert.equal(calls[0].url, 'https://list.test/dav/home/');
    assert.equal(calls[0].auth, 'Basic ' + Buffer.from('school:' + saved.REM_PASS).toString('base64'));
  } finally { globalThis.fetch = real; }
});
