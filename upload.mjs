// 30 Dec: files Claude prepared itself (a homework page cut out of a booklet) can go on a calendar event, not only
// files that came in a WhatsApp message. They arrive in parts, inside calendar requests: {op:'filein', id, name, mime,
// part, of, b64}. Kept in memory only, for one hour, and used by attachMsg as {up:<id>, name}.
const MAX_PARTS = 80, MAX_BYTES = 6_000_000, MAX_FILES = 20, TTL = 3600_000;
const MIMES = new Set(['image/jpeg', 'image/png', 'application/pdf']);
const files = new Map();
const sweep = (now) => { for (const [k, f] of files) if (now - f.at > TTL) files.delete(k); };
const goodMagic = (mime, b) => mime === 'application/pdf' ? b.subarray(0, 5).toString('latin1') === '%PDF-'
  : mime === 'image/png' ? b.subarray(0, 4).toString('hex') === '89504e47' : b.subarray(0, 3).toString('hex') === 'ffd8ff';

export function filePart(o, now = Date.now()) {
  sweep(now);
  const id = String(o.id || ''), part = Number(o.part), of = Number(o.of), b64 = String(o.b64 || '');
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(id)) throw new Error('filein needs an id (letters, digits, - and _)');
  if (!MIMES.has(o.mime)) throw new Error('filein takes only jpg, png or pdf');
  if (!(Number.isInteger(of) && of >= 1 && of <= MAX_PARTS && Number.isInteger(part) && part >= 0 && part < of)) throw new Error('bad part number');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error('bad file data');
  let f = files.get(id);
  if (!f || f.of !== of || f.mime !== o.mime) {
    if (!f && files.size >= MAX_FILES) throw new Error('too many files are waiting');
    f = { of, mime: o.mime, name: String(o.name || 'file').slice(0, 120), parts: new Map(), at: now };
    files.set(id, f);
  }
  f.parts.set(part, Buffer.from(b64, 'base64')); f.at = now;
  const bytes = [...f.parts.values()].reduce((n, b) => n + b.length, 0);
  if (bytes > MAX_BYTES) { files.delete(id); throw new Error('the file is too big'); }
  return { id, have: f.parts.size, of, bytes, ready: f.parts.size === of };
}
export function fileUp(id, now = Date.now()) {
  sweep(now);
  const f = files.get(String(id || ''));
  if (!f) throw new Error('no uploaded file "' + id + '" (it is kept for one hour)');
  if (f.parts.size !== f.of) throw new Error(`file "${id}" is not complete (${f.parts.size}/${f.of} parts)`);
  const buf = Buffer.concat(Array.from({ length: f.of }, (_, i) => f.parts.get(i)));
  if (!goodMagic(f.mime, buf)) throw new Error(`file "${id}" is damaged`);
  return { name: f.name, mime: f.mime, buf, source: 'upload' };
}
