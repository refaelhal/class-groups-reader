// node --test muse-web.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePayload, signPayload, verifySig, processPage, pollOnce, webConfig } from './muse-web.mjs';

const SECRET = 'test-secret';
const cfg = { url: 'https://example.com/cal', secret: SECRET };
const ops = [{ op: 'find', calendar: 'School', date: '2026-12-21' }];
const page = (id, o, sig) => `<html><body><pre>[[muse-cal v1]]\n\`\`\`json\n${JSON.stringify({ id, ops: o, sig })}\n\`\`\`</pre></body></html>`;
const dedupe = () => { const s = new Set(); return { alreadyDone: (id) => s.has(id), markDone: (id) => s.add(id) }; };

test('valid signature executes once via runOps', async () => {
  const ran = [];
  const st = await processPage(page('req-1', ops, signPayload('req-1', ops, SECRET)), async (r) => ran.push(r), cfg, dedupe());
  assert.equal(st, 'ran');
  assert.deepEqual(ran, [{ id: 'req-1', ops }]);
});

test('bad signature rejected, nothing runs', async () => {
  const ran = [];
  const bad = signPayload('req-2', ops, 'wrong-secret');
  assert.equal(await processPage(page('req-2', ops, bad), async (r) => ran.push(r), cfg, dedupe()), 'bad-sig');
  // tampered ops with a once-valid sig also fail
  const sig = signPayload('req-2', ops, SECRET);
  const evil = [{ op: 'delete', title: 'x' }];
  assert.equal(await processPage(page('req-2', evil, sig), async (r) => ran.push(r), cfg, dedupe()), 'bad-sig');
  assert.equal(ran.length, 0);
});

test('duplicate id ignored', async () => {
  const ran = []; const d = dedupe();
  const p = page('req-3', ops, signPayload('req-3', ops, SECRET));
  assert.equal(await processPage(p, async (r) => ran.push(r), cfg, d), 'ran');
  assert.equal(await processPage(p, async (r) => ran.push(r), cfg, d), 'duplicate');
  assert.equal(ran.length, 1);
});

test('malformed / unsigned / no-marker ignored', async () => {
  const run = async () => { throw new Error('must not run'); };
  assert.equal(await processPage('hello', run, cfg, dedupe()), 'ignored');
  assert.equal(await processPage('[[muse-cal v1]] ```json {nope} ```', run, cfg, dedupe()), 'ignored');
  assert.equal(await processPage(page('req-4', ops, undefined), run, cfg, dedupe()), 'ignored');
  assert.equal(parsePayload(page('req-4', [], 'x'.repeat(64))), null);
});

test('OFF when URL or secret unset, or URL not https', async () => {
  assert.equal(webConfig({}, {}), null);
  assert.equal(webConfig({ MUSE_CAL_URL: 'https://example.com' }, {}), null);
  assert.equal(webConfig({ MUSE_CAL_SECRET: 's' }, {}), null);
  assert.equal(webConfig({ MUSE_CAL_URL: 'http://example.com', MUSE_CAL_SECRET: 's' }, {}), null);
  assert.ok(webConfig({ MUSE_CAL_URL: 'https://example.com', MUSE_CAL_SECRET: 's' }, {}));
  assert.equal(await pollOnce(async () => {}, { cfg: null }), 'off');
  assert.equal(await processPage(page('r', ops, signPayload('r', ops, SECRET)), async () => {}, null, dedupe()), 'off');
});

test('pollOnce fetches, verifies, runs; fetch failure is error not crash', async () => {
  const ran = [];
  const fetchImpl = async () => new Response(page('req-5', ops, signPayload('req-5', ops, SECRET)), { status: 200 });
  assert.equal(await pollOnce(async (r) => ran.push(r), { cfg, fetchImpl, ...dedupe() }), 'ran');
  assert.equal(ran.length, 1);
  assert.equal(await pollOnce(async () => {}, { cfg, fetchImpl: async () => { throw new Error('down'); } }), 'error');
});

test('verifySig shape checks', () => {
  assert.equal(verifySig({ id: 'a', ops, sig: 'zz' }, SECRET), false);
  assert.equal(verifySig({ id: 'a', ops, sig: signPayload('a', ops, SECRET) }, SECRET), true);
});
