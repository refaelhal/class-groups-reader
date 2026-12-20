import test from 'node:test';
import assert from 'node:assert/strict';
process.env.WA_DIR = '/tmp';
const { _test } = await import('./cal.mjs');
const buf = Buffer.from(Array.from({ length: 100000 }, (_, i) => i % 251));
_test.setHooks({ getFile: async () => ({ name: 'x.pdf', mime: 'application/pdf', buf, source: 'disk' }) });
test('filebin chunks reassemble exactly', async () => {
  let offset = 0, parts = [];
  for (;;) {
    const r = await _test.run({ op: 'filebin', msg: 'msg:123@g.us:ABC', offset, budget: 30000 });
    assert.equal(r.bytes, 100000); assert.ok(r.b64.length <= 30000);
    parts.push(Buffer.from(r.b64, 'base64'));
    if (r.next == null) break; offset = r.next;
  }
  assert.deepEqual(Buffer.concat(parts), buf);
});
test('filebin rejects missing source', async () => {
  await assert.rejects(() => _test.run({ op: 'filebin' }), /needs msg/);
});
