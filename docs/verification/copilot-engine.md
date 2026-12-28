# GitHub Copilot engine

GitHub Copilot runs the person's own CLI through `@microsoft/copilot-sdk` in an
engine process of its own ([design](../copilot.md)).

```sh
pnpm exec vitest run server/drivers/copilot
pnpm exec vitest run server/copilot-engine.e2e.test.ts
pnpm exec vitest run server/drivers/acp/live-reply-matrix.test.ts -t copilotAgent
pnpm exec vitest run src/components/CopilotModelPicker.test.ts src/components/EngineSetup.copilot.test.ts src/components/EnginesSettings.test.ts
```

All of them run on a stand-in for the SDK, `server/testing/fake-copilot-sdk.ts`,
in disposable folders. `FAKE_COPILOT` scripts it: the account, its models, and
what Copilot does for each prompt. `FAKE_COPILOT_LOG` records every call it got.
A server uses it through `OMB_COPILOT_TEST_SDK`, which only a test runner or a
verification server reads.

- `server/drivers/copilot/host.test.ts` runs the engine's sessions: a reply,
  commands and their output, approvals at each access level, questions and forms,
  plans, models and levels, messages sent into a running turn, Stop, background
  agents and commands, reopening a chat, and short texts for the app itself.
- `server/drivers/copilot/updates.test.ts`, `server/drivers/copilot/failures.test.ts`,
  `server/drivers/copilot/requests.test.ts`, `server/drivers/copilot/questions.test.ts`
  and `server/drivers/copilot/models.test.ts` hold single cases of what Copilot
  sends and offers: the card of each tool, which errors end a turn, what an
  approval card says and what "allow for this chat" remembers, forms OpenMausBot
  cannot show, larger context windows by price, Fusion's levels, and models set in
  the environment.
- `server/drivers/copilot/driver.test.ts` starts the real engine process as the
  app does. It covers registration in fresh and existing fleets, status, models
  and allowances from one start of the CLI, which GitHub token counts, sign-in and
  sign-out, access levels, model switches between turns with the fallback to Auto,
  the bot's own tools by URL and behind a tool selection, and failures.
- `server/drivers/copilot/account.test.ts` and
  `server/drivers/copilot/readings.test.ts` cover the account: no plan, a login
  GitHub took back, models of the person's own, another account, a company's
  address, a computer without a keychain, and how long an answer counts.

The end-to-end test launches an isolated server with `launchVerificationServer`
(disposable home, data directory and ports, fake engines only). It moves one bot
from Claude to Copilot through the picker's bot route and the strict model
route, moves one conversation to a custom ACP agent, and moves both back to
Claude. Each turn's model is read from what the fakes were asked to run, so a
saved setting alone cannot pass. A second scenario lets Copilot create and
update a routine through the bot's own tools, and requires it in the server's
answer and in `routines.json`. No routine is run.

The picker test passes the catalog of the real driver into the full ModelPicker.
It requires the models and each model's own levels, and that a pick is saved.

## Against the real CLI

The following is a one-time author qualification, not a checked-in fixture. The
engine process ran Copilot CLI 1.0.129, as GitHub's program and as the npm
package, in a Linux container without network and without privileges, on a
scripted model at a loopback address (`COPILOT_PROVIDER_BASE_URL`). It covered
replies, commands, approvals at every level, questions, plans, MCP servers by URL
and as processes, messages sent into a turn, agents and commands in the
background, Stop, a killed engine or CLI, a chat open in a second client, and
resuming a chat that the earlier engine had made with `copilot --acp` (CLI
1.0.106). MCP calls of 950 seconds came back both ways, and so did an approval
and a question answered after 850 seconds.

The account ran against a stand-in for github.com and Copilot's API with a
certificate of its own: sign-in by code, declined and expired codes, a company
that forbids it, switching accounts, sign-out with and without a keychain, a
token, plans, allowances, Fusion levels, and a login that GitHub took back.

Not proven by any of this: a real GitHub account, a real model, a company's real
rules, GitHub's own reviewer (`assisted`), a login kept in a real keychain, the
CLI on macOS and Windows, and the packaged desktop app.
