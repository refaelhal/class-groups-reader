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
