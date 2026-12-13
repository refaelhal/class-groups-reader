# class-groups-reader

Read-only reader for a student's own school WhatsApp groups, linked as a WhatsApp "linked device".

- Never sends anything, never marks messages as read, never shows online. Private chats are ignored.
- What it keeps goes straight to the school tracker's own database, which only accepts GitHub runs
  of this repo (GitHub OIDC token), so there are no secrets to leak. Logs never contain message text,
  names or group names.
- To unlink at any time: WhatsApp on the phone > Settings > Linked devices > tap the device > Log out.

## Merging
PRs from `claude/*` branches merge by themselves once they are not a draft (`.github/workflows/auto-merge.yml`). Label `hold` keeps one open.
