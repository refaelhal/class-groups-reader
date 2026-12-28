import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, createCipheriv, randomBytes } from 'node:crypto';
import { idBook, addPoll, openVote, setVote, addHistoryVotes, summary, summaries, lineOf } from './polls.mjs';
const H = (o) => createHash('sha256').update(Buffer.from(o)).digest('hex');
const NOW = 1_798_480_000_000, TS = NOW / 1000 - 60;
const mk = (extra = {}) => { const s = {}; return { s, p: addPoll(s, 'P1', { chat: 'g', chatName: 'קבוצה', from: 'המורה', ts: TS, title: 'בוחן מחר', options: ['כן', 'לא'], secret: Buffer.alloc(32, 7).toString('base64'), creators: ['1@lid'], ...extra }, NOW) }; };

test('a changed vote replaces the earlier one, a withdrawn one is not counted, an old one arriving late is ignored', () => {
  const { p } = mk({ live: true });
  setVote(p, { ids: ['5@lid'], hashes: [H('כן')], ts: 10 }); setVote(p, { ids: ['6@lid'], hashes: [H('כן')], ts: 10 });
  assert.deepEqual(summary('P1', p).totals, { 'כן': 2, 'לא': 0 });
  assert.equal(setVote(p, { ids: ['5@lid'], hashes: [H('לא')], ts: 20 }), true);
  assert.equal(setVote(p, { ids: ['5@lid'], hashes: [H('כן')], ts: 15 }), false);
  assert.deepEqual(summary('P1', p).totals, { 'כן': 1, 'לא': 1 });
  setVote(p, { ids: ['6@lid'], hashes: [], ts: 30 });
  const s = summary('P1', p); assert.deepEqual([s.totals, s.voters, s.counted], [{ 'כן': 0, 'לא': 1 }, 1, 'from the start']);
});
test('one person under two ids is one voter', () => {
  const { p } = mk(); const b = idBook(); b.link(['5@lid', '97250:3@s.whatsapp.net']);
  assert.deepEqual(b.all(['5:12@lid']).sort(), ['5@lid', '97250@s.whatsapp.net']);
  setVote(p, { ids: ['97250@s.whatsapp.net'], hashes: [H('כן')], ts: 1 });
  setVote(p, { ids: b.all(['5@lid']), hashes: [H('לא')], ts: 2 });
  assert.equal(p.votes.length, 1); assert.deepEqual(summary('P1', p).totals, { 'כן': 0, 'לא': 1 });
});
test('the phone\'s copy of the votes is added, and the coverage is said honestly', () => {
  const { p } = mk();
  assert.match(summary('P1', p).counted, /^ONLY votes since/);
  const n = addHistoryVotes(p, [{ pollUpdateMessageKey: { participant: '5@lid' }, vote: { selectedOptions: [Buffer.from(H('כן'), 'hex')] }, senderTimestampMs: { toNumber: () => 9 } }, { vote: null }], (k) => [k.participant], NOW);
  assert.equal(n, 1); assert.match(summary('P1', p).counted, /^phone's copy/); assert.equal(summary('P1', p).totals['כן'], 1);
});
test('nothing about who voted leaves, except a teacher\'s vote', () => {
  const { s, p } = mk(); setVote(p, { ids: ['5@lid'], hashes: [H('כן')], ts: 1 }, NOW); setVote(p, { ids: ['1@lid'], hashes: [H('לא')], ts: 1 }, NOW);
  const out = summaries(s, (ids) => ids.includes('1@lid'), { activeHours: 24 }, NOW);
  assert.deepEqual(out[0].teacherVoted, ['לא']);
  const text = JSON.stringify(out) + lineOf(out[0]); assert.ok(!text.includes('5@lid') && !text.includes('1@lid') && !text.includes(p.secret));
  assert.equal(summaries(s, () => false, { activeHours: 24 }, NOW + 3 * 86400_000).length, 0);
});
test('an entry saved before today, without votes, still works; polls over 14 days old are dropped', () => {
  const s = { OLD: { chat: 'g', ts: TS - 20 * 86400, title: '', options: [] }, P1: { chat: 'g', ts: TS, title: 't', options: ['כן'], secret: 'x', creators: ['1@lid'] } };
  const p = addPoll(s, 'P1', { chat: 'g', ts: TS, options: ['כן'], creators: ['2@lid'] }, NOW);
  assert.equal(s.OLD, undefined); assert.deepEqual([p.votes, p.creators, p.secret], [[], ['1@lid', '2@lid'], 'x']);
});
test('a real encrypted vote opens with the WhatsApp library', async (t) => {
  let decrypt; try { ({ decryptPollVote: decrypt } = await import('@whiskeysockets/baileys')); } catch { return t.skip('library not installed here'); }
  const { p } = mk(); const secret = Buffer.alloc(32, 7), creator = '1@lid', voter = '5@lid';
  const hm = (d, k) => createHmac('sha256', k).update(d).digest();
  const key = hm(Buffer.concat([Buffer.from('P1'), Buffer.from(creator), Buffer.from(voter), Buffer.from('Poll Vote'), Buffer.from([1])]), hm(secret, Buffer.alloc(32)));
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.from(`P1\u0000${voter}`));
  const body = Buffer.concat([Buffer.from([10, 32]), Buffer.from(H('לא'), 'hex')]);
  const encPayload = Buffer.concat([c.update(body), c.final(), c.getAuthTag()]);
  assert.deepEqual(openVote(p, 'P1', { encPayload, encIv: iv }, ['9@lid', voter], ['8@lid', creator], decrypt), [H('לא')]);
  assert.equal(openVote(p, 'P1', { encPayload, encIv: iv }, ['9@lid'], [creator], decrypt), null);
});
