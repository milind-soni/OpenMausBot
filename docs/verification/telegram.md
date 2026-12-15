# Telegram for MausBot

## Connect a personal account

1. Open **Apps → Messaging → Telegram → Connect** on a personal server. The built-in connector works independently of the app catalog and needs no Composio key or public webhook.
2. Open [BotFather](https://t.me/BotFather), send `/newbot` and follow the prompts. Use a dedicated bot. Paste its token in the password field in OpenMausBot. Keep the token out of chat.
3. Choose **Open Telegram**, check the bot username and tap **Start**. Enter the six-digit code from the private chat in OpenMausBot within ten minutes. Five wrong attempts invalidate the link.
4. Check the linked account and choose **Send test message**. Send a message or a photo with an optional caption. The first request starts a separate conversation with your built-in MausBot. Open Apps again or refresh it to see **View in OpenMausBot**.

Anyone using the linked Telegram account can ask MausBot to act with your permissions. Only link your own account. Messages, photos and answers pass through Telegram. Approve actions and answer interactive questions in OpenMausBot. The connector sends text replies back to the private chat. It ignores other people, groups and bot messages.

Send `/status` to check for pending work, `/new` to start fresh after the current work ends, or `/help` for a reminder. These commands run locally without a model turn.

**Disconnect** stops receiving updates and removes the saved token, key and link. It leaves existing OpenMausBot conversations and Telegram history intact. Stop any work already in progress from OpenMausBot. Revoke the token in BotFather if it may have been exposed.

## Availability and delivery

- Use a running desktop, single-owner server or awake personal Cloud. This connector does not wake a sleeping server. Team and shared workspaces are excluded.
- Telegram [long polling](https://core.telegram.org/bots/api#getupdates) uses an outbound connection. There is no polling while disconnected. A bot with a webhook is refused without changing its settings. If another consumer is polling, disconnect and use a fresh bot.
- The connector stores the token and pending reply references in an encrypted file with a separate key in the same data directory. Protect that directory. Both files are excluded from workspace backups. Reconnect after restoring a backup.
- Photos use [getFile](https://core.telegram.org/bots/api#getfile) and the usual 10 MiB image limit. Other attachments and voice notes are unsupported.
- The server saves the update offset before submitting work and tracks delivered parts of [long answers](https://core.telegram.org/bots/api#sendmessage). A crash during submission can leave a request without an answer. A lost response from Telegram after delivery can cause a repeated answer. Check the conversation before repeating work.

## Verify without contacting Telegram

Run from the repository root.

```sh
pnpm exec vitest run --maxWorkers=2 server/telegram.test.ts server/telegram.e2e.test.ts src/components/PluginsPanel.listing.test.ts server/request-auth.test.ts server/workspace-backup-policy.test.ts
```

The end-to-end test launches the verification server with a disposable home and fake engine. The test-only transport answers Bot API requests from files in that home. It exercises pairing, invalid codes, duplicate updates, unrelated senders, groups, text, photos, thread changes and disconnect. Unit tests cover timeouts, conflicts, credential handling, retry delays, interrupted requests and resumed work.

The screenshots use the disposable Apps preview at 1440 × 900 and 390 × 844.

| View | Midnight | Daylight |
| --- | --- | --- |
| Apps before | [Before](evidence/telegram/before-midnight.png) | [Before](evidence/telegram/before-daylight.png) |
| Apps after | [After](evidence/telegram/after-midnight.png) | [After](evidence/telegram/after-daylight.png) |
| Setup | [Token entry](evidence/telegram/setup-midnight.png) | [Token entry](evidence/telegram/setup-daylight.png) |
| Connected at phone width | [Connected](evidence/telegram/phone-midnight.png) | [Connected](evidence/telegram/phone-daylight.png) |
