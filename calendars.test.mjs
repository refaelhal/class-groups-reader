import test from 'node:test';
import assert from 'node:assert/strict';
import { _test } from './cal.mjs';
const { calGroup, endOf } = _test;

test('old and new names find the same school calendar', () => {
  assert.equal(calGroup('School'), calGroup('מטלות בית ספר'));
  assert.ok(calGroup('מטלות בית ספר - הושלמו'));
  assert.notEqual(calGroup('מטלות בית ספר - הושלמו'), calGroup('School'));
  assert.ok(calGroup('פעולות - פנימיה / בית ספר'));
  assert.equal(calGroup('Home'), null);
});

test('end of an event: timed and all-day', () => {
  const t = endOf({ ev: 'DTSTART:20261222T083000Z\r\nDTEND:20261222T100000Z' });
  assert.equal(t, Date.UTC(2026, 11, 22, 10, 0));
  const a = endOf({ ev: 'DTSTART;VALUE=DATE:20261222\r\nDTEND;VALUE=DATE:20261223' });
  assert.equal(a, Date.UTC(2026, 11, 22, 22, 0)); // 23.12 00:00 Israel
});
