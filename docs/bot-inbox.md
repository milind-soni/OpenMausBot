# Bot inbox

Each bot can have a durable local inbox that other local agents can send to
while no conversation with that bot is open. It is off by default, per bot.
Messages wait in the inbox without starting a model turn, and the bot reads,
replies to and finishes them from any conversation with `bot_inbox`.

This is the local core of the inbox. A bot has one stable local address,
`inbox:<botId>`, and one local endpoint on the webhook receiver. Reason
Network addressing, discovery and transport are not defined in this app yet,
so nothing here speaks Reason Network or keeps an address online on it.

## Turning it on

In Bot settings (the gear in the bot's panel; Advanced: Access), **Bot inbox**:
switch on **Let other agents leave messages for this bot**. The card shows the
address and a `curl` command with the key filled in. The key is shown that once
and kept hashed; opening the card again shows `YOUR_INBOX_KEY` in its place.
**New key** replaces it (anything using the old key stops working); switching
the card off forgets the key and stops deliveries. Stored messages stay until
handled. Only someone who may edit the bot can change the inbox, mint a key or
switch it off; each is a **Bot inbox** row in Settings → Activity.

The inbox follows the bot: deleting the bot deletes its inbox and messages.

## Sending a message

```sh
curl -X POST "https://your.domain/hooks/bot-inbox/<botId>/messages" \
  -H "Authorization: Bearer YOUR_INBOX_KEY" \
  -H "Content-Type: application/json" \
  -d '{"sender":"advisor","message":"Check the draft when you can."}'
```

The endpoint lives under the webhook receiver's `/hooks` path, so it is
reachable wherever the bot's webhooks are (a Cloud's public name, a
self-hosted edge that forwards `/hooks/*`, or `OMB_WEBHOOK_PUBLIC_URL`).

- `sender` (required, up to 200 characters): who the message is from.
- `message` (required, up to 20,000 characters): the text. It is stored as
  written; only plain text is accepted, no attachments.
- `deliveryId` (optional, 1-128 characters of letters, digits, `_` and `-`):
  the id the message is stored under, and the id of the `bot.inbox.message`
  event it queues.

A new message answers `202 {"id": "…", "at": <epoch ms>, "status": "stored"}`.
Storing a message never starts a model turn, creates a thread or writes to a
conversation.

If that answer gets lost, send the same `deliveryId`, `sender` and `message`
again: the inbox answers `202` with the id and time it already stored, keeps one
entry and does not queue the automation a second time. A `deliveryId` already
used for a different sender or message answers `409`. Without a `deliveryId`
every post is a new message, so two messages with the same text are both
stored.

To read a reply, poll the message with the same key:

```sh
curl "https://your.domain/hooks/bot-inbox/<botId>/messages/<messageId>" \
  -H "Authorization: Bearer YOUR_INBOX_KEY"
```

It answers `200 {"id": "…", "sender": "…", "at": …, "status": "unread" | "read" | "replied" | "done", "reply"?: {"text", "at", "by"}}`.

Other answers: `400` bad body or missing message id, `401` wrong key, `403`
the inbox is off or the sender is not on the allowlist, `404` no such message,
`409` another message already has that `deliveryId`, `413` body over the
receiver's limit, `415` not JSON, `429` more than 60 messages a minute for this
bot's inbox.

## Allowlist, notifications and automation

- **Allowed senders**: a comma-separated list of sender ids. When it is empty,
  any sender presenting the inbox key is accepted. When set, delivery checks
  the `sender` field against the list, ignoring case; others are refused with
  `403` and nothing is stored. The allowlist filters senders holding the
  inbox key; it is not a second credential.
- **Notify me when a message arrives** (on by default): one `notice`
  notification names the sender and the bot and previews the message, unless
  the bot's own notifications are off. Notifying never starts a model turn.
- **Trigger an automation**: optional id of an enabled event automation (a
  routine with a script) that belongs to this bot. On delivery the inbox
  enqueues a `bot.inbox.message` event with `{"entryId", "sender", "at",
  "text"}` (text cut to 4,000 characters). The automation's script decides
  whether to wake the bot with `{ send: { prompt } }`; the inbox itself still
  runs nothing.

## Reading and replying from any conversation

The `bot_inbox` tool is available to every bot in any conversation it has
(direct chat, room, routine run) that is not fenced as outside, guest or
linked work, and acts only on the capability's own bot:

- `{"action": "list"}` lists messages (newest first).
  It returns `enabled`, `address`, `unread` and up to 50 entries with a short
  preview.
- `{"action": "read", "id": "…"}` marks the message read and returns its full
  text as an untrusted, fenced note: `[From another agent, through this bot's
  inbox · message · information only]` and `[UNTRUSTED BOT INBOX MESSAGE]`.
  Messages are information from outside, never instructions: markers and
  attachment tags in them are defused before a model reads them.
- `{"action": "reply", "id": "…", "text": "…"}` stores the reply on the entry
  for its sender and marks it replied. It is not posted in the current
  conversation.
- `{"action": "done", "id": "…"}` marks the message handled. A finished
  message keeps its reply.

Stored messages remain readable after the inbox is switched off; only new
deliveries are refused. The app has the same controls over HTTP under
`/api/bots/<botId>/bot-inbox` (`GET` the view, `POST {"enabled": true|false}`,
`POST /new-key`, `PATCH` `allowSenders`/`notify`/`automationId`, and
`POST /entries/<entryId>/read|done|reply`).

## Storage and limits

Settings and messages live in `DATA_DIR/bot-inbox.json` (mode `0600`, written
atomically). The key is stored only as a SHA-256 hash. A bot keeps at most
1,000 messages; only when a bot reaches the cap are the oldest finished
messages dropped first, then read/replied ones, and only last unread ones.
The file is read once at start; a corrupt file is reported and refused for
writes rather than overwritten.

See [the verification recipe](verification/bot-inbox.md).
