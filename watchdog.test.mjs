import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isZombie, backoffMs, isCatchUpNew, SILENCE_MS } from './watchdog.mjs';

const now = 1_000_000_000_000;

test('quiet night with successful probes is not a zombie', () => {
  // lastBeat is refreshed by probes, so it stays recent even with no messages
  assert.equal(isZombie({ now, lastBeat: now - 9 * 60_000, isOpen: true, probeFails: 0 }), false);
});

test('open socket silent past the limit is a zombie', () => {
  assert.equal(isZombie({ now, lastBeat: now - SILENCE_MS - 1, isOpen: true }), true);
  assert.equal(isZombie({ now, lastBeat: now - SILENCE_MS + 1, isOpen: true }), false);
});

test('repeated probe failures trip the watchdog even if recent', () => {
  assert.equal(isZombie({ now, lastBeat: now, isOpen: true, probeFails: 2 }), true);
  assert.equal(isZombie({ now, lastBeat: now, isOpen: true, probeFails: 1 }), false);
});

test('closed socket is left to the normal reconnect path', () => {
  assert.equal(isZombie({ now, lastBeat: 0, isOpen: false, probeFails: 9 }), false);
});

test('backoff grows and caps', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 99].map(backoffMs), [3_000, 15_000, 60_000, 300_000, 300_000, 300_000]);
});

test('catch-up forwards only messages after the last forwarded one, within 72h with an anchor', () => {
  const ts = Math.floor(now / 1000);
  assert.equal(isCatchUpNew({ ts, lastTs: ts - 3600, now }), true); // missed an hour ago
  assert.equal(isCatchUpNew({ ts: ts - 3600, lastTs: ts - 3600, now }), false); // already forwarded
  assert.equal(isCatchUpNew({ ts: ts - 13 * 3600, lastTs: 0, now }), false); // no anchor: too old to replay
  assert.equal(isCatchUpNew({ ts: ts - 30 * 3600, lastTs: ts - 40 * 3600, now }), true); // missed yesterday, anchor exists
  assert.equal(isCatchUpNew({ ts: ts - 80 * 3600, lastTs: ts - 90 * 3600, now }), false); // beyond 72h
  assert.equal(isCatchUpNew({ ts: ts + 3600, lastTs: 0, now }), false); // future junk
});
