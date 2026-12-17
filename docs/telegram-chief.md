# Private Telegram chat for a Chief (experimental, self-hosted)

The optional source-checkout bridge runs beside a personal OpenMausBot server.
It sends plain text into one existing Chief main conversation via the same
route as the app. Each Telegram message has its own send ID and joins the
Chief's queue without creating a Telegram topic, group, or MausBot thread.
It sends completed Chief text replies back to that one private Telegram chat.
Teammate threads, intermediate output, attachments, and approval actions are
not bridged. Open the MausBot app for attachments or approvals.

## Bind a private chat

- Use a dedicated Telegram bot and your own numeric Telegram user ID. No
  groups, forwarded messages, or extra senders are accepted. Messages and
  replies go through Telegram's servers: use this only for a conversation you
  explicitly want mirrored there.
- Run next to a personal, self-hosted server on the same host, with a dedicated
  **client-scope** MausBot session. Do not create an admin token, expose a new
  port, or enable an owner-acting Bot API key. Keep both token files and the
  bridge state in a private directory not shared with any bot workspaces.
- Select the Chief bot ID and its main conversation ID in the local app or
  with the headless CLI. Prefer a dedicated Chief; after binding, future
  completed replies in that conversation are mirrored even when the request
  came from the app. Existing transcript history is not sent.

Run with Node from the source checkout, supplying these variables via a private
service environment. The values pointing to token files are paths, not tokens.

| Variable | Value |
| --- | --- |
| `OMB_TELEGRAM_TOKEN_FILE` | Private file containing the dedicated Telegram bot token |
| `OMB_TELEGRAM_CLIENT_TOKEN_FILE` | Private file containing the MausBot client token |
| `OMB_TELEGRAM_USER_ID` | Your numeric Telegram user ID |
| `OMB_TELEGRAM_CHIEF_BOT` | Chief bot ID |
| `OMB_TELEGRAM_CHIEF_THREAD` | Fixed Chief main conversation ID |
| `OMB_TELEGRAM_STATE` | Absolute state filename in a private directory |
| `OMB_TELEGRAM_MAUS_PORT` | Optional local port; defaults to 8799 |

```sh
node scripts/telegram-chief.mjs
```

Do not run two bridges with the same Telegram token. A confirmed incoming
send uses MausBot's existing deduplication. An uncertain Telegram delivery
stops the bridge instead of guessing whether Telegram posted it: check the
private chat before clearing the pending state. If all parts were delivered,
add the pending message ID to `sent` and clear `pending`; if no part was
delivered, clear `pending` to allow a retry. If only some arrived, reconcile
the missing parts manually, then mark the message delivered. Keep the state
file; deleting it creates a new binding cutoff. Only remove a stale lock or
incomplete temporary state write after confirming the bridge is stopped.
