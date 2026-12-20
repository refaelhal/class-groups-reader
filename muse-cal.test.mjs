// Run: WA_DIR=$(mktemp -d) MUSE_WA_JID=123@s.whatsapp.net node --test muse-cal.test.mjs
import { test } from 'node:test';
import assert from 'node:assert';
import { parseMuseCal, maybeMuseCal } from './muse-cal.mjs';

const msg = (id) => 'עדכנתי ביומן 🗓️\n[[muse-cal v1]]\n```json\n' + JSON.stringify({ id, ops: [{ op: 'find', calendar: 'School', date: '2026-12-21' }] }) + '\n```';

test('parses a marked request', () => {
  const r = parseMuseCal(msg('req-1'));
  assert.equal(r.id, 'req-1');
  assert.equal(r.ops.length, 1);
});
test('ignores ordinary text and malformed payloads', () => {
  assert.equal(parseMuseCal('hello'), null);
  assert.equal(parseMuseCal('[[muse-cal v1]]\n```json\n{bad}\n```'), null);
  assert.equal(parseMuseCal('[[muse-cal v1]]\n```json\n{"id":"x","ops":[]}\n```'), null);
});
test('only the configured chat executes, once per id', async () => {
  const jid = process.env.MUSE_WA_JID;
  let runs = 0;
  const run = async () => { runs++; };
  assert.equal(await maybeMuseCal({ chat: '999@s.whatsapp.net', fromMe: false, text: msg('req-2') }, run), false);
  assert.equal(await maybeMuseCal({ chat: jid, fromMe: true, text: msg('req-2') }, run), true);
  assert.equal(runs, 0);
  assert.equal(await maybeMuseCal({ chat: jid, fromMe: false, text: msg('req-2') }, run), true);
  assert.equal(await maybeMuseCal({ chat: jid, fromMe: false, text: msg('req-2') }, run), true);
  assert.equal(runs, 1); // duplicate id never runs twice
  assert.equal(await maybeMuseCal({ chat: jid, fromMe: false, text: 'just chatting' }, run), true);
  assert.equal(runs, 1);
});
