// Run: WA_DIR=$(mktemp -d) MUSE_WA_JID=123@s.whatsapp.net node --test muse-cal.test.mjs
import { test } from 'node:test';
import assert from 'node:assert';
import { parseMuseCal, maybeMuseCal, extractTextDeep } from './muse-cal.mjs';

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

import { maybeDiscover, DISCOVER_TOKEN } from './muse-cal.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('discovery: token posts sender JID once, rate-limited, off when configured', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'muse-discover-')), 'state.json');
  const posts = [];
  const post = async (chat, ts) => { posts.push([chat, ts]); };
  const base = { chat: '555@s.whatsapp.net', fromMe: false, live: true, text: 'hi ' + DISCOVER_TOKEN, ts: 1797770000 };
  const t0 = 1_797_770_000_000;
  // no token / fromMe / history: not consumed, nothing posted
  assert.equal(await maybeDiscover({ ...base, text: 'hello' }, post, { jid: '', file, now: t0 }), false);
  assert.equal(await maybeDiscover({ ...base, fromMe: true }, post, { jid: '', file, now: t0 }), false);
  assert.equal(await maybeDiscover({ ...base, live: false }, post, { jid: '', file, now: t0 }), false);
  assert.equal(posts.length, 0);
  // token while unconfigured: consumed, one post with chat JID + timestamp only
  assert.equal(await maybeDiscover(base, post, { jid: '', file, now: t0 }), true);
  assert.deepEqual(posts, [['555@s.whatsapp.net', 1797770000]]);
  // repeat within the hour: consumed but ignored (persisted rate limit)
  assert.equal(await maybeDiscover(base, post, { jid: '', file, now: t0 + 59 * 60_000 }), true);
  assert.equal(posts.length, 1);
  // after an hour it may post again
  assert.equal(await maybeDiscover(base, post, { jid: '', file, now: t0 + 61 * 60_000 }), true);
  assert.equal(posts.length, 2);
  // once MUSE_WA_JID is set, discovery is fully disabled
  assert.equal(await maybeDiscover(base, post, { jid: '555@s.whatsapp.net', file, now: t0 + 3 * 3600_000 }), false);
  assert.equal(posts.length, 2);
});

test('extractTextDeep finds text in AI/business message shapes', () => {
  assert.ok(extractTextDeep({ conversation: 'hi [[muse-cal-discover v1]]' }).includes('[[muse-cal-discover v1]]'));
  assert.ok(extractTextDeep({ richResponseMessage: { submessages: [{ messageType: 2, messageText: 'x [[muse-cal-discover v1]]' }] } }).includes('[[muse-cal-discover v1]]'));
  assert.ok(extractTextDeep({ botForwardedMessage: { message: { richResponseMessage: { submessages: [{ text: '[[muse-cal-discover v1]]' }] } } } }).includes('[[muse-cal-discover v1]]'));
  assert.ok(extractTextDeep({ interactiveMessage: { body: { text: '[[muse-cal-discover v1]]' } } }).includes('[[muse-cal-discover v1]]'));
  assert.equal(extractTextDeep({ protocolMessage: { type: 0 } }), '');
  assert.equal(extractTextDeep(null), '');
});
