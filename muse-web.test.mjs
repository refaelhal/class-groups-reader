// node --test muse-web.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractQueue, signRequest, verifySig, processPage, pollOnce, webConfig } from './muse-web.mjs';

const SECRET = 'test-secret';
const cfg = { url: 'https://example.com/queue', secret: SECRET };
const NOW = Date.parse('2026-12-20T14:00:00Z');
const ops = [{ op: 'find', calendar: 'School', date: '2026-12-21' }];
const req = (id, over = {}) => {
  const r = { id, created_at: '2026-12-20T13:59:00Z', expires_at: '2026-12-20T15:00:00Z',
    payload: JSON.stringify({ note: 'test', ops }), ...over };
  if (!('sig' in over)) r.sig = signRequest(r.id, r.created_at, r.expires_at, r.payload, SECRET);
  return r;
};
const page = (requests) => `<html><body><script id="muse-cal-queue" type="application/json">${JSON.stringify({ version: 1, updated_at: '2026-12-20T13:59:00Z', requests })}</script></body></html>`;
const dedupe = () => { const s = new Set(); return { alreadyDone: (id) => s.has(id), markDone: (id) => s.add(id) }; };

test('valid signed request executes via runOps', async () => {
  const ran = [];
  assert.deepEqual(await processPage(page([req('req-1')]), async (r) => ran.push(r), cfg, { ...dedupe(), now: NOW }), ['ran']);
  assert.deepEqual(ran, [{ id: 'req-1', ops }]);
});

test('bad signature and tampered payload rejected', async () => {
  const ran = []; const run = async (r) => ran.push(r);
  assert.deepEqual(await processPage(page([req('req-2', { sig: '0'.repeat(64) })]), run, cfg, { ...dedupe(), now: NOW }), ['bad-sig']);
  const tampered = req('req-2'); tampered.payload = JSON.stringify({ note: 'x', ops: [{ op: 'delete', title: 'x' }] });
  assert.deepEqual(await processPage(page([tampered]), run, cfg, { ...dedupe(), now: NOW }), ['bad-sig']);
  assert.equal(ran.length, 0);
});

test('expired skipped, duplicate ignored', async () => {
  const ran = []; const run = async (r) => ran.push(r); const d = dedupe();
  const expired = req('req-3', { expires_at: '2026-12-20T13:00:00Z' });
  expired.sig = signRequest(expired.id, expired.created_at, expired.expires_at, expired.payload, SECRET);
  assert.deepEqual(await processPage(page([expired]), run, cfg, { ...d, now: NOW }), ['expired']);
  assert.deepEqual(await processPage(page([req('req-4')]), run, cfg, { ...d, now: NOW }), ['ran']);
  assert.deepEqual(await processPage(page([req('req-4')]), run, cfg, { ...d, now: NOW }), ['duplicate']);
  assert.equal(ran.length, 1);
});

test('malformed page/requests ignored', async () => {
  const run = async () => { throw new Error('must not run'); };
  assert.deepEqual(await processPage('<html>hi</html>', run, cfg, { ...dedupe(), now: NOW }), ['ignored']);
  assert.deepEqual(await processPage('<script id="muse-cal-queue" type="application/json">{nope}</script>', run, cfg, { ...dedupe(), now: NOW }), ['ignored']);
  assert.equal(extractQueue(page([req('x')])).length, 1);
  assert.deepEqual(await processPage(page([{ id: 'bad id!', created_at: 'a', expires_at: 'b', payload: '{}', sig: '0'.repeat(64) }]), run, cfg, { ...dedupe(), now: NOW }), ['ignored']);
});

test('OFF when URL or secret unset, or URL not https', async () => {
  assert.equal(webConfig({}, {}), null);
  assert.equal(webConfig({ MUSE_CAL_URL: 'https://example.com' }, {}), null);
  assert.equal(webConfig({ MUSE_CAL_SECRET: 's' }, {}), null);
  assert.equal(webConfig({ MUSE_CAL_URL: 'http://example.com', MUSE_CAL_SECRET: 's' }, {}), null);
  assert.ok(webConfig({ MUSE_CAL_URL: 'https://example.com', MUSE_CAL_SECRET: 's' }, {}));
  assert.deepEqual(await pollOnce(async () => {}, { cfg: null }), ['off']);
});

test('pollOnce fetches and runs; fetch failure is error not crash', async () => {
  const ran = [];
  const fetchImpl = async () => new Response(page([req('req-5')]), { status: 200 });
  assert.deepEqual(await pollOnce(async (r) => ran.push(r), { cfg, fetchImpl, now: NOW, ...dedupe() }), ['ran']);
  assert.equal(ran.length, 1);
  assert.deepEqual(await pollOnce(async () => {}, { cfg, fetchImpl: async () => { throw new Error('down'); } }), ['error']);
});

test('verifySig shape checks', () => {
  const r = req('a');
  assert.equal(verifySig({ ...r, sig: 'zz' }, SECRET), false);
  assert.equal(verifySig(r, SECRET), true);
  assert.equal(verifySig(r, 'other'), false);
});
