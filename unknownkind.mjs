// Messages of a kind newer than the WhatsApp library (29 Dec: Shimshi's 18:11 message in the physics group arrived as "a kind
// this server can't read"). The library throws away fields it doesn't know, so nothing was left to read. Here its decoder is
// wrapped: when a message comes out empty, the raw bytes are read once more. If the new field is an envelope around an
// ordinary message (WhatsApp's usual way to add a kind), that message is used; otherwise the readable words in it are kept.
const utf8 = new TextDecoder('utf-8', { fatal: true });
const HOUSEKEEPING = new Set(['messageContextInfo', 'senderKeyDistributionMessage']);
const KNOWN_ONLY = new Set([2, 35]); // the field numbers of those two

/** The top fields of a protobuf message: [{ no, type, bytes? }], or null when the bytes are not one. */
export function fields(buf) {
  const out = []; let i = 0;
  const varint = () => { let v = 0, m = 1; for (let n = 0; n < 10; n++) { if (i >= buf.length) return null; const b = buf[i++]; v += (b & 127) * m; m *= 128; if (b < 128) return v; } return null; };
  while (i < buf.length) {
    const tag = varint(); if (tag === null) return null;
    const no = Math.floor(tag / 8), type = tag % 8;
    if (!no) return null;
    if (type === 0) { if (varint() === null) return null; out.push({ no, type }); }
    else if (type === 1 || type === 5) { i += type === 1 ? 8 : 4; if (i > buf.length) return null; out.push({ no, type }); }
    else if (type === 2) { const n = varint(); if (n === null || i + n > buf.length) return null; out.push({ no, type, bytes: buf.subarray(i, i + n) }); i += n; }
    else return null;
  }
  return out;
}
function plain(b) { try { const s = utf8.decode(b); return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s) ? '' : s.trim(); } catch { return ''; } }
// ids, keys, links to encrypted files and file types are not words anybody wrote
const NOISE = /^(?:[A-Za-z0-9+/_=-]{16,}|\S+@(?:lid|g\.us|s\.whatsapp\.net|newsletter|broadcast)|https?:\/\/\S*whatsapp\.(?:net|com)\S*|\/v\/t\S+|[a-z]+\/[a-z0-9.+-]+)$/;
export function words(buf, depth = 0, out = []) {
  const f = depth < 8 ? fields(buf) : null;
  if (f?.length) { const n = out.length; for (const x of f) if (x.bytes?.length) words(x.bytes, depth + 1, out); if (out.length > n || !depth) return out; }
  const s = plain(buf);
  if (s && !NOISE.test(s) && /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(s) && !out.includes(s)) out.push(s);
  return out;
}

/** Wraps proto.Message.decode. `isReal(name)`: is this field an ordinary message (text, photo, poll ...)? */
export function readUnknownKinds(proto, isReal, log = () => {}) {
  const orig = proto.Message.decode;
  if (orig.readsUnknown) return;
  const decode = function (r, l, e) {
    const inReader = typeof r?.pos === 'number' && r.buf;
    const start = inReader ? r.pos : 0;
    const m = orig.call(this, r, l, e);
    try {
      if (Object.keys(m).some((k) => m[k] != null && !HOUSEKEEPING.has(k))) return m;
      const raw = inReader ? r.buf.subarray(start, r.pos) : r;
      const extra = (fields(raw) || []).filter((x) => !KNOWN_ONLY.has(x.no));
      if (!extra.length) return m;
      for (const x of extra) {
        const inner = x.bytes && (fields(x.bytes) || []).find((y) => y.no === 1 && y.bytes?.length);
        if (!inner) continue;
        let got = null; try { got = proto.Message.decode(inner.bytes); } catch { continue; }
        const real = Object.keys(got).find((k) => got[k] != null && isReal(k) && k !== 'conversation');
        if (real) { m[real] = got[real]; m.messageContextInfo ??= got.messageContextInfo; log(`field ${x.no} is an envelope around ${real}`); return m; }
      }
      m.unknownKind = { fields: extra.map((x) => x.no), text: extra.flatMap((x) => (x.bytes ? words(x.bytes) : [])).join('\n').slice(0, 3000) };
      log(`fields ${m.unknownKind.fields.join(',')}, ${m.unknownKind.text.length} readable characters`);
    } catch (err) { log('not read: ' + err.message); }
    return m;
  };
  decode.readsUnknown = true;
  proto.Message.decode = decode;
}
