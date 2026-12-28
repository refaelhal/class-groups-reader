// Poll votes in the school groups (28 Dec, his words: "תעשה שאתה רואה הצבעות").
// A vote is encrypted with the poll's secret, so the secret and options of every school poll are kept on this server for
// 14 days, votes are opened here, and only the TOTAL per option leaves the server (plus how a teacher voted). Who among
// the students voted for what stays in the file here and is never posted.
import { createHash } from 'node:crypto';

export const KEEP_DAYS = 14;
const hashOf = (o) => createHash('sha256').update(Buffer.from(o)).digest('hex');
const plain = (j) => String(j || '').replace(/:\d+(?=@)/, ''); // without the device number
const num = (v) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v) || 0);

/** One person can appear under a phone id and a "lid" id: link() learns the pairs, all() gives every known id of a person. */
export function idBook() {
  const map = new Map();
  return {
    link(ids) {
      const set = new Set(ids.filter(Boolean).map(plain));
      if (set.size < 2) return;
      for (const i of [...set]) for (const x of map.get(i) || []) set.add(x);
      for (const i of set) map.set(i, set);
    },
    all(ids) {
      const out = new Set();
      for (const i of ids.filter(Boolean).map(plain)) { out.add(i); for (const x of map.get(i) || []) out.add(x); }
      return [...out];
    },
  };
}

/** Adds a poll to the store, or completes one that is already there. `live`: it arrived the moment it was sent. */
export function addPoll(store, id, { chat, chatName = '', from = '', ts, title = '', options = [], secret = '', creators = [], live = false }, now = Date.now()) {
  const p = (store[id] ??= { chat, ts, title, options, creators: [], votes: [], addedAt: now, ...(live && now / 1000 - ts < 180 ? { whole: true } : {}) });
  p.votes ??= []; p.addedAt ??= now;
  p.chatName = chatName || p.chatName || ''; p.from = from || p.from || '';
  if (options.length > (p.options || []).length) p.options = options;
  if (!p.secret && secret) p.secret = secret;
  p.creators = [...new Set([...(p.creators || []), ...creators.filter(Boolean).map(plain)])];
  for (const [k, v] of Object.entries(store)) if ((v.ts || 0) < now / 1000 - KEEP_DAYS * 86400) delete store[k];
  return p;
}

/** Opens one encrypted vote; tries every known id of the poll's sender and of the voter. -> option hashes, or null. */
export function openVote(p, pollId, vote, voters, creators, decrypt) {
  if (!p?.secret || !vote?.encPayload) return null;
  const pollEncKey = Buffer.from(p.secret, 'base64');
  for (const pollCreatorJid of creators) for (const voterJid of voters) {
    try { return (decrypt(vote, { pollEncKey, pollCreatorJid, pollMsgId: pollId, voterJid }).selectedOptions || []).map((h) => Buffer.from(h).toString('hex')); } catch {}
  }
  return null;
}

/** The newest vote of a person replaces the earlier one; an empty one is a withdrawn vote. -> did anything change? */
export function setVote(p, { ids, hashes, ts }, now = Date.now()) {
  p.votes ??= [];
  ids = ids.map(plain);
  if (!ids.length) return false;
  const t = num(ts), mine = p.votes.filter((v) => v.ids.some((i) => ids.includes(i)));
  const newest = mine.reduce((a, v) => (!a || v.ts > a.ts ? v : a), null);
  const next = newest && newest.ts > t ? newest : { h: hashes, ts: t };
  const merged = { ids: [...new Set([...ids, ...mine.flatMap((v) => v.ids)])], h: next.h, ts: next.ts };
  const changed = mine.length !== 1 || [...mine[0].h].sort().join() !== [...merged.h].sort().join();
  p.votes = [...p.votes.filter((v) => !mine.includes(v)), merged];
  if (changed) p.changedAt = now;
  return changed;
}

/** The votes his phone sends together with the poll in a history sync (already opened by the phone). -> how many */
export function addHistoryVotes(p, updates, idsOf, now = Date.now()) {
  let n = 0;
  for (const u of updates || []) {
    if (!u?.vote || !u.pollUpdateMessageKey) continue;
    setVote(p, { ids: idsOf(u.pollUpdateMessageKey), hashes: (u.vote.selectedOptions || []).map((h) => Buffer.from(h).toString('hex')), ts: u.senderTimestampMs }, now);
    n++;
  }
  if (n) p.phoneAt = now;
  return n;
}

const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
const day = (ms) => new Date(ms).toLocaleDateString('en-GB', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit' });

/** What may leave the server: totals only, and a teacher's own vote. */
export function summary(id, p, isTeacher = () => false) {
  const name = Object.fromEntries((p.options || []).map((o) => [hashOf(o), o]));
  const totals = Object.fromEntries((p.options || []).map((o) => [o, 0]));
  let voters = 0, unknown = 0; const teacherVoted = [];
  for (const v of p.votes || []) {
    if (!v.h.length) continue;
    voters++;
    const chosen = v.h.map((h) => name[h]).filter(Boolean);
    if (chosen.length < v.h.length) unknown++;
    for (const o of chosen) totals[o]++;
    if (isTeacher(v.ids)) teacherVoted.push(chosen.join(' + '));
  }
  const counted = p.whole ? 'from the start' : p.phoneAt ? `phone's copy of ${hhmm(p.phoneAt)} plus votes since` : `ONLY votes since ${day(p.addedAt)} ${hhmm(p.addedAt)}; earlier ones are missing`;
  return { id, chat: p.chatName || p.chat, from: p.from || '', sent: `${day(p.ts * 1000)} ${hhmm(p.ts * 1000)}`, title: p.title, totals, voters, ...(unknown ? { unknownOption: unknown } : {}), teacherVoted, counted, canReadVotes: !!p.secret, changedAt: p.changedAt ? `${day(p.changedAt)} ${hhmm(p.changedAt)}` : null };
}
export function summaries(store, isTeacher, { q = '', days = KEEP_DAYS, activeHours = 0 } = {}, now = Date.now()) {
  return Object.entries(store)
    .filter(([, p]) => p.ts * 1000 > now - days * 86400_000 && (!q || (p.title + ' ' + (p.chatName || '')).includes(q)) && (!activeHours || Math.max(p.ts * 1000, p.changedAt || 0) > now - activeHours * 3600_000))
    .sort((a, b) => b[1].ts - a[1].ts).map(([id, p]) => summary(id, p, isTeacher));
}
/** One line per poll for the heartbeat text. */
export const lineOf = (s) => `Poll ${s.sent} · ${s.chat} · ${s.from}: "${String(s.title).slice(0, 120).replace(/\s+/g, ' ')}" -> ${Object.entries(s.totals).map(([o, n]) => `${o.replace(/\s+/g, ' ')}: ${n}`).join(' / ')} (${s.voters} voted${s.teacherVoted.length ? '; teacher voted: ' + s.teacherVoted.join(', ') : ''}; counted ${s.counted}${s.canReadVotes ? '' : "; new votes can't be opened"})`;
