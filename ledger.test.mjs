import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
process.env.WA_DIR = mkdtempSync(tmpdir() + '/ledger-');
const L = await import('./ledger.mjs');

const calls = [];
let fail = false, nextId = 1000;
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
  if (fail) return { ok: false, status: 503, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => ({ id: ++nextId }) };
};
L._test.setFns(() => 'tok', () => false, () => ({ connected: true, lastGroupLiveMin: 3, lastLiveMin: 1 }));

test('ack removes handled items up to the id and keeps newer ones', () => {
  L.track(10, 'msg', Date.now()); L.track(20, 'alert', Date.now()); L.track(30, 'msg', Date.now());
  assert.deepEqual(L.ack(20), { acked: 2, left: 1 });
  assert.equal(L.pending().count, 1);
  L.ack(30);
  assert.equal(L.pending().count, 0);
});

test('a comment GitHub refuses is kept and sent later, and a teacher one is then tracked', async () => {
  fail = true;
  L.outboxAdd(293, 'hello teacher', 'msg');
  assert.equal(await L.flushOutbox(), 0);
  assert.equal(L.outboxCount(), 1);
  fail = false;
  assert.equal(await L.flushOutbox(), 1);
  assert.equal(L.outboxCount(), 0);
  assert.equal(L.pending().count, 1);
  assert.ok(calls.some((c) => c.url.endsWith('/issues/304/comments') && c.body.body.includes('hello teacher') && c.body.body.includes('on #293: ')));
  L.ack(999999);
});

test('inbox copy: sent once, and kept in the outbox when GitHub refuses it', async () => {
  calls.length = 0;
  assert.equal(await L.inboxCopy('teacher text', 77), true);
  assert.deepEqual(calls.map((c) => c.url.split('/').slice(-3).join('/')), ['issues/304/comments']);
  fail = true;
  assert.equal(await L.inboxCopy('second', 78), false);
  assert.equal(L.outboxCount(), 1);
  fail = false; calls.length = 0;
  assert.equal(await L.flushOutbox(), 1);
  assert.equal(calls.length, 1); // an inbox item is not copied again
  assert.equal(L.pending().count, 0);
});

test('15 minutes unanswered: label + one reminder + heartbeat; answered: label removed', async () => {
  L._test.reset(); calls.length = 0;
  const now = Date.now();
  L.track(5000, 'msg', now - 20 * 60_000);
  await L.tick(now);
  assert.ok(calls.some((c) => c.url.endsWith('/issues/293/labels') && c.method === 'POST'));
  assert.ok(calls.some((c) => c.method === 'POST' && c.body?.body?.includes('school-wa v1 reminder')));
  assert.ok(calls.some((c) => c.url.endsWith('/issues/302') && c.method === 'PATCH' && c.body.body.includes('school-heartbeat v1')));
  calls.length = 0;
  await L.tick(now + 60_000); // within 30 min: no second reminder
  assert.ok(!calls.some((c) => c.body?.body?.includes('reminder')));
  L.ack(5000); calls.length = 0;
  await L.tick(now + 120_000);
  assert.ok(calls.some((c) => c.url.endsWith('/issues/293/labels/unhandled') && c.method === 'DELETE'));
});

test('no reminder comment in quiet hours, label still set', async () => {
  L._test.reset(); L._test.setFns(() => 'tok', () => true, () => ({})); calls.length = 0;
  L.track(6000, 'msg', Date.now() - 40 * 60_000);
  await L.tick();
  assert.ok(calls.some((c) => c.url.endsWith('/issues/293/labels')));
  assert.ok(!calls.some((c) => c.body?.body?.includes('reminder')));
  L.ack(6000);
});
