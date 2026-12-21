// Zombie-socket watchdog (21 Dec 2026, his "make sure this never happens again"):
// On 20 Dec the WhatsApp socket stayed "open" from 15:52 but delivered nothing for
// hours, so a teacher's message about tomorrow's exam times never arrived. A quiet
// night looks the same as a zombie from message traffic alone, so the reader also
// probes with a light round-trip query: probe success = socket alive even if no
// school message arrives; repeated probe failure, or total silence (no event and
// no successful probe) past the limit, forces a reconnect with backoff.
export const SILENCE_MS = 45 * 60_000; // no WhatsApp EVENT for this long = delivery zombie (probe success does NOT count: 21 Dec probes passed while no message arrived all morning)
export const SWEEP_MS = 5 * 60_000; // periodic history catch-up sweep, not only on reconnect
export const CATCHUP_MAX_AGE_MS = 72 * 3600_000; // missed messages up to 3 days old are still forwarded
export const PROBE_MS = 10 * 60_000; // round-trip probe cadence while open
export const PROBE_TIMEOUT_MS = 20_000;
export const MAX_PROBE_FAILS = 2; // consecutive failed probes before reconnect

/** Exponential backoff between watchdog-forced reconnects: 3s, 15s, 60s, then 5m cap. */
export function backoffMs(attempt) {
  const steps = [3_000, 15_000, 60_000, 300_000];
  return steps[Math.min(Math.max(attempt, 0), steps.length - 1)];
}

/**
 * Decide whether the open socket looks like a zombie.
 * lastBeat = last WhatsApp event OR last successful probe, whichever is newer.
 */
export function isZombie({ now, lastBeat, isOpen, probeFails = 0, silenceMs = SILENCE_MS, maxProbeFails = MAX_PROBE_FAILS }) {
  if (!isOpen) return false; // a closed socket already reconnects via connection.update
  if (probeFails >= maxProbeFails) return true;
  return now - lastBeat > silenceMs;
}

/** A message found by catch-up history fetch is new only if it is after the last forwarded one. */
export function isCatchUpNew({ ts, lastTs = 0, now, maxAgeMs = CATCHUP_MAX_AGE_MS }) {
  const t = Number(ts) * 1000;
  const ageLimit = lastTs > 0 ? maxAgeMs : 12 * 3600_000; // no anchor for a chat: only recent, never replay its whole history
  return t > lastTs * 1000 && t <= now + 60_000 && now - t < ageLimit;
}
