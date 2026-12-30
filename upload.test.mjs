import test from 'node:test';
import assert from 'node:assert/strict';
process.env.WA_DIR = process.env.WA_DIR || '/tmp';
const { filePart, fileUp } = await import('./upload.mjs');
const { _test } = await import('./cal.mjs');
const jpg = Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.from(Array.from({ length: 100000 }, (_, i) => i % 251))]);
const parts = (b, n = 40000) => Array.from({ length: Math.ceil(b.length / n) }, (_, i) => b.subarray(i * n, (i + 1) * n).toString('base64'));
test('parts in any order give the same file back, through the calendar request', async () => {
  const p = parts(jpg);
  for (const i of [2, 0, 1]) { const r = await _test.run({ op: 'filein', id: 'a1', name: 'שאלה.jpg', mime: 'image/jpeg', part: i, of: p.length, b64: p[i] }); assert.equal(r.ready, i === 1); }
  const f = fileUp('a1'); assert.deepEqual(f.buf, jpg); assert.equal(f.name, 'שאלה.jpg'); assert.equal(f.mime, 'image/jpeg');
});
test('an incomplete, unknown, old or damaged file is refused', () => {
  const p = parts(jpg); filePart({ id: 'b', mime: 'image/jpeg', part: 0, of: 3, b64: p[0] });
  assert.throws(() => fileUp('b'), /not complete/); assert.throws(() => fileUp('zz'), /no uploaded file/);
  filePart({ id: 'c', mime: 'image/png', part: 0, of: 1, b64: p[0] }); assert.throws(() => fileUp('c'), /damaged/);
  filePart({ id: 'd', mime: 'image/jpeg', part: 0, of: 1, b64: p[0] }); assert.throws(() => fileUp('d', Date.now() + 3601_000), /no uploaded file/);
});
test('bad input is refused', () => {
  const ok = { id: 'e', mime: 'image/jpeg', part: 0, of: 1, b64: 'AAAA' };
  for (const bad of [{ id: '../x' }, { mime: 'text/html' }, { part: 1 }, { of: 0 }, { of: 999 }, { b64: '' }, { b64: 'a b' }]) assert.throws(() => filePart({ ...ok, ...bad }));
});
