# class-groups-reader

Read-only reader for a student's own school WhatsApp groups, linked as a WhatsApp "linked device".

- Never sends anything, never marks messages as read, never shows online. Private chats are ignored.
- Everything stored (the linked-device session and group messages) is encrypted with AES-256-GCM
  before it leaves the runner. Logs never contain message text, names or group names.
- To unlink at any time: WhatsApp on the phone > Settings > Linked devices > tap the device > Log out.
