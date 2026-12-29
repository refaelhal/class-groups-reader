// What kind of WhatsApp message is this, and what does it say?
// 28 Dec: a poll in the physics group (~18:24, the one that settled tomorrow's quiz) never reached Claude. WhatsApp now sends
// polls as pollCreationMessageV4/V5/V6, the reader only knew the first three, and any kind it didn't know was dropped without
// a word. Now: every poll version is known, wrapped messages are opened first, and a message of an unknown kind is
// passed on with whatever text it has (or a "can't read it, open the group" note) instead of disappearing.

export const TYPES = {
  conversation: 'text', extendedTextMessage: 'text', imageMessage: 'image', videoMessage: 'video', ptvMessage: 'video',
  documentMessage: 'document', audioMessage: 'audio', stickerMessage: 'sticker',
  pollCreationMessage: 'poll', pollCreationMessageV2: 'poll', pollCreationMessageV3: 'poll', pollCreationMessageV4: 'poll', pollCreationMessageV5: 'poll', pollCreationMessageV6: 'poll',
  eventMessage: 'event', locationMessage: 'location', liveLocationMessage: 'location', contactMessage: 'contact',
};
// Envelopes: { message: <the real message> }
const WRAPPERS = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage',
  'groupMentionedMessage', 'botInvokeMessage', 'botForwardedMessage', 'botTaskMessage', 'lottieStickerMessage', 'questionMessage', 'questionReplyMessage',
  'pollCreationMessageV4', 'pollCreationMessageV6', 'groupStatusMessage', 'groupStatusMessageV2'];
// WhatsApp's own housekeeping, reactions, votes, and copies of something that also arrives by itself: never a message to read.
const SILENT = new Set(['messageContextInfo', 'protocolMessage', 'senderKeyDistributionMessage', 'fastRatchetKeySenderKeyDistributionMessage',
  'reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'encEventResponseMessage', 'keepInChatMessage', 'pinInChatMessage', 'albumMessage',
  'associatedChildMessage', 'pollCreationOptionImageMessage', 'eventCoverImage', 'secretEncryptedMessage', 'deviceSentMessage', 'placeholderMessage',
  'messageHistoryBundle', 'messageHistoryNotice', 'stickerSyncRmrMessage', 'callLogMesssage', 'limitSharingMessage', 'statusNotificationMessage', 'editedMessage']);
export const UNREADABLE = "(a kind of message this server can't read yet: open the group on the phone to see it)";

export function unwrap(message) {
  let msg = message || {};
  for (let i = 0; i < 6; i++) {
    const w = WRAPPERS.find((k) => msg[k]?.message);
    if (!w) break;
    msg = msg[w].message;
  }
  return msg;
}

const TEXT_KEYS = new Set(['conversation', 'text', 'caption', 'body', 'title', 'subtitle', 'description', 'contentText', 'footerText', 'name', 'groupName', 'displayName', 'displayText', 'optionName']);
function deepText(o, depth = 0, out = []) {
  if (!o || typeof o !== 'object' || depth > 6 || o instanceof Uint8Array) return out;
  for (const [k, v] of Object.entries(o)) {
    if (k === 'contextInfo' || k === 'messageContextInfo') continue;
    if (typeof v === 'string') { if (TEXT_KEYS.has(k) && v.trim() && !out.includes(v)) out.push(v); }
    else if (v && typeof v === 'object') deepText(v, depth + 1, out);
  }
  return out;
}
const when = (t) => { const n = Number(t); return n ? new Date(n * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' }) : ''; };

/** -> null (nothing to read) or { kind, type, body, text, options?, unreadable? }. `message` must already be unwrapped. */
export function classify(msg) {
  const keys = Object.keys(msg || {}).filter((k) => msg[k] !== null && msg[k] !== undefined);
  const kind = keys.find((k) => TYPES[k]);
  if (kind) {
    const body = msg[kind], type = TYPES[kind];
    let text = typeof body === 'string' ? body : body.text || body.caption || body.name || '';
    // 21 Dec (his "every kind of thing"): a contact card and a location carry their details as text, so Claude can read them.
    if (kind === 'contactMessage') text = ['contact: ' + (body.displayName || ''), ...(String(body.vcard || '').match(/TEL[^:]*:[^\r\n]+/g) || []).map((l) => 'phone: ' + l.split(':').pop())].join('\n');
    if (type === 'location') text = ['location: ' + [body.name, body.address, body.caption].filter(Boolean).join(', '), body.degreesLatitude != null ? `${body.degreesLatitude},${body.degreesLongitude}` : ''].filter(Boolean).join('\n');
    if (type === 'event') text = [(body.isCanceled ? 'CANCELLED: ' : '') + (body.name || ''), body.description, [when(body.startTime), when(body.endTime)].filter(Boolean).join(' - '), body.location?.name].filter(Boolean).join('\n');
    return { kind, type, body, text, ...(type === 'poll' ? { options: (body.options || []).map((o) => o.optionName) } : {}) };
  }
  // 29 Dec: a kind newer than the WhatsApp library, with the words found in its raw bytes (unknownkind.mjs)
  // (with no words and no message secret it is WhatsApp's own housekeeping, not something a person wrote)
  if (msg?.unknownKind && !msg.unknownKind.text && !msg.messageContextInfo?.messageSecret?.length) return null;
  if (msg?.unknownKind) return { kind: 'field ' + msg.unknownKind.fields.join(','), type: 'other', body: {}, text: msg.unknownKind.text || UNREADABLE, unreadable: !msg.unknownKind.text };
  const other = keys.find((k) => !SILENT.has(k));
  if (other) {
    const text = deepText(msg[other]).join('\n').slice(0, 3000);
    return { kind: other, type: 'other', body: msg[other] || {}, text: text || UNREADABLE, unreadable: !text };
  }
  // A newer kind than this WhatsApp library knows arrives with only its context (every real message carries a secret there).
  if (keys.length === 1 && keys[0] === 'messageContextInfo' && msg.messageContextInfo?.messageSecret?.length) return { kind: 'unknown', type: 'other', body: {}, text: UNREADABLE, unreadable: true };
  return null;
}

/** The text of a quoted message, so a reply to a poll, a photo or a file shows what it answers. */
export function quotedText(q) {
  if (!q) return '';
  const c = classify(unwrap(q));
  if (!c || c.unreadable) return '';
  return c.text || c.body?.fileName || '';
}
