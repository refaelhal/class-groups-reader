import test from 'node:test';
import assert from 'node:assert/strict';
import { cardNumbers, withTeacher } from './teachers.mjs';

test('the number comes from a contact card, once, in the international form', () => {
  assert.deepEqual(cardNumbers('contact: מורה\nphone: +972 50-000-0001\nphone: +972 50-000-0001'), ['972500000001']);
  assert.deepEqual(cardNumbers('contact: מורה\nphone: 050-000-0001'), ['972500000001']);
  assert.deepEqual(cardNumbers('phone: +972 50-000-0001'), []); // plain text is not a card
  assert.deepEqual(cardNumbers('contact: מורה\nphone: 100'), []);
});
test('a teacher is added under both ids and nobody else changes', () => {
  const before = { authors: ['1', '2'], keep: ['g@g.us', '1@lid'], skip: ['972500000001@s.whatsapp.net', 'x@g.us'] };
  const r = withTeacher(before, { number: '972500000001', lid: '777:3@lid' });
  assert.deepEqual(r.authors, ['1', '2', '972500000001', '777']);
  assert.deepEqual(r.keep, ['g@g.us', '1@lid', '972500000001@s.whatsapp.net', '777@lid']);
  assert.deepEqual(r.skip, ['x@g.us']);
  assert.deepEqual(before.authors, ['1', '2']);
  assert.deepEqual(withTeacher({ ...before, ...r }, { number: '972500000001', lid: '777@lid' }).authors, r.authors); // twice is the same
});
test('without a lid the phone id alone is added; without a number nothing is', () => {
  assert.deepEqual(withTeacher({}, { number: '972500000001' }).keep, ['972500000001@s.whatsapp.net']);
  assert.throws(() => withTeacher({}, { number: '' }), /no phone number/);
});
