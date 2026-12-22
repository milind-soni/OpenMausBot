# Bot inbox

Verify the durable local bot inbox against isolated fixtures:

- `shared/bot-inbox.test.ts` checks the local address and the pasted command.
- `server/bot-inbox.test.ts` checks `BotInboxManager` (`server/bot-inbox.ts`):
  off by default, key hashing and rotation, allowlist, read/reply/done state,
  a sender's own delivery id, persistence across reload, deletion, corrupt-file
  refusal and untrusted message framing.
- `server/routes/bot-inbox.test.ts` checks the app routes under
  `/api/bots/:id/bot-inbox`, the local ingress door and the `bot_inbox` tool
  route (`server/routes/bot-inbox.ts`): delivery stores without a model call,
  notification, automation event, a retried delivery that stores once, rate
  limit, validation, manager-only access and deletion.
- `server/bot-inbox.e2e.test.ts` runs the real server with a scripted fake
  engine: a message delivered with the card's key waits unread without
  running the bot, then the bot reads, replies to and finishes it from an
  ordinary chat through `bot_inbox` (`server/drivers/agents-bot-inbox-tool.ts`),
  the sender polls the reply, and a delivery retried under one id is stored
  once.
- `src/components/bot-settings/BotInboxCard.dom.test.ts` checks the Bot inbox
  settings card in a real DOM.

```sh
pnpm exec vitest run shared/bot-inbox.test.ts server/bot-inbox.test.ts server/routes/bot-inbox.test.ts
pnpm exec vitest run server/bot-inbox.e2e.test.ts --maxWorkers=1
pnpm exec vitest run src/components/bot-settings/BotInboxCard.dom.test.ts
```

The agent tool list also changes: refresh the catalog goldens and budgets with
the commands in the agents catalog test header, then run
`server/drivers/agents-catalog-wire.test.ts`,
`server/drivers/agents-bridge-wire.test.ts`,
`server/drivers/agents-tool-groups.test.ts`,
`server/drivers/own-mcp-session-budget.test.ts` and `server/activity.test.ts`.

For a manual check, run the app on a fixture, switch **Bot inbox** on in a
bot's settings, send a message with the `curl` command the card shows, confirm
no turn started, then ask the bot in chat to check its inbox. Reason Network
delivery is not implemented, so there is no network address to test.
