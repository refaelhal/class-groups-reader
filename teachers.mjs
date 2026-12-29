// Adding one teacher (29 Dec, on David's word): who counts as a teacher was a list the watcher had to send whole, with
// the numbers in a GitHub comment. Now the number is taken from a contact card that is already saved on this server, so
// it is never written anywhere else, and one person is added without touching the others.

const digits = (j) => String(j || '').split('@')[0].split(':')[0].replace(/\D/g, '');

/** Phone numbers in the saved text of a contact card (msgkind.mjs writes it as "contact: name" + "phone: number" lines). */
export function cardNumbers(text) {
  if (!/^contact: /m.test(String(text || ''))) return [];
  const out = new Set();
  for (const m of String(text).matchAll(/^phone: (.+)$/gm)) {
    let d = m[1].replace(/\D/g, '');
    if (d.startsWith('00')) d = d.slice(2);
    if (/^0\d{8,9}$/.test(d)) d = '972' + d.slice(1); // a local Israeli number
    if (d.length >= 10 && d.length <= 15) out.add(d);
  }
  return [...out];
}

/** The lists with this person added. A person has two ids (phone and "lid"), and either can sign a message. */
export function withTeacher({ authors = [], keep = [], skip = [] }, { number, lid = '' }) {
  if (!/^\d{10,15}$/.test(number || '')) throw new Error('no phone number for this teacher');
  const jids = [number + '@s.whatsapp.net', ...(digits(lid) ? [digits(lid) + '@lid'] : [])];
  const add = (list, xs) => [...new Set([...list, ...xs])];
  return { authors: add(authors, jids.map(digits)), keep: add(keep, jids), skip: skip.filter((j) => !jids.includes(j)), jids };
}
