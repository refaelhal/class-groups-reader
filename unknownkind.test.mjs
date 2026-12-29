import test from 'node:test';
import assert from 'node:assert/strict';
import { readUnknownKinds, words, fields } from './unknownkind.mjs';
import { classify, unwrap, TYPES } from './msgkind.mjs';

const enc = (s) => Buffer.from(s, 'utf8');
const vi = (n) => { const o = []; while (n > 127) { o.push((n & 127) | 128); n = Math.floor(n / 128); } o.push(n); return Buffer.from(o); };
const f = (no, b) => Buffer.concat([vi(no * 8 + 2), vi(b.length), b]);

test('words are found in nested bytes, ids and keys are not', () => {
  const raw = f(3, Buffer.concat([f(1, enc('למדנו גם קינטי וגם סטטי')), f(2, enc('12345@lid')), f(4, f(9, enc('ok 5'))), f(5, Buffer.from([1, 2, 0, 255])), f(6, enc('AC69B33654068EBE0B493264DC9736CC'))]));
  assert.deepEqual(words(raw), ['למדנו גם קינטי וגם סטטי', 'ok 5']);
  assert.equal(fields(Buffer.from([0xff, 0xff])), null);
});
// The rest runs with the real WhatsApp library (it is installed when a pull request is checked).
const lib = await import('@whiskeysockets/baileys').catch(() => null);
test('with the real decoder', { skip: !lib }, () => {
  const { proto } = lib; const plainDecode = proto.Message.decode;
  const M = (o) => Buffer.from(proto.Message.encode(proto.Message.fromObject(o)).finish());
  const ctx = M({ messageContextInfo: { messageSecret: Buffer.alloc(32, 7) } });
  const log = []; readUnknownKinds(proto, (k) => !!TYPES[k], (t) => log.push(t)); readUnknownKinds(proto, () => true);
  const see = (raw) => classify(unwrap(proto.Message.decode(raw)));
  // before: nothing to read
  assert.equal(classify(unwrap(plainDecode(Buffer.concat([ctx, f(250, f(1, enc('שלום לכולם')))])))).unreadable, true);
  // a new kind with words in it
  const a = see(Buffer.concat([ctx, f(250, f(3, enc('שלום לכולם')))])); assert.deepEqual([a.type, a.kind, a.text], ['other', 'field 250', 'שלום לכולם']);
  // an envelope around an ordinary message becomes that message
  const b = see(Buffer.concat([ctx, f(251, f(1, M({ extendedTextMessage: { text: 'הבוחן מתקיים', contextInfo: { quotedMessage: { conversation: 'יש בוחן?' } } } })))])); assert.deepEqual([b.type, b.text, b.body.contextInfo.quotedMessage.conversation], ['text', 'הבוחן מתקיים', 'יש בוחן?']);
  // no words: still reported as unreadable
  assert.equal(see(Buffer.concat([ctx, f(252, f(1, Buffer.from([1, 0, 2])))])).unreadable, true);
  assert.equal(see(f(253, f(1, Buffer.from([1, 0, 2])))), null); // new housekeeping: no words and no secret
  // ordinary messages and housekeeping are untouched, alone and inside a history message
  assert.equal(see(M({ conversation: 'רגיל' })).text, 'רגיל'); assert.equal(see(M({ reactionMessage: { text: '👍' } })), null);
  const w = proto.WebMessageInfo.decode(proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject({ key: { id: 'X', remoteJid: 'g@g.us' }, message: { conversation: 'בהיסטוריה' }, messageTimestamp: 5, participant: '1@lid' })).finish());
  assert.deepEqual([w.message.conversation, w.participant, Number(w.messageTimestamp)], ['בהיסטוריה', '1@lid', 5]);
  const inner = Buffer.concat([ctx, f(250, f(3, enc('מתוך היסטוריה')))]);
  const w2 = proto.WebMessageInfo.decode(Buffer.concat([f(1, Buffer.from(proto.MessageKey.encode({ id: 'Y' }).finish())), f(2, inner), f(5, enc('2@lid'))]));
  assert.deepEqual([classify(unwrap(w2.message)).text, w2.key.id, w2.participant], ['מתוך היסטוריה', 'Y', '2@lid']);
  assert.ok(log.length >= 3);
});
