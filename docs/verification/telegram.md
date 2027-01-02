# Telegram for MausBot

## Link your account

1. On a running desktop, personal server or Cloud, open **Apps → Messaging → Telegram → Connect**. In Team Cloud, an owner or admin sets up one Telegram bot for the team. Other members can use **Connect** once the admin has finished and skip step 2.
2. Open [BotFather](https://t.me/BotFather), send `/newbot` and create a dedicated bot. Paste its token into the password field in OpenMausBot. Keep the token out of chat.
3. Choose **Open Telegram**, check the bot username and tap **Start**. Enter the six-digit code from your private chat in OpenMausBot within ten minutes. Five wrong attempts invalidate the link.
4. Choose **Send test message**. Send text, a photo with an optional caption or a voice note. The first request starts a separate conversation with your own MausBot. Reopen Apps to see **View in OpenMausBot**.

Only link your own account. Someone with access to it can ask MausBot to act with your permissions. Messages, media and answers pass through Telegram. Approve actions and answer interactive questions in OpenMausBot. In Team Cloud, each person links separately. Signing out of the session used for pairing or losing access stops requests and delivery for that person. Sign in and link again to resume.

Send `/status` to check pending work, `/new` to start fresh once the current work finishes, or `/help` for a reminder. These commands run locally without a model turn.

## Link a group or forum topic

1. Add the Telegram bot to a group you administer. Telegram only [guarantees membership checks](https://core.telegram.org/bots/api#getchatmember) when the bot is an administrator. If verification fails, check its permissions.
2. In Apps choose **Link a group**. In Team Cloud, an owner or admin selects a shared bot they can chat with. A personal server uses its built-in MausBot.
3. Copy the single-use `/link@YourBot …` command. Send it from your paired account in the intended group or forum topic within ten minutes. Wait for confirmation. **Check connection** refreshes the list in Apps. Cancel an unused command before choosing a different bot.
4. Send `/ask@YourBot What changed today?` or reply to a bot message with text, a photo or a voice note. A leading `@YourBot` also works if Telegram forwards the message. With [privacy mode](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get), use the addressed command or a direct reply. Use `/status@YourBot` to check progress. Only a workspace manager can reset a shared conversation with `/new@YourBot`.

**Everyone in the Telegram group can see answers.** Link only groups you trust with the selected bot's output. A personal link accepts requests only from its paired owner. Team requests require a paired member with current chat access to the chosen bot. Group conversations are shared in OpenMausBot with the team subject to bot access. Each linked topic gets its own conversation. Link up to 50 groups or topics per workspace.

## Voice and photos

- Configure speech recognition in OpenMausBot. The connector uses the existing Fish Audio, ElevenLabs or DeepSeek settings and sends decoded audio to that provider. An included voice allowance alone does not enable recognition.
- Send an [Ogg Opus voice note](https://core.telegram.org/bots/api#voice) up to two minutes and 4 MiB. The connector converts it to mono 16 kHz WAV in memory and sends the transcript to the bot. Photos use [getFile](https://core.telegram.org/bots/api#getfile) with the usual 10 MiB image limit. Other files are unsupported.
- With a voice configured, send `/voice on` in private to hear answers up to 500 characters. Text arrives first. MP3 uses [sendVoice](https://core.telegram.org/bots/api#sendvoice), WAV arrives as a file. Use `/voice off` to stop. Group answers are text only.

## Replies and progress

- Reply to an earlier message in the same chat or linked topic to include its text as reference context for your new request. A selected quote takes precedence over the whole original message; text, captions and supported rich text are included up to 4,096 characters. The connector does not fetch older chat history, cross-chat replies or quoted media. The reference is stored separately from the new message, including when the request waits in the queue. Local commands and typed stop still work as before, and a name mentioned only inside a quote is not treated as a current @-tag.

- Standard Markdown bold is rendered as Telegram bold entities. Code, unsupported formatting and links are not interpreted as arbitrary Telegram markup.
- While a Telegram request is active, the connector renews the typing indicator. In a private chat it can also use [ephemeral Telegram drafts](https://core.telegram.org/bots/api#sendmessagedraft) for the parent bot’s completed text fragments and a generic coordination status. With Check before done enabled or a handoff outstanding, preliminary text is not previewed. A provider that emits only a final text item may show typing until its reply is ready. Older Bot API servers fall back to typing.
- The parent bot’s final response is sent as a regular message. Drafts do not contain raw model deltas, teammate transcripts, activity cards, tools, or approvals. Groups and topics receive typing and final text, not private draft previews; group access controls are unchanged.

## Availability, recovery and disconnect

- The connector uses outbound [long polling](https://core.telegram.org/bots/api#getupdates) while pairing or linked. It needs no public webhook or Composio key. It cannot wake a sleeping server. A bot with a webhook is refused without changing its settings. If another consumer is polling, use a dedicated bot.
- Token, links and pending reply references live in an encrypted file with a separate key in the same data directory. Protect that directory. Both files are excluded from workspace backups. Reconnect after restoring a backup.
- Each chat accepts up to eight pending requests. In a private chat, `/status` shows the pending count while work is in progress. After a rollback from a newer server, a private chat can resume up to 20 saved requests. It accepts new work once fewer than eight remain.
- The server saves the update offset before submitting work and tracks delivered parts of [long answers](https://core.telegram.org/bots/api#sendmessage). A crash during submission can leave a request without an answer. A lost response from Telegram after delivery can cause a repeated answer. Check the conversation before repeating work.
- Removing a group stops routing that group or topic. Unlinking a team account leaves other members connected. **Disconnect team bot** affects the whole workspace. Disconnecting the bot removes the saved token, key and links. Existing conversations and Telegram history remain. Stop active work in OpenMausBot. Revoke compromised tokens in BotFather.

## Verify without contacting Telegram

```sh
OMB_VITEST_WORKERS=3 pnpm exec vitest run --maxWorkers=1 server/telegram*.test.ts src/components/MemberApps.dom.test.ts src/components/PluginsPanel.listing.test.ts server/request-auth.test.ts server/workspace-backup-policy.test.ts
```

The personal and Team Cloud fixtures use disposable homes and a scripted engine. Local test transports simulate Telegram and speech providers. A synthetic Opus recording exercises the real decoder. The fixtures check identity, private and shared routing, topic isolation, replies, restarts, sign-out and disconnect. The screenshots use the isolated Apps preview at 1440 × 900 and 390 × 844.

| View | Midnight | Daylight |
| --- | --- | --- |
| Apps before | [Before](evidence/telegram/before-midnight.png) | [Before](evidence/telegram/before-daylight.png) |
| Apps after | [After](evidence/telegram/after-midnight.png) | [After](evidence/telegram/after-daylight.png) |
| Setup | [Token entry](evidence/telegram/setup-midnight.png) | [Token entry](evidence/telegram/setup-daylight.png) |
| Connected at phone width | [Connected](evidence/telegram/phone-midnight.png) | [Connected](evidence/telegram/phone-daylight.png) |
| Linked group | [Group](evidence/telegram/group-midnight.png) | [Group](evidence/telegram/group-daylight.png) |
