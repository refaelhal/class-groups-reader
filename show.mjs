// Lets Claude SEE school photos and videos (16 Dec, his "Yes" in the school-tracker channel to "the server saves each
// photo, plus a few frames from each video, in your private repo so I can look at them").
// How: the picture is posted, in base64 parts, as comments on issue #297 "Photo store for Claude" in the private repo
// refaelhal/school-tracker, with the same key the server already holds (WAKE_GH_TOKEN, Issues read/write). Claude is
// not subscribed to that issue, so the parts don't wake it; the message's own wake comment lists the comment ids, and
// Claude joins them back into the picture. A video becomes 4 still frames (and its sound is transcribed elsewhere).
// ffmpeg comes from the imageio-ffmpeg Python package (requirements.txt), so nothing is installed on the server by hand.
// Only counts and sizes are ever logged, never content.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { vaultSecrets } from './vault.mjs';

const REPO = process.env.WAKE_REPO || 'refaelhal/school-tracker';
const ISSUE = Number(process.env.SHOW_ISSUE || 297);
const CHUNK = 60_000;      // base64 characters per comment (GitHub's limit is 65,536)
const KEEP_AS_IS = 600_000; // photos up to this size go as they are; bigger ones are shrunk to 1600 px first
const MAX_IN = 40_000_000;

let ff;
function ffmpeg() {
  if (ff !== undefined) return ff;
  try {
    ff = execFileSync('python3', ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], { encoding: 'utf8', timeout: 30_000 }).trim() || null;
  } catch { ff = undefined; return null; } // not installed yet (the server installs it from requirements.txt): try again next time
  return ff;
}

function run(args, ms = 120_000) {
  const exe = ffmpeg();
  if (!exe) return Promise.resolve({ code: -1, err: 'no ffmpeg yet' });
  return new Promise((ok) => {
    const p = spawn(exe, ['-hide_banner', '-loglevel', 'info', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { if (err.length < 20_000) err += d; });
    const t = setTimeout(() => p.kill('SIGKILL'), ms);
    p.on('close', (code) => { clearTimeout(t); ok({ code, err }); });
    p.on('error', (e) => { clearTimeout(t); ok({ code: -1, err: e.message }); });
  });
}

const tmp = (ext) => `/tmp/wa-show-${randomBytes(6).toString('hex')}.${ext}`;

async function shrink(buf) {
  const a = tmp('in'), b = tmp('jpg');
  writeFileSync(a, buf);
  try {
    const r = await run(['-y', '-i', a, '-vf', "scale='min(1600,iw)':-2", '-q:v', '5', '-frames:v', '1', b]);
    return r.code === 0 && existsSync(b) ? readFileSync(b) : null;
  } finally { rmSync(a, { force: true }); rmSync(b, { force: true }); }
}

async function frames(buf) {
  const a = tmp('mp4');
  writeFileSync(a, buf);
  const out = [];
  try {
    const probe = await run(['-i', a], 30_000); // exits with an error (no output given) but prints the duration
    const m = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.err);
    const dur = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
    const times = dur > 1 ? [0.1, 0.35, 0.6, 0.85].map((f) => (dur * f).toFixed(2)) : ['0'];
    for (const t of times) {
      const b = tmp('jpg');
      const r = await run(['-y', '-ss', t, '-i', a, '-vf', "scale='min(1280,iw)':-2", '-q:v', '5', '-frames:v', '1', b], 60_000);
      if (r.code === 0 && existsSync(b)) out.push({ name: `frame at ${Math.round(Number(t))}s`, buf: readFileSync(b) });
      rmSync(b, { force: true });
    }
  } finally { rmSync(a, { force: true }); }
  return out;
}

async function post(token, body) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/issues/${ISSUE}/comments`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'wa-reader', 'content-type': 'application/json' },
        body: JSON.stringify({ body }), signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) return (await r.json()).id;
      console.log(`[show] GitHub answered ${r.status}`);
      if (r.status === 401 || r.status === 404 || r.status === 422) return null;
      await new Promise((ok) => setTimeout(ok, r.status === 403 || r.status === 429 ? 60_000 : 3000 * 2 ** i)); // slow down when GitHub asks
    } catch (e) { console.log('[show] ' + e.message); await new Promise((ok) => setTimeout(ok, 3000 * 2 ** i)); }
  }
  return null;
}

async function upload(token, key, name, mime, buf) {
  const b64 = buf.toString('base64'), n = Math.ceil(b64.length / CHUNK), ids = [];
  for (let i = 0; i < n; i++) {
    const id = await post(token, `<!-- school-media v1 -->\nkey: ${key}\nname: ${name}\nmime: ${mime}\npart: ${i + 1}/${n}\n\n\`\`\`\n${b64.slice(i * CHUNK, (i + 1) * CHUNK)}\n\`\`\``);
    if (!id) return null;
    ids.push(id);
    await new Promise((ok) => setTimeout(ok, 800)); // gentle: GitHub limits how fast comments can be made
  }
  return { name, mime, bytes: buf.length, ids };
}

/**
 * Saves a new school photo / video's frames for Claude. Sets rec.shown = [{ name, mime, bytes, ids }] (comment ids on
 * the photo-store issue), or rec.showFailed = reason. Never throws.
 */
export async function showMedia(rec, key, buf, mime) {
  try {
    const token = (vaultSecrets().WAKE_GH_TOKEN || '').trim();
    if (!token) { rec.showFailed = 'no GitHub key on the server'; return; }
    if (buf.length > MAX_IN) { rec.showFailed = 'too big'; return; }
    let pics = [];
    if (rec.type === 'video') {
      pics = await frames(buf);
      if (!pics.length) { rec.showFailed = ffmpeg() ? 'could not take frames' : 'video tool still installing'; return; }
    } else {
      let b = buf, m = mime || 'image/jpeg';
      if (b.length > KEEP_AS_IS) { const s = await shrink(b); if (s) { b = s; m = 'image/jpeg'; } else if (b.length > 2_000_000) { rec.showFailed = 'too big to send'; return; } }
      pics = [{ name: 'photo', buf: b, mime: m }];
    }
    const shown = [];
    for (const p of pics) {
      const u = await upload(token, key, p.name, p.mime || 'image/jpeg', p.buf);
      if (u) shown.push(u);
    }
    if (shown.length) rec.shown = shown; else rec.showFailed = 'GitHub refused it';
    console.log(`[show] saved ${shown.length} picture(s), ${shown.reduce((s, x) => s + x.ids.length, 0)} part(s)`);
  } catch (e) { rec.showFailed = 'error'; console.log('[show] ' + e.message); }
}
