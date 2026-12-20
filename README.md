# class-groups-reader

Read-only reader for a student's own school WhatsApp groups, linked as a WhatsApp "linked device".

- Never sends messages, never shows online. Since 15 Dec (his ask) it marks a school chat as read once its item was handled,
  and tells the app when he read a school chat himself (so that chat's alert is removed).
- What it keeps goes straight to the school tracker's own database, which only accepts GitHub runs
  of this repo (GitHub OIDC token), so there are no secrets to leak. Logs never contain message text,
  names or group names.
- To unlink at any time: WhatsApp on the phone > Settings > Linked devices > tap the device > Log out.

## Merging
PRs from `claude/*` branches merge by themselves once they are not a draft (`.github/workflows/auto-merge.yml`). Label `hold` keeps one open.

## Calendar requests from Muse's WhatsApp chat
Muse (the school doer since 20 Dec) can send calendar requests in its own WhatsApp chat with him instead of
PR comments (GitHub writes need his approval tap; chat messages don't). Off unless `MUSE_WA_JID` (env or
vault secret) is set to that chat's exact JID. Format: a message containing `[[muse-cal v1]]` and a fenced
JSON block `{"id":"<unique>","ops":[...]}` — same ops as `school-cal`. Results post to PR #293 as
`school-cal-done`. Nothing else from that private chat is saved, forwarded or logged.
Discovery: while `MUSE_WA_JID` is unset, Muse can send `[[muse-cal-discover v1]]` in that chat; the server
posts one rate-limited (1/hour) `<!-- muse-cal-discover v1 -->` comment to PR #293 with only the sender chat
JID and timestamp, so Muse can set `MUSE_WA_JID` in the vault. Once set, discovery is fully disabled.

## Calendar requests from Muse via a public page (no approval tap, nothing for him to set up)
Muse's WhatsApp chat does not reach this linked-device reader, and GitHub writes need his approval tap,
so Muse publishes each pending calendar request on a public static page it controls and updates that
page when a change is needed. This server polls the page every 30 s. Off unless both vault secrets
(or env vars) are set: `MUSE_CAL_URL` (https URL of the page) and `MUSE_CAL_SECRET` (shared HMAC secret;
Muse holds the same secret in its cron instructions). Page content, as plain text (e.g. inside `<pre>`):

    [[muse-cal v1]]
    ```json
    {"id":"<unique>","ops":[...],"sig":"<hex hmac>"}
    ```

Same ops as `school-cal`, max 20. Signing, exactly: `sig = hex(HMAC-SHA256(secret, id + "\n" + JSON.stringify(ops)))`
— the ops array re-serialized with `JSON.stringify`, no spaces, UTF-8. Unsigned or bad-signature payloads
are rejected, so finding the public URL is not enough to inject calendar ops. Each id runs once (persisted,
shared with the WhatsApp route); results post to PR #293 as `school-cal-done`, label `request muse-web (<id>)`.
Setup is all Muse's: create/update the public page, generate the secret, put `MUSE_CAL_URL` +
`MUSE_CAL_SECRET` in the vault via the locked-box route, keep the secret in its cron instructions, and
verify with a signed `find` op. He creates no mailbox and supplies no password.
