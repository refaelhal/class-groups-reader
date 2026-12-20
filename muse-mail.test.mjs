// node --test muse-mail.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailConfig, extractRequest, processMessage, pollMailOnce, ALLOWED_SENDER } from './muse-mail.mjs';
import { signRequest } from './muse-web.mjs';

const SECRET = 'test-secret';
const cfg = { address: 'box@example.com', password: 'pw', secret: SECRET };
const NOW = Date.parse('2026-12-20T14:00:00Z');
const ops = [{ op: 'find', calendar: 'School', date: '2026-12-21' }];
const req = (id, over = {}) => {
  const r = { id, created_at: '2026-12-20T13:59:00Z', expires_at: '2026-12-20T15:00:00Z',
    payload: JSON.stringify({ note: 'test', ops }), ...over };
  if (!('sig' in over)) r.sig = signRequest(r.id, r.created_at, r.expires_at, r.payload, SECRET);
  return r;
};
const msg = (r, from = ALLOWED_SENDER) => ({ from: { address: from }, text: `hi\n[[muse-cal v1]]\n${JSON.stringify(r)}\nbye` });
const dedupe = () => { const s = new Set(); return { alreadyDone: (id) => s.has(id), markDone: (id) => s.add(id) }; };

test('valid signed message from allowed sender runs', async () => {
  const ran = [];
  assert.equal(await processMessage(msg(req('m-1')), async (r) => ran.push(r), cfg, { ...dedupe(), now: NOW }), 'ran');
  assert.deepEqual(ran, [{ id: 'm-1', ops }]);
});

test('bad sender and bad signature rejected', async () => {
  const run = async () => { throw new Error('must not run'); };
  assert.equal(await processMessage(msg(req('m-2'), 'evil@example.com'), run, cfg, { ...dedupe(), now: NOW }), 'bad-sender');
  assert.equal(await processMessage(msg(req('m-2', { sig: '0'.repeat(64) })), run, cfg, { ...dedupe(), now: NOW }), 'bad-sig');
});

test('duplicate ignored, expired skipped, malformed ignored', async () => {
  const d = dedupe(); const ran = []; const run = async (r) => ran.push(r);
  assert.equal(await processMessage(msg(req('m-3')), run, cfg, { ...d, now: NOW }), 'ran');
  assert.equal(await processMessage(msg(req('m-3')), run, cfg, { ...d, now: NOW }), 'duplicate');
  const expired = req('m-4', { expires_at: '2026-12-20T13:00:00Z' });
  expired.sig = signRequest(expired.id, expired.created_at, expired.expires_at, expired.payload, SECRET);
  assert.equal(await processMessage(msg(expired), run, cfg, { ...d, now: NOW }), 'expired');
  assert.equal(await processMessage({ from: { address: ALLOWED_SENDER }, text: 'no marker' }, run, cfg, { ...d, now: NOW }), 'ignored');
  assert.equal(extractRequest('[[muse-cal v1]] {nope}'), null);
  assert.equal(ran.length, 1);
});

test('OFF when address/password/secret unset', async () => {
  assert.equal(mailConfig({}, {}), null);
  assert.equal(mailConfig({ MUSE_MAIL_ADDRESS: 'a@b.c' }, {}), null);
  assert.ok(mailConfig({ MUSE_MAIL_ADDRESS: 'a@b.c', MUSE_MAIL_PASSWORD: 'p', MUSE_CAL_SECRET: 's' }, {}));
  assert.deepEqual(await pollMailOnce(async () => {}, { cfg: null }), ['off']);
});

test('pollMailOnce auths, fetches, runs, deletes (mocked fetch)', async () => {
  const calls = [];
  const full = msg(req('m-5'));
  const fetchImpl = async (url, opts = {}) => {
    calls.push((opts.method || 'GET') + ' ' + url);
    const json = async () => url.endsWith('/token') ? { token: 'tok' }
      : url.includes('/messages?') ? { 'hydra:member': [{ id: 'msg1' }] } : full;
    return { ok: true, status: opts.method === 'DELETE' ? 204 : 200, json };
  };
  const ran = [];
  assert.deepEqual(await pollMailOnce(async (r) => ran.push(r), { cfg, fetchImpl, ...dedupe(), now: NOW }), ['ran']);
  assert.deepEqual(ran, [{ id: 'm-5', ops }]);
  assert.ok(calls.some((c) => c.startsWith('DELETE ')));
});
