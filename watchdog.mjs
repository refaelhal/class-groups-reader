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

export const FULL_SYNC_MIN_INTERVAL_MS = 20 * 60_000; // full-history-on-demand is heavy for his phone: at most this often
export const ANCHOR_FETCH_MIN_INTERVAL_MS = 60 * 60_000; // per-chat real-anchor history ask cadence in the sweep
export const GAP_FILL_MIN_GAP_S = 600; // a live message >10 min after the previous one in that chat may hide a gap before it

/**
 * Decide whether a message found via history sync / append backlog was missed and must be forwarded.
 * 21 Dec fix2: the old rule (ts strictly after the last forwarded message) can never recover a missed
 * message that is OLDER than a later message that did arrive live, and it dropped a missed message in
 * the same second as the last forwarded one. Now: watermark rule as before, PLUS gap-fill — a message
 * from after seen-recording began (seenSince, seconds) whose id was never forwarded live is missed,
 * wherever it sits relative to the watermark. Messages from before seen-recording began keep the
 * watermark rule only, so deploying this never replays old history.
 */
export function historyDecision({ id, ts, lastTs = 0, lastId = '', seenIds = null, seenSince = 0, now, maxAgeMs = CATCHUP_MAX_AGE_MS }) {
  const t = Number(ts) * 1000;
  if (!t || t > now + 60_000) return false;
  const ageLimit = lastTs > 0 ? maxAgeMs : 12 * 3600_000; // no anchor for a chat: only recent, never replay its whole history
  if (now - t >= ageLimit) return false;
  if (seenIds && id && seenIds.has(id)) return false; // already forwarded (live or earlier catch-up)
  if (t > lastTs * 1000) return true; // newer than anything forwarded: missed (or same-second, below)
  if (t === lastTs * 1000 && id && id !== lastId) return true; // same second as last forwarded, different message
  // Gap-fill: arrived after seen-recording began and never forwarded => it was missed, even though a
  // newer message in the same chat did arrive. Before seen-recording began we cannot prove that.
  return !!(seenSince && Number(ts) >= seenSince && id && !(seenIds && seenIds.has(id)));
}

/** Throttle for the heavy full-history-on-demand request. */
export function shouldRequestFullSync({ now, lastAt = 0, minIntervalMs = FULL_SYNC_MIN_INTERVAL_MS }) {
  return now - lastAt >= minIntervalMs;
}

/**
 * Peer-data-operation request asking his phone for a full/recent history sync on demand
 * (FULL_HISTORY_SYNC_ON_DEMAND = 6 in WAProto PeerDataOperationRequestType, Baileys 7.0.0).
 * Unlike fetchMessageHistory (older-than-anchor only, and the anchor must be a real message),
 * this asks the phone to re-send recent history including the newest messages of each chat —
 * the only route that can recover a missed message that is still the newest in its chat.
 * Config mirrors what Baileys registers with syncFullHistory, with group history and
 * on-demand readiness switched on and the window bounded to a week.
 */
export function buildFullHistorySyncRequest(requestId) {
  return {
    peerDataOperationRequestType: 6, // FULL_HISTORY_SYNC_ON_DEMAND
    fullHistorySyncOnDemandRequest: {
      requestMetadata: { requestId },
      historySyncConfig: {
        storageQuotaMb: 10240,
        inlineInitialPayloadInE2EeMsg: true,
        recentSyncDaysLimit: 7,
        fullSyncDaysLimit: 7,
        fullSyncSizeMbLimit: 200,
        thumbnailSyncDaysLimit: 7,
        supportCallLogHistory: false,
        supportBotUserAgentChatHistory: true,
        supportCagReactionsAndPolls: true,
        supportBizHostedMsg: true,
        supportRecentSyncChunkMessageCountTuning: true,
        supportHostedGroupMsg: true,
        supportFbidBotChatHistory: true,
        supportMessageAssociation: true,
        supportGroupHistory: true,
        onDemandReady: true,
        completeOnDemandReady: true,
      },
    },
  };
}
