# Grok Build

Grok Build (driver kind `grokBuild`, default instance id `grokBuild`) runs the
official `@cursor/sdk` agent. The person-facing page is
`apps/docs/content/docs/providers/grok-build.mdx`.

## Design

The SDK runs in an engine process of its own, `server/drivers/grok-build/bridge.ts`.
That process speaks ACP on stdio, so OpenMausBot's ACP runtime
(`server/drivers/acp/core.ts`) starts and drives it like any other ACP engine:
the bot box, engine homes, and the mounting of OpenMausBot's own and the
person's MCP servers all apply. The server starts it with its own executable
(`process.execPath` with `ELECTRON_RUN_AS_NODE=1`), so nothing is installed.

| File | What it does |
| --- | --- |
| `bridge.ts` | The engine process. Answers `initialize`, `authenticate`, `session/new`, `session/load`, `session/set_model`, `session/set_mode`, `session/prompt`, `session/cancel` and `session/close`. `bridge.js login` runs the SDK's own sign-in instead. |
| `agent-host.ts` | One SDK agent per ACP session: create, resume, send, cancel, steer. Turns ACP prompts and MCP servers into the SDK's shapes. A prompt that arrives while a run is going is a steer: the run takes it, or it runs as the next prompt in the same turn. |
| `acp-updates.ts` | Turns the SDK's stream (text, reasoning, tool calls, to-do lists, token usage) into ACP `session/update`s. |
| `driver.ts` | The ACP support entry and the `ProviderDriver`: spawn arguments, policy per approval level, model list, error kinds, sign-in and sign-out. |
| `credentials.ts` | Where an instance's key is kept, and which key a turn uses. |
| `account.ts` | Account reads over HTTP with the key (models, email), so no engine has to start. |

## Prerequisite: a paid Grok Build plan

Grok Build's servers refuse every `@cursor/sdk` app on a Free account,
including one a SuperGrok subscription includes:
`api.cursor.com/v1/me` and `/v1/models` answer 403 with code
`plan_required` ("Cloud Agent is not available for free users. Please upgrade
to Pro."), and a run ends with `plan_required`, `PRO_USER_ONLY` or
`FREE_TIER_UPGRADE_REQUIRED`. Running local agents does not avoid it.

- `plan.ts` asks `/v1/me` with the key on a status read (an answer stands five
  minutes) and takes what a model list or a turn learned. A refusal makes the
  status `authenticated: false` with `paidPlanRequired` (`login` or
  `api-key`) and the English words in `authenticationUnavailableReason`; the
  app says it in the person's language with a link to grok.com/pricing.
- A sign-in that ends on such an account ends `failed` with reason
  `plan_required`, not "connected". The key is kept so the person can sign out
  or upgrade.
- A turn the plan refuses is an `inactive_subscription` account error: the
  message is the same sentence (`chat.notice.grokBuildPaidPlan`), the turn
  stops as `auth_required`, and the bot's backup AI takes over.

## Sign-in and keys

- **Sign in** runs `bridge.js login`. The SDK prints one link; the app shows
  it, and the server finishes when the person signs in on any device. The
  SDK mints an API key named "OpenMausBot" for this sign-in.
- The key is written to `DATA_DIR/providers/grok-build/<sha256 of the
  instance id>/credentials.json`: a 0700 folder and a 0600 file in
  OpenMausBot's own data folder. It goes to `pending.json` first and is moved
  into place only once the login command has finished. It is never in the
  engine's HOME, so the bot box never sees it.
- `GROK_BUILD_API_KEY` or `CURSOR_API_KEY` in the instance's or the server's
  environment takes the place of a sign-in.
- The key reaches the engine process only in the `_meta` of ACP
  `authenticate`. The driver removes `GROK_BUILD_API_KEY`, `CURSOR_API_KEY` and
  `CURSOR_AUTH_TOKEN` from the engine's environment.
- **Sign out** deletes the file. The key stays valid until it expires unless
  the person also deletes it in their account dashboard.

## Policy

The SDK raises no permission requests, so there are no approval cards.

| Approval level | SDK sandbox | SDK reviewer | Settings loaded |
| --- | --- | --- | --- |
| Full access | off | off | team, mdm, the project's, and the person's own when the bot takes the person's MCP setup |
| Ask, Auto | on (none on Windows) | on | team, mdm, and the person's own when the bot takes the person's MCP setup |

Auto-accept edits is not offered. A tool selection loads none of the person's
or the project's settings, so only the selected MCP servers are there; Grok
Build has no native tool selection. The command allowlist and the never-run
list do not cover its built-in shell.

## Packaging

`scripts/prepare-duckdb.mjs` stages `@cursor/sdk` (the exact version
`package.json` pins), its platform package (sandbox helper, ripgrep,
tree-sitter) and zod into the native module tree outside the app archive,
beside DuckDB and the 1Password SDK, and checks their versions and binaries.
The driver reports the engine unavailable when the SDK is missing.

## Usage

MausBot does not read Grok Build's usage: nothing trades the key for a
dashboard token. `server/plan-usage.ts` lists no Grok Build account, the
limit tools call it `unsupported` with a pointer to Cursor's dashboard
(`server/engine-limits.ts`), and Settings → Usage shows a signed-in Grok Build
account as unavailable with a link to https://cursor.com/dashboard
(`src/components/EngineUsage.tsx`).

## Telemetry

`@cursor/sdk` 1.5.3 sends basic usage events to Cursor's AnalyticsService with
the key (`sdk.run.created`, `sdk.run.completed`, `sdk.run.send_latency`,
`sdk.executor.startup`, operation errors, `sdk.request.pr_opened`) and
bootstraps Statsig feature gates.
The SDK is proprietary and used under Cursor's Terms of Service; see `NOTICE`.

## Grok (SuperGrok) and saved Cursor engines

Grok (SuperGrok), the `grokAgent` driver (`server/drivers/acp/grok.ts`), is a
second Grok engine next to Grok Build. It runs xAI's official `grok` CLI over
ACP on the person's own grok.com (SuperGrok) sign-in, which the app starts only
with `grok login --device-auth`. It exists because a SuperGrok subscriber's
linked Grok Build account is Free, and Grok Build's backend refuses Free
accounts.

By default, MausBot checks for the CLI's sign-in file at `~/.grok/auth.json`.
If `GROK_HOME` has a value, it checks `$GROK_HOME/auth.json` instead. MausBot
checks that the file exists without reading its contents and asks `grok models`
whether the login still works.

For an enabled SuperGrok account with usage metering on and a sign-in file
present, MausBot reads the plan's weekly pool the way Grok's own `/usage` does
(`server/grok-usage.ts`). It starts `grok agent --no-leader stdio`, sends ACP
`initialize` and then the `_x.ai/billing` extension request, and stops the
process after the reply. The CLI makes the signed-in call itself. No session
opens and no prompt is sent. The reply carries `config.creditUsagePercent` and
`config.currentPeriod` (`type` `USAGE_PERIOD_TYPE_WEEKLY` and an `end` time),
plus `subscription_tier` (xai-org/grok-build
`crates/codegen/xai-grok-shell/src/extensions/billing.rs`). The reply leaves
zeros out, so a weekly period with no percent counts as 0% used. That applies
only when `isUnifiedBillingUser` is true.

When the bot box makes the server home untrusted, MausBot skips this probe.
The CLI could otherwise load bot-writable settings outside the box. Concurrent
reads share a probe per account, and only one billing agent runs at a time.
If cleanup times out, later probes stay off until the agent exits. A queued
probe checks that its account and CLI are still current before launch and
again before saving the result. The panel loads pending readings separately,
even when Grok is the only provider. The usage limits tool reports pending
readings as unknown without a check time.

**Settings → Spending → Plan usage** shows the weekly allowance left, its
reset time and the plan name. SuperGrok has one weekly pool shared across Grok
products and no five-hour window. The panel omits the account when the CLI is
too old to answer, the request fails, or the reply has no weekly period, as on
a legacy monthly plan. `grok usage <session-id>` is a different command: it
prints one session's token counts. The reading never holds a turn.

Saved `grok` instances and their bots keep their sessions. Grok Build stays
the default for new setups.

A saved instance on the removed `cursorAgent` driver shows unavailable, saying
Cursor is now part of Grok Build (`server/harness/registry.ts`). Nothing moves
by itself: a bot on one needs Grok Build chosen, and its next message starts a
new session with the conversation carried in.

## Tests

`server/drivers/grok-build/grok-build.test.ts` runs the real engine process on
a fake SDK, `server/testing/fake-cursor-sdk.ts`, scripted by `FAKE_GROK_BUILD_*`
variables. `acp-updates.test.ts` covers the stream mapping, prompt and MCP server mapping, and account reads.
See [Engines and Doctor](verification/engines.md#grok-build).
