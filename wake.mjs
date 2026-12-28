// New school messages go to Claude in the school-tracker channel (16 Dec, his "Yes" there to "Should I set up steps 1 to 3").
// How: each new school message (live, not his own) is posted as a comment on the never-merging pull request
// refaelhal/school-tracker #293, using his own GitHub key WAKE_GH_TOKEN (from the locked vault). That comment wakes
// Claude in the channel in ~3 s; Claude judges it and alerts him. A burst (several messages in a few seconds) goes as
// one comment. Only names of secrets are ever logged, never values. No key yet = nothing is sent (logged once).
import { vaultSecrets, vaultPublicKey } from './vault.mjs';
import { track, outboxAdd, inboxCopy } from './ledger.mjs';
import { statfsSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { totalmem, freemem, arch, cpus } from 'node:os';

const REPO = process.env.WAKE_REPO || 'refaelhal/school-tracker';
const PR = Number(process.env.WAKE_PR || 293);
// 24 Dec: since the Claude GitHub App got access to the repo (his 13:43), every comment the server posts on #293 wakes the
// watcher thread at once. So only teacher/staff messages (and alerts) go to #293; students' messages and his own go to
// issue #302, which wakes nobody and is read by the hourly check. Saves wakes (his "without using more tokens").
const QUIET = Number(process.env.WAKE_QUIET_ISSUE || 302);
const MAX_BODY = 60_000; // GitHub's comment limit is 65,536 characters

const queue = [];
let timer = null, sending = false, warnedNoKey = false;

const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + ' …' : s || '');
const hhmm = (ts) => new Date(ts * 1000).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
const KIND = { image: '📷 photo', video: '🎥 video', audio: '🎤 voice note', document: '📄 file', sticker: 'sticker', poll: '📊 poll', event: '📅 event', other: '❔ other kind of message' };

// 17 Dec (his "Make all six"): a photo, video, voice note or file is sent at once ("details follow"); a second note
// (followUp) brings the picture, transcript or file text when ready.
const DETAILS = new Set(['image', 'video', 'audio', 'document']);
function line(r) {
  // 17 Dec (his words): his own messages come too, marked as his, so a reply to him is read with what he asked.
  const who = r.fromMe ? '🙋 HIM (David, sent by him; context only)' : (r.from || r.author || '?');
  const head = `${r.followUp ? '↳ details for: ' : ''}**${r.chatName || r.chat}** · ${who} · ${hhmm(r.ts)}${r.edited ? ' · edited' : ''}`;
  const out = [head];
  if (r.quoted && !r.followUp) out.push('> ' + clip(r.quoted, 300).replace(/\n/g, '\n> '));
  if (KIND[r.type]) out.push(`[${KIND[r.type]}${r.fileName ? ': ' + r.fileName : ''}${!r.followUp && DETAILS.has(r.type) ? ' · details follow' : ''}]`);
  if (r.text && !r.followUp) out.push(clip(r.text, 3000));
  if (r.poll) out.push('options: ' + r.poll.join(' / '));
  if (r.transcript) out.push('transcript: ' + clip(r.transcript, 3000));
  if (r.transcribeFailed) out.push('(voice note could not be transcribed)');
  if (r.docText) out.push('file text: ' + clip(r.docText, 3000));
  if (r.shown) out.push('saved for Claude (issue #297): ' + r.shown.map((x) => `${x.name} ${x.mime} ${x.bytes} B, comments ${x.ids.join(',')}`).join('; '));
  if (r.showFailed) out.push('(picture not saved for Claude: ' + r.showFailed + ')');
  out.push(`\`msg:${r.chat}:${r.id}\``);
  return out.join('\n');
}

async function send() {
  timer = null;
  if (sending || !queue.length) return;
  const token = (vaultSecrets().WAKE_GH_TOKEN || '').trim();
  if (!token) { if (!warnedNoKey) { console.log('[wake] no WAKE_GH_TOKEN in the vault yet; not sent'); warnedNoKey = true; } queue.splice(0, Math.max(0, queue.length - 50)); return; }
  sending = true;
  const all = queue.splice(0, queue.length);
  const loud = all.filter((r) => r._teacher), quiet = all.filter((r) => !r._teacher);
  for (const [batch, target] of [[loud, PR], [quiet, QUIET]]) if (batch.length) await post(batch, target, token);
  sending = false;
  if (queue.length) timer = setTimeout(send, 1000);
}
async function post(batch, target, token) {
  let body = '<!-- school-wa v1 -->\n' + batch.map(line).join('\n\n---\n\n');
  if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY) + '\n\n(cut: too long; the full messages are saved)';
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/issues/${target}/comments`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'wa-reader', 'content-type': 'application/json' },
        body: JSON.stringify({ body }), signal: AbortSignal.timeout(20_000),
      });
      if (r.ok) {
        console.log(`[wake] sent ${batch.length} message(s) to #${target}`);
        // 27 Dec: a teacher/staff message waits on the server's unanswered list until the watcher acks it (ledger.mjs)
        // and a copy goes to the wake inbox, the one pull request the watcher thread listens to
        if (target === PR) {
          let id = 0;
          try { id = (await r.json()).id; track(id, 'msg'); } catch (e) { console.log('[wake] track: ' + e.message); }
          await inboxCopy(body, id, token);
        }
        return;
      }
      console.log(`[wake] GitHub answered ${r.status}`);
      if (r.status === 401 || r.status === 404) break; // key or PR wrong: retrying now won't help, the outbox tries later
    } catch (e) { console.log('[wake] ' + e.message); }
    await new Promise((ok) => setTimeout(ok, 2000 * 2 ** i));
  }
  // 27 Dec: never dropped any more. Kept on disk and sent again every 2-5 minutes until GitHub takes it.
  outboxAdd(target, body, target === PR ? 'msg' : '');
}

/** Queue one new school message for Claude. Sent ~3 s later, together with any others that arrive meanwhile. */
export function wakeAdd(rec) {
  if (!rec || rec.type === 'vote') return;
  queue.push(rec);
  if (!timer && !sending) timer = setTimeout(send, 3000);
}

// 16 Dec (his "It's late, the next one will take long"): once each time the server starts and WhatsApp connects, a short
// "server up" note goes to the same place. It proves the key and the path work without waiting for a school message,
// and tells Claude the server came back after a restart or outage. Not a school message: Claude doesn't alert on it.
// The hello also carries this server's PUBLIC key and the NAMES of secrets it holds (never values), so school-tracker's
// wa-vault workflow can lock a secret for it right here on the pull request, with no app or tunnel in between.
function lockNote() {
  try {
    const have = Object.keys(vaultSecrets());
    return `<details><summary>Lock key (public)</summary>\n\nHolds: ${have.join(', ') || 'nothing'}\n\n\`\`\`pem\n${vaultPublicKey().trim()}\n\`\`\`\n</details>`;
  } catch (e) { return ''; }
}
// 16 Dec (his "check every limit everything we use has"): the hello also says when the GitHub key expires (a
// fine-grained key stops working on that date and the whole path goes quiet), plus disk, memory and the video tool.
async function limitsNote(token) {
  const out = [];
  try {
    const r = await fetch('https://api.github.com/rate_limit', { headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'wa-reader' }, signal: AbortSignal.timeout(15_000) });
    const exp = r.headers.get('github-authentication-token-expiration');
    out.push('GitHub key expires: ' + (exp || 'never (no date set)'));
    out.push(`GitHub calls left this hour: ${r.headers.get('x-ratelimit-remaining')}/${r.headers.get('x-ratelimit-limit')}`);
  } catch (e) { out.push('GitHub key expiry: could not check'); }
  try { const f = statfsSync(process.env.WA_DIR || '/tmp'); out.push(`Disk free: ${(f.bavail * f.bsize / 1e9).toFixed(1)} of ${(f.blocks * f.bsize / 1e9).toFixed(1)} GB`); } catch {}
  out.push(await serverType());
  try { out.push(`Database: ${(statSync(process.env.DB_FILE || '/home/wa/app.sqlite').size / 1e6).toFixed(0)} MB`); } catch {}
  out.push(`Memory free: ${(freemem() / 1e6).toFixed(0)} of ${(totalmem() / 1e6).toFixed(0)} MB`);
  out.push(`Memory guard (keep-active): ${guardRunning() ? 'still running' : 'gone'}`);
  try { execFileSync('python3', ['-c', 'import imageio_ffmpeg; imageio_ffmpeg.get_ffmpeg_exe()'], { timeout: 20_000, stdio: 'ignore' }); out.push('Video tool: ready'); } catch { out.push('Video tool: not installed yet'); }
  return out.join('\n');
}
// 17 Dec: which Oracle server type this is (from the server's own metadata), so the idle guard can be set right.
// 17 Dec (his "Remove it anyway"): say whether the old root memory guard still runs, so its removal can be checked.
function guardRunning() {
  try {
    for (const d of readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try { if (readFileSync(`/proc/${d}/cmdline`, 'utf8').includes('keep-active.py')) return true; } catch {}
    }
  } catch {}
  return false;
}

async function serverType() {
  try {
    const r = await fetch('http://169.254.169.254/opc/v2/instance/shape', { headers: { authorization: 'Bearer Oracle' }, signal: AbortSignal.timeout(5_000) });
    return `Server type: ${(await r.text()).trim()} (${arch()}, ${cpus().length} CPU)`;
  } catch { return `Server type: unknown (${arch()}, ${cpus().length} CPU)`; }
}
let helloSent = false;
/** After a watchdog-forced reconnect (zombie socket), hello again so Claude knows it recovered. */
export function wakeHelloAgain() { helloSent = false; return wakeHello(); }
export async function wakeHello() {
  if (helloSent) return;
  const token = (vaultSecrets().WAKE_GH_TOKEN || '').trim();
  if (!token) return;
  helloSent = true;
  const at = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/issues/${PR}/comments`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'wa-reader', 'content-type': 'application/json' },
      body: JSON.stringify({ body: `<!-- school-wa v1 hello -->\nServer up: WhatsApp connected at ${at} (Israel). Not a school message.\n\n` + (await limitsNote(token)) + '\n\n' + lockNote() }), signal: AbortSignal.timeout(20_000),
    });
    console.log('[wake] hello ' + r.status);
  } catch (e) { console.log('[wake] hello ' + e.message); }
}

// One-time muse-cal discovery (20 Dec, see muse-cal.mjs): while MUSE_WA_JID is unset, a live message with
// the discovery token makes us post only the sender chat JID + timestamp here, so Muse can configure the
// vault. Same key/path as every other comment on PR #293; no message content is included.
export async function postDiscover(chat, ts) {
  const token = (vaultSecrets().WAKE_GH_TOKEN || '').trim();
  if (!token) { console.log('[wake] discovery: no WAKE_GH_TOKEN in the vault yet; not sent'); return false; }
  const when = new Date((Number(ts) || Math.floor(Date.now() / 1000)) * 1000).toISOString();
  const body = `<!-- muse-cal-discover v1 -->\nMuse WhatsApp chat JID: \`${chat}\`\nMessage timestamp: ${when}\nNot a school message. Set this as MUSE_WA_JID in the vault to enable the muse-cal route; discovery then turns off.`;
  const r = await fetch(`https://api.github.com/repos/${REPO}/issues/${PR}/comments`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'wa-reader', 'content-type': 'application/json' },
    body: JSON.stringify({ body }), signal: AbortSignal.timeout(20_000),
  });
  console.log('[wake] discovery ' + r.status);
  return r.ok;
}
