# GitHub Copilot

GitHub Copilot (driver kind `copilotAgent`, default instance id `githubCopilot`)
runs the person's own Copilot CLI through GitHub's official
`@microsoft/copilot-sdk`. The person-facing page is
`apps/docs/content/docs/providers/github-copilot.mdx`.

## Design

The SDK runs in an engine process of its own, `server/drivers/copilot/bridge.ts`,
which starts the installed `copilot` as a child. The engine process speaks ACP
on stdio, so OpenMausBot's ACP runtime (`server/drivers/acp/core.ts`) starts and
drives it like any other ACP engine: the bot box, engine homes, and the mounting
of OpenMausBot's own and the person's MCP servers all apply. It runs on the
server's own executable (`process.execPath` with `ELECTRON_RUN_AS_NODE=1`). Up
to six chats with folders of their own share one engine process, and so one
CLI.

| File | What it does |
| --- | --- |
| `driver.ts` | The ACP support entry and the `ProviderDriver`: status, models, access level per turn, error kinds, plan usage, sign-in and sign-out. |
| `cli.ts` | Finds the person's CLI, starts the engine process, and has the words for a CLI that cannot run. |
| `readings.ts` | The server's shared, cached check of the account (`bridge.js probe`). |
| `sign-in.ts` | The sign-in window's side of `bridge.js login` and `bridge.js logout`. |
| `bridge.ts` | The engine process. Without a command it is the ACP agent; `probe`, `login` and `logout` do one thing about the account and end. |
| `host.ts` | The sessions of one engine process, and the ACP requests about them. |
| `chat.ts` | One chat on one Copilot session: settings, turns, messages sent into a running turn, stopping, and requests to the person. |
| `one-shot.ts` | A short text for the app itself, such as a chat's title: a session without tools that is deleted again. |
| `session-options.ts` | What a session may load and use. |
| `requests.ts`, `questions.ts` | Copilot's approval requests, questions and forms as cards, and the answers in Copilot's form. |
| `updates.ts` | Copilot's events as ACP `session/update`s. |
| `models.ts`, `model-selection.ts` | The model list and the chosen model and level. |
| `account.ts` | The account inside the engine process: reading, sign-in, sign-out. |
| `failures.ts` | Copilot's errors and warnings: what ends a turn, and what is only a line in the chat. |
| `user-settings.ts` | The parts of Copilot's `settings.json` that the CLI leaves to the program that runs it. |

## CLI versions

`@microsoft/copilot-sdk` 2.0.16 speaks protocol 4 only, which Copilot CLI has
since 1.0.113. `server/engine-versions.ts` holds that minimum and the tested
version, which Settings installs. An older CLI, or a later one on another
protocol, makes the engine unavailable with the step to take. An older copy that
Settings installed itself is updated as soon as the server starts, also while
bots on other engines work (`refusesOlder`).

The CLI updates itself: the installed program hands over to a newer copy in its
cache folder. Chats always run the installed one, because the SDK passes
`--no-auto-update`; version checks and installs do too, with
`COPILOT_AUTO_UPDATE=false`. So a person whose installed program is old sees it
as too old even though `copilot` in a terminal runs a newer copy.

The CLI unpacks itself, about 350 MB, the first time it runs in a home:
`~/Library/Caches/copilot`, `%LOCALAPPDATA%\copilot` or `~/.cache/copilot`.
`COPILOT_CACHE_HOME` moves it.

## Account

Copilot keeps the login and talks to GitHub itself. No token passes through
OpenMausBot.

- **Status.** `probe` asks the CLI for the account, its plan, its models and its
  allowances. An answer stands five minutes, one minute when signed out, and 15
  seconds when it was incomplete. "Check again" in Settings asks anew, and so
  does a change of the logins in Copilot's `config.json`, as after
  `copilot login` in a terminal. A status read waits three seconds for an
  answer, and eight when the last one no longer stands. An account without
  Copilot is `paidPlanRequired`; with models of the person's own the engine
  still runs (`ownModelsOnly`).
- **Sign in** runs `login`: GitHub's page and a code, on every system. A company
  on GitHub Enterprise Cloud signs in at the address in `COPILOT_GH_HOST` or
  `GH_HOST`, which must end in `.ghe.com`. The sign-in window shows only
  `https://github.com/login/device` or that company's page
  (`shared/device-sign-in.ts`). Signing in while another account is in use
  switches to the new one.
- **No keychain.** On a Linux server Copilot may keep the login unencrypted in
  its own `config.json`. Elsewhere the sign-in ends and points to
  `copilot login`, which asks the person first.
- **Sign out** removes every login Copilot keeps, also for the terminal. It is
  not offered for a token or for the GitHub CLI's login, where Settings says so.
- **Tokens.** `COPILOT_GITHUB_TOKEN`, then `GH_TOKEN`, then `GITHUB_TOKEN` takes
  the place of a sign-in. The last two count only when they are set on the
  engine, not on the server.
- **The bot sandbox** passes on `COPILOT_GITHUB_TOKEN` from the server's
  environment, to Copilot alone. Every other variable of Copilot or the GitHub
  CLI, such as `COPILOT_PROVIDER_*`, `COPILOT_HOME` or `GH_HOST`, reaches it only
  when it is set on the engine.

## Models

The list comes from the account. Auto is listed only for accounts that have it,
and is called Copilot Fusion, with its levels, where the plan has Fusion. Models
a company turned off are left out. Where a plan counts premium requests, the
name carries the multiplier. A model uses its larger context window when that
costs the same; otherwise the larger window is an entry of its own, marked
"costs more".

The person's own models from Copilot's `providers.json` are `provider/model`.
One set with the `COPILOT_PROVIDER_*` variables is `custom/model`. They run
without a GitHub sign-in.

## Access

| Approval level | Copilot asks | OpenMausBot answers |
| --- | --- | --- |
| Ask | before edits, and before commands it does not consider read-only | with a card |
| Auto-accept edits | as Ask, without edits in the chat's folder | with a card |
| Approve for me | as Ask, with the opinion of Copilot's own reviewer (`assisted`) | yes where the reviewer is for it, otherwise with a card. Where a company forbids the reviewer the chat says so and asks as in Ask |
| Full access | as Ask | yes to everything, except the never-run list |

- Copilot's `allow-all` is never used, and OpenMausBot itself gives the
  reviewer's yes. So the never-run list, where it is on, covers every command
  Copilot asks about, at every level. `COPILOT_ALLOW_ALL` and
  `COPILOT_ASSISTED_APPROVAL` never reach the CLI.
- At Approve for me two things need a card even when the reviewer is for them: a
  command that leaves Copilot's sandbox, and a send through an MCP server of the
  person's own. Sends through OpenMausBot's own servers follow the bot's setting
  for them.
- Declining does not end the turn: the model is told and goes on.
- What Copilot or a company wants a person to confirm is a question at every
  level, also in Full access. A company's managed rules are loaded in every
  session.
- **A project's own programs** are repository hooks, language servers and the MCP
  servers of the project's agents. They load only in Full access, or when the
  person trusted the repository in the Copilot CLI.
- Copilot's `settings.json` applies: sandbox, allowed and blocked addresses,
  skills, memory, picture generation and the co-author line. A command that has
  to leave the sandbox asks.

## Turns

- A message sent during a turn joins it. A running command is put aside and goes
  on.
- A turn lasts until the agents it started are done, and until a command the
  model was waiting for has ended. Nothing starts a turn by itself: approvals and
  credentials end with the turn. The system message tells the model to wait for
  background commands whose result it needs.
- A plan Copilot made is a message in the chat, followed by the question whether
  to start on it. It then works as before: never on its autopilot, which would
  stop asking.
- Stop ends the reply, the agents and the background commands.
- MCP tool calls may take 960 seconds (`server/drivers/agents-tool-limit.ts`).
  Copilot's own limit is 180.
- OpenMausBot's own MCP servers are endpoints of this server, not a process each.
  Copilot refuses the server names `browser` and `computer`, so they go in as
  `maus_browser` and `maus_computer`; cards still show the usual names.
- `/review`, `/security-review`, `/research`, `/rubber-duck` and `/init` work, and
  so do Copilot's skills as `/name`.
- Copilot keeps each conversation in `~/.copilot/session-state`. Chats from the
  earlier engine, which ran `copilot --acp`, go on with their history. A
  conversation that is open in the Copilot CLI has to be closed there first.

## Usage

`server/plan-usage.ts` shows the monthly allowances (`account.getQuota`) under
Settings → Spending, and the limit tools read the same. They are information
only: an allowance that is used up says nothing about the account's other
models, so only a refusal by GitHub holds the engine back.

## Telemetry

The CLI sends GitHub telemetry of its own. The SDK's client info names the app
(`openmausbot`) and its version there, and on requests to Copilot's API. The SDK
has a switch per session (`github.telemetryEnabled`); OpenMausBot leaves it at
its default.

## Not there

- Copilot's custom agents as a choice in the model menu
- forking a conversation, or rewinding one
- turns Copilot starts itself when a background command ends
- a sign-in link in the chat for an MCP server that asks for one
- a menu of Copilot's skills
- GitHub's notes on a model, such as when it retires

## Tests

`server/drivers/copilot/*.test.ts` run the engine, and the driver with the real
engine process, on a stand-in for the SDK (`server/testing/fake-copilot-sdk.ts`).
See [GitHub Copilot engine](verification/copilot-engine.md).
