# OpenCode

OpenCode is an optional OpenMausBot engine. OpenMausBot runs the maintained
OpenCode CLI through its ACP stdio interface, so sessions, streaming, coding
tools, permission requests, MCP integrations, resume, and cancellation use the
same runtime as the other ACP engines.

## Setup

1. Install the official CLI using the
   [OpenCode installation guide](https://opencode.ai/docs/).
2. Connect the providers you want in the OpenCode app, run
   `opencode auth login`, or save the provider's key in OpenMausBot under
   Settings → API keys → **Keys for other OpenCode providers**. On an OMB
   Cloud, which has no terminal, save the key there.
3. Restart OpenMausBot. It reuses OpenCode's existing connections and model
   configuration automatically.

For OpenRouter, Fireworks AI, DeepSeek, Cline or your own provider, see
[Other model providers](../apps/docs/content/docs/providers/model-providers.mdx).

OpenCode includes anonymous free models. A Zen, Go, OpenRouter, or other
provider connection expands the catalog according to the installed CLI. An
OpenCode API key can optionally be stored under Settings → API keys. It is
write-only and injected as `OPENCODE_API_KEY` only into the OpenCode child
process; it is not sent to the renderer, logs, analytics, snapshots, error
messages, or command arguments.

Keys for OpenCode's other providers go under **Keys for other OpenCode
providers** in the same place, each under the environment name OpenCode reads
it from: `VENICE_API_KEY` for Venice, `GROQ_API_KEY` for Groq, and so on. This
works on the desktop and on My Cloud, where there is no terminal to export
them in. Each key is write-only (Settings shows its name, never the key), is
kept in the server's own config, and is passed only to the OpenCode process;
saving one reloads the engines, so OpenCode lists that provider's models
straight away. On a Cloud, a hosted team or an organization's desktop,
OpenCode still never reads provider keys from the server's own environment;
the keys saved here are the exception. Names OpenMausBot keeps for itself
(`OPENCODE_*`, `OMB_*`, and the keys it saves for other engines, such as
`XAI_API_KEY`) are refused, and up to 20 keys can be saved.

OpenMausBot does not copy or rewrite `auth.json`. The OpenCode CLI remains the
owner of provider authentication, and the same Zen or Go connection used by
the OpenCode desktop/TUI is used by OpenMausBot.

## Models

The model picker runs `opencode models --verbose` against the configured binary
and preserves every exact `provider/model` ID returned by the CLI. This can
include Zen (`opencode/*`), Go (`opencode-go/*`), third-party providers, custom
configuration, and local endpoints. If discovery temporarily fails, the last
successful catalog is used, followed by a small anonymous-model fallback.

Before every prompt, ACP receives `session/set_config_option` with
`configId: "model"` and the exact selected provider-qualified model ID.

A turn also asks for its model when the session's own list lacks it. OpenCode
goes on with a model the session already ran on and refuses one it no longer
has; the chat then says that OpenCode can't use that model and offers
**Switch model**. No other model takes its place, because that would bill a
model nobody chose, or send the work to a free one, whose maker may use it to
improve the model. Only one of OpenCode's own free models gives way when it is
gone, to another of them, with a notice in the chat.

A model OpenCode hides through a `whitelist` (or `blacklist`) under its
provider in `opencode.json` is missing from the picker too; add its id to
that list to see it.

Some models take a limited number of tools per request (OpenCode Zen's free
models refuse more than 128). When a model refuses a turn for that,
OpenMausBot retries it once with each MCP server listing only its share of
what OpenCode's own tools leave, keeps doing so for that model until it
restarts, and logs how many tools each server left out.

## Usage limits

Zen's free models have an allowance of their own, apart from any Go
subscription on the same login. A free model that reaches it ("Free usage
limit reached…") holds that login's free models, never the account: new turns
can still run on its paid models, Go's included. A limit holds the provider it
comes from — a Go limit holds the Go subscription's models, a limit on another
provider's key holds that provider's models — and leaves the instance's other
providers working until its window resets. Only a refusal that names no
provider holds the whole account, as with the other engines.

The limit card and the plan panel read Go's rolling, weekly and monthly
windows from `opencode.ai/zen/go/v1/usage` with the key saved under Settings →
API keys, or the login `opencode auth login` keeps in `auth.json`. An OpenCode
2 install keeps its logins in its own database instead, so saving the key in
OpenMausBot is what makes those windows readable there.

## A turn that never answers

A turn whose OpenCode process sends nothing at all for 20 seconds gets one
notice in the chat ("Maus hasn't heard back from OpenCode yet.") with **Switch
AI** and **Connect your subscription** (`server/first-reply-rescue.ts`; every
engine gets the same notice). Silence here usually means the CLI is signed out,
the model is outside the account's plan, or the free allowance is spent — the
three cases differ in the OpenCode log, not in the notice.

## Testing

Normal unit and ACP protocol tests do not require a subscription. Live tests
must be explicitly enabled and must never print credentials or upload native
protocol logs from a credentialed run.
