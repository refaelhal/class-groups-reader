import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isZombie, backoffMs, isCatchUpNew, historyDecision, shouldRequestFullSync, buildFullHistorySyncRequest, SILENCE_MS, FULL_SYNC_MIN_INTERVAL_MS } from './watchdog.mjs';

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

test('historyDecision: watermark, same-second, gap-fill, seen, bootstrap safety', () => {
  const ts = Math.floor(now / 1000);
  const base = { lastTs: ts - 3600, lastId: 'LAST', seenIds: new Set(['LAST']), seenSince: ts - 86400, now };
  // newer than watermark, unseen: missed (today's Gemara case)
  assert.equal(historyDecision({ ...base, id: 'NEW1', ts: ts - 1800 }), true);
  // same second as last forwarded, different id: missed; same id: already forwarded
  assert.equal(historyDecision({ ...base, id: 'NEW2', ts: ts - 3600 }), true);
  assert.equal(historyDecision({ ...base, id: 'LAST', ts: ts - 3600 }), false);
  // gap-fill: older than watermark but after seen-recording began and never forwarded
  assert.equal(historyDecision({ ...base, id: 'GAP1', ts: ts - 7200 }), true);
  // older than watermark AND before seen-recording began: cannot prove missed, never replay
  assert.equal(historyDecision({ ...base, id: 'OLD1', ts: ts - 90000, lastTs: ts - 3600 }), false);
  // already seen live: never forward again, even if newer than watermark
  assert.equal(historyDecision({ ...base, id: 'LAST', ts: ts - 60 }), false);
  // too old / future junk
  assert.equal(historyDecision({ ...base, id: 'X1', ts: ts - 80 * 3600, lastTs: ts - 90 * 3600 }), false);
  assert.equal(historyDecision({ ...base, id: 'X2', ts: ts + 3600 }), false);
  // no anchor for chat: only last 12h
  assert.equal(historyDecision({ id: 'Y1', ts: ts - 3600, lastTs: 0, seenIds: null, seenSince: ts - 86400, now }), true);
  assert.equal(historyDecision({ id: 'Y2', ts: ts - 13 * 3600, lastTs: 0, seenIds: null, seenSince: ts - 86400, now }), false);
});

test('full history sync request shape (FULL_HISTORY_SYNC_ON_DEMAND = 6)', () => {
  const r = buildFullHistorySyncRequest('abc123');
  assert.equal(r.peerDataOperationRequestType, 6);
  assert.equal(r.fullHistorySyncOnDemandRequest.requestMetadata.requestId, 'abc123');
  const cfg = r.fullHistorySyncOnDemandRequest.historySyncConfig;
  assert.equal(cfg.supportGroupHistory, true);
  assert.equal(cfg.onDemandReady, true);
  assert.equal(cfg.recentSyncDaysLimit, 7);
});

test('full sync throttle', () => {
  assert.equal(shouldRequestFullSync({ now, lastAt: 0 }), true);
  assert.equal(shouldRequestFullSync({ now, lastAt: now - FULL_SYNC_MIN_INTERVAL_MS + 1 }), false);
  assert.equal(shouldRequestFullSync({ now, lastAt: now - FULL_SYNC_MIN_INTERVAL_MS }), true);
});
