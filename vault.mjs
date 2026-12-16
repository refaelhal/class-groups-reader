// Locked secrets for the always-on server (16 Dec, his "Update the reader" in the school-tracker channel).
// The plan: the server alone talks to GitHub (one key) and later to Apple Calendar, with no Cloudflare in between.
// How a secret reaches this server without anyone seeing it:
//   1. Here, once: make an RSA key pair. The private half never leaves this server (VAULT_DIR, mode 600).
//   2. Publish the public half as 'vault-pub' (with the NAMES of secrets already held, never values).
//   3. A one-time GitHub run in school-tracker locks the secret with that public half and saves it as 'vault-box'.
//   4. Here: open the box with the private half, save the values in VAULT_DIR/secrets.json (mode 600), delete the box.
// Only names are ever logged or published.
import { generateKeyPairSync, privateDecrypt, createDecipheriv, constants } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const DIR = process.env.VAULT_DIR || dirname(process.env.DB_FILE || '/home/wa/app.sqlite') + '/vault';

/** The secrets this server holds, as { NAME: value }. Empty when none yet. */
export function vaultSecrets() {
  try { return JSON.parse(readFileSync(DIR + '/secrets.json', 'utf8')); } catch { return {}; }
}

/** Opens a box made by school-tracker's scripts/wa-vault.mjs: { key, iv, ct, tag } (base64). */
export function openBox(box, privatePem) {
  const aes = privateDecrypt({ key: privatePem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(box.key, 'base64'));
  const d = createDecipheriv('aes-256-gcm', aes, Buffer.from(box.iv, 'base64'));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]).toString('utf8'));
}

/** Makes the key pair once (private half never leaves this server) and returns the public half as PEM. */
export function vaultPublicKey() {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  if (!existsSync(DIR + '/key.pem')) {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    writeFileSync(DIR + '/key.pem', privateKey, { mode: 0o600 });
    writeFileSync(DIR + '/pub.pem', publicKey);
    console.log('[vault] new key pair made');
  }
  return readFileSync(DIR + '/pub.pem', 'utf8');
}

/** 16 Dec 21:35: the same handoff through pull request #293, with no app or tunnel in between.
 *  Saves the opened values and returns their NAMES only. */
export function vaultAdd(box) {
  vaultPublicKey();
  const add = openBox(box, readFileSync(DIR + '/key.pem', 'utf8'));
  writeFileSync(DIR + '/secrets.json', JSON.stringify({ ...vaultSecrets(), ...add }), { mode: 0o600 });
  return Object.keys(add);
}

export function startVault({ appKey, appUrl }) {
  if (!appKey) return;
  const call = async (path, init = {}) => {
    const r = await fetch(appUrl + path, { ...init, headers: { authorization: 'Bearer ' + appKey, 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(path.split('?')[0] + ' ' + r.status);
    return r.json();
  };
  const get = async (k) => (await call(`/api/wa/list?order=k&prefix=${encodeURIComponent(k)}&since=0&limit=5`)).rows?.find((r) => r.k === k)?.v;
  const publish = (del = []) => call('/api/wa/put', { method: 'POST', body: JSON.stringify({
    items: [{ k: 'vault-pub', v: JSON.stringify({ pem: readFileSync(DIR + '/pub.pem', 'utf8'), have: Object.keys(vaultSecrets()), at: new Date().toISOString() }) }], del,
  }) });

  vaultPublicKey();
  let published = false;
  const tick = async () => {
    try {
      if (!published) { await publish(); published = true; }
      const raw = await get('vault-box');
      if (!raw) return;
      const add = openBox(JSON.parse(raw), readFileSync(DIR + '/key.pem', 'utf8'));
      writeFileSync(DIR + '/secrets.json', JSON.stringify({ ...vaultSecrets(), ...add }), { mode: 0o600 });
      await publish(['vault-box']);
      console.log('[vault] saved: ' + Object.keys(add).join(', '));
    } catch (e) { console.log('[vault] ' + e.message); }
  };
  tick();
  setInterval(tick, 2 * 60_000).unref?.(); // one cheap read every 2 min
}
