import test from 'node:test';
import assert from 'node:assert/strict';
import { unwrap, classify, quotedText, UNREADABLE } from './msgkind.mjs';
const c = (m) => classify(unwrap(m));
const poll = { name: 'מי רוצה בוחן מחר?', options: [{ optionName: 'אני' }, { optionName: 'לא' }] };
const ctx = { messageSecret: new Uint8Array(32) };

test('every version of a poll is read, wrapped or not', () => {
  for (const m of [{ pollCreationMessage: poll }, { pollCreationMessageV2: poll }, { messageContextInfo: ctx, pollCreationMessageV3: poll }, { pollCreationMessageV5: poll },
    { pollCreationMessageV6: poll }, { pollCreationMessageV4: { message: { pollCreationMessage: poll } } }, { pollCreationMessageV6: { message: { pollCreationMessageV3: poll } } },
    { ephemeralMessage: { message: { pollCreationMessageV4: { message: { pollCreationMessageV5: poll } } } } }]) {
    const r = c(m);
    assert.equal(r.type, 'poll'); assert.equal(r.text, poll.name); assert.deepEqual(r.options, ['אני', 'לא']);
  }
});
test('the kinds that worked before give the same result', () => {
  assert.deepEqual([c({ conversation: 'שלום' }).type, c({ conversation: 'שלום' }).text], ['text', 'שלום']);
  assert.equal(c({ extendedTextMessage: { text: 'a', contextInfo: {} } }).text, 'a');
  assert.equal(c({ imageMessage: { caption: '5,6,7' } }).text, '5,6,7');
  const d = c({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'x.pdf', caption: 'q' } } } });
  assert.deepEqual([d.type, d.kind, d.body.fileName, d.text], ['document', 'documentMessage', 'x.pdf', 'q']);
  assert.equal(c({ viewOnceMessage: { message: { imageMessage: {} } } }).type, 'image');
  assert.equal(c({ contactMessage: { displayName: 'A', vcard: 'TEL;waid=1:+1 2' } }).text, 'contact: A\nphone: +1 2');
  assert.equal(c({ locationMessage: { name: 'N', degreesLatitude: 1, degreesLongitude: 2 } }).text, 'location: N\n1,2');
});
test('an event shows its name, time and a cancellation', () => {
  const r = c({ eventMessage: { name: 'טיול', isCanceled: true, startTime: 1798444800 } });
  assert.equal(r.type, 'event'); assert.match(r.text, /^CANCELLED: טיול\n/);
});
test('an unknown kind is passed on, housekeeping is not', () => {
  assert.deepEqual([c({ newThingMessage: { title: 'בוחן מחר' } }).type, c({ newThingMessage: { title: 'בוחן מחר' } }).text], ['other', 'בוחן מחר']);
  assert.equal(c({ newThingMessage: {} }).text, UNREADABLE);
  assert.equal(c({ messageContextInfo: ctx }).unreadable, true);
  for (const m of [{}, { messageContextInfo: {} }, { protocolMessage: {} }, { reactionMessage: { text: '👍' } }, { senderKeyDistributionMessage: {}, messageContextInfo: ctx }, { pollUpdateMessage: {} }, { albumMessage: {} }]) assert.equal(c(m), null);
});
test('a quoted poll or file shows in the reply', () => {
  assert.equal(quotedText({ pollCreationMessageV3: poll }), poll.name);
  assert.equal(quotedText({ documentMessage: { fileName: 'x.pdf' } }), 'x.pdf');
  assert.equal(quotedText({ conversation: 'q' }), 'q'); assert.equal(quotedText(null), ''); assert.equal(quotedText({ reactionMessage: {} }), '');
});
