# Decision model

OpenMausBot can use a fast decision model to pick things for your bots. It
answers in a few hundred milliseconds for a fraction of a cent. It never does
the work: the chosen bot still runs its own turn on its own engine. Four
providers are supported: Cloudflare's Clef on
[Workers AI](https://developers.cloudflare.com/workers-ai/) (free tier),
TypeSafe's [Jev](https://typesafe.ai) (the default), a model of your choice
on [OpenRouter](https://openrouter.ai), and a custom endpoint of your own that
speaks System One or OpenAI Decisions.

Everything is in **Settings › AI › Routing and extraction** (Advanced mode): the
Cloudflare Workers AI card, the Jev/OpenRouter/Custom endpoint picker under
**Another key**, for OpenRouter the model, for a custom endpoint its base URL,
model ID and protocol, one master switch, each key with **Save** and
**Test**, and a switch for room routing (**Who answers in rooms**). Each
provider keeps its own key. Picking **Custom endpoint** makes it the only one
that decides; picking Jev or OpenRouter does not choose whose key decides: the
fixed order below does. To use Workers AI or OpenRouter while a
Jev key is saved, clear the Jev key (an `OMB_JEV_API_KEY` in the environment
replaces the saved one, so remove it too). OpenRouter needs no key here when
you already saved one under **Settings → API keys**: the decision model uses
that one.

With **Custom endpoint** picked, only the custom endpoint decides, and nothing
does until its base URL and key are saved; any other key saved stays unused
until another provider is picked. Otherwise, with several keys saved, one fixed
order picks whose key decides: your own Jev key, then your own Workers AI key,
then Cloud's included decisions, then OpenRouter. A custom endpoint's key is
not part of that order.

## Cloudflare Workers AI (free tier)

A Cloudflare token decides with Clef (Clef-flash by default, Clef for a bot's
own `decide` call) and also reads with Clairic, the
extraction model the inbox uses (see
[proactive-routines.md](proactive-routines.md)). It needs two values:

1. **Account ID.** In the Cloudflare dashboard, open **Workers AI** and choose
   **Use REST API**, and copy the Account ID (32 characters: digits and the
   letters a to f).
2. **API token.** On the same page, choose **Create a Workers AI API Token**,
   then **Create API Token**, and copy it. A custom token needs both
   **Workers AI - Read** and **Workers AI - Edit**.

Paste both into the **Cloudflare Workers AI (free tier)** card and choose
**Save**. The token alone is refused: it must come with its account ID.
Saving checks the token and switches the decision model on. Once it is saved,
**Test** with no new token pasted also checks extraction: *Cloudflare answered
in … ms. Extraction works too.*

Cloudflare's free allocation is 10,000 Neurons a day, on the Workers Free and
Paid plans. Past it, requests fail until the daily reset (00:00 UTC) on Free,
and are billed on Paid
([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)).
A failed decision falls back as described in "It fails open".

## Choosing a provider

- **Cloudflare Workers AI** runs Clef on your own Cloudflare account, free up
  to the daily allocation above, and the same token also reads mail with
  Clairic.
- **TypeSafe Jev** is a classifier built for this: it returns calibrated
  probabilities, and the 0.6 threshold below was measured against it.
- **OpenRouter** routes to one of OpenRouter's own *decisions models* (Jev,
  Perplexity's Decider, Mercury Decide and others), with the default
  `typesafe/jev-1.13` (Jev, billed to your OpenRouter account). They take Jev's
  request as it is and answer in Jev's shape, through OpenRouter's Decisions
  API, and the answer goes through the same checks. Calibration varies by
  model, so the 0.6 threshold has not been validated for each one; run the
  live eval (see "Measuring it") before relying on one. A wrong or unsure
  answer still only costs the fallback below. A general chat model can be
  saved by hand (`openrouterApi: "chat"`): it is asked for a strict JSON
  answer in the same shape through chat completions, and its probabilities
  are its own estimate.

- **Custom endpoint** sends decisions to a gateway you run or rent. Give it a
  **Base URL** (for example `https://gateway.example.com/v1`; https, or http to
  this machine only), the **Model ID** it serves, its **Protocol** and its API
  key, sent as `Authorization: Bearer <key>`:
  - **System One** posts Jev's request (`model`, `state`, `questions` keyed by
    id) to `{base URL}/systemone` and reads `answers` by question id.
  - **OpenAI Decisions** posts `model`, `input` (the state as text) and an
    ordered `questions` list (`predicate`, `choice` with `choices`, `score`
    with `levels`) to `{base URL}/decisions`, with no `stream` field (OpenAI
    refuses one), and reads `answers` by position.
  - **OpenAI-compatible chat** posts a chat completion to
    `{base URL}/chat/completions` with `temperature: 0` and a strict JSON
    schema (`response_format` `json_schema`), the same request an OpenRouter
    chat model gets minus OpenRouter's own `provider` option, and reads the
    answers from the reply's message. Any server that honours JSON schema works,
    for example Gemini's OpenAI-compatible endpoint
    (`https://generativelanguage.googleapis.com/v1beta/openai`, model
    `gemini-2.5-flash`) or a local one. Chat models are not calibrated like
    decision models, so their probabilities are rougher: use **Test** first.

  Answers go through the same checks as every other provider's. A custom
  endpoint decides only: it does not read mail or a bot's `extract` calls,
  which keep the reading providers below. **Test** shows how long it took,
  like OpenRouter's.

The model list holds decisions models first: a curated set, in the order of
OpenRouter's decisions ranking (Google's Gemini Decision 1 included), that
shows only what OpenRouter's public catalog
(`/models?output_modalities=decisions`) still lists, then the rest of that
catalog. Last, under **Gemini chat models (not calibrated)**, come the Gemini
Flash chat models that catalog's text list (`/models?output_modalities=text`)
says take a strict JSON schema; picking one saves `openrouterApi: "chat"`, so
its probabilities are its own estimate (and extraction uses it too, as with
any chat model). Use **Test** to check it answers in time. Other chat models are not offered, though
one saved by hand with `openrouterApi: "chat"` still works. If OpenRouter's
catalog cannot be loaded, Settings shows the curated list and says so. A model saved by id (`decider.openrouterModel`) is
used even if the list does not carry it. **Test** shows how long the model took;
above the effective room routing timeout, rooms fall back to the lead.

## What it decides today

**Who answers in rooms.** A room whose responder is set to **Auto (Jev)** asks
the decision model who should answer each message that @mentions nobody; the
key that decides follows the order above. The responder setting keeps the name
**Auto (Jev)** under any provider. The question offers
the room's active bots, each described by name, title and description, plus
"several members". The state it reads is the room's name, its people, the last
room lines (the same window room turns use, clipped in size) and the new
message.

- If one bot comes back with a probability of at least 0.6, only that bot
  answers.
- If "several members" comes back at 0.6 or above, every member answers.
- Anything less sure goes to the room's fallback: the lead it had before it
  became Auto, or else its first member. That is what a lead-mode room does
  today.

**Who answers in meetings.** In a voice meeting on This computer or My Cloud, Jev picks
the speaker for a line that names nobody when the meeting's own AI can't. It
has its own switch, `decider.jobs.meetingRouting`, and only Jev decides here:
your own Jev key first, else a signed-in, paid Cloud Pro or Max plan, which
needs no key. With your own key the switch follows **Who answers in rooms**
until you set it. With a plan it stays off until you turn it on, and it does
not wait on the master switch. A plan's access on This computer covers
meetings only. Typed rooms there still need your own key. On My Cloud,
the same switch asks the included relay with the `meetingRouting` seam, which
Cloud answers for paid Pro and Max plans only. Any refusal (402 for another
plan or a trial, 400 from a Cloud service that doesn't know the seam yet) counts
as no answer, and the meeting's own AI chooses. The Cloud's page isn't told its
plan, so the setting names the plans.

@mentions, `@everyone`, team goals and the other responder modes never ask
the decision model. The message is appended and the send returns straight away; the answer
is awaited only when the room's turn starts, up to its room routing timeout.

**Reasoning effort per message** (off by default). On a follow-up, Auto also
tells the decision model which level it picked for the previous message, so
"Go ahead" after a hard task can be told apart from "Go ahead" after an easy
one. The decision model sees the level only when that message got a finished
reply from the same model and engine. It is a hint: the decision model can pick
another level, and an answer below 0.8 still leaves the turn without one.
Earlier messages are never sent, and a restart forgets the hint.

Settings has no timeout fields; the defaults fit each provider. To override
one, set `decider.timeouts.roomRoutingMs` or `decider.timeouts.turnEffortMs`
in `config.json`.
Each takes whole milliseconds from 50 through 30,000. When omitted, each
defaults to 5,000 ms on Workers AI and 1,500 ms on other providers. A longer
timeout gives the model more time to decide but can delay the first reply.
If Auto effort times out, the turn sends no effort. A Codex thread or live
Grok session keeps the effort from the last turn that set one.

A reply whose speaker the decision model picked shows a small line under it:
*Picked by Jev · 94%*, *Picked by OpenRouter · 94%* or
*Picked by Clef · 94%* or *Picked by your decision endpoint · 94%*.

New rooms start on Auto while the decider and its room job are on. Existing
rooms keep their mode. With the decision model off, an Auto room shows a
one-line hint and answers like lead mode.

Browser clicks, tool selection and where work runs are listed as "Coming
soon" and have no switch yet.

## It fails open

The decision model never blocks or delays a turn beyond its short budget.
With no key, the switch off, the job off, a timeout, a network error, an HTTP
error (401, 429, 529, 5xx), or an answer that does not check out (a choice
that was not offered, a probability that is not a number, a choice that is
not the most likely option), the room does exactly what it would have done
without it. Every answer is validated before it is used, whichever provider
gave it.

OpenRouter adds a few failures of its own, all handled the same way: a model
that answers in something other than the JSON asked for, a 200 response that
carries an error, no host available for the model with the requested
parameters, and 402 when the account is out of credits. **Test** says the
account is out of credits for a 402.

## What is logged

Each call that reaches the model adds one row to
`~/.openmausbot/decider-log/YYYY-MM.ndjson` (mode 0600). This is separate
from the approvals log in `decisions/`.

```json
{"at":"…","seam":"roomRouting","provider":"jev","ok":true,"choice":"<bot id>","pTop":0.94,"margin":0.9,"latencyMs":341,"inputTokens":712,"stateHash":"3f1c…"}
```

With OpenRouter, `provider` is `"openrouter"` and the row also has a `model`
field with the model id that was asked; a custom endpoint's rows say
`"custom"` and carry its model ID the same way. With Workers AI, `provider` is
`"workersai"` and a successful row has `model`, the model that answered. A row
never holds the message text, the bots' descriptions or the key; a
16-character hash of the state is enough to spot repeats. Failed calls record
the reason (`timeout`, `overloaded`, …) and the HTTP status. Month files are
kept for the approvals log's retention window (180 days by default).
The log stays on this machine: workspace backups leave it out.

## Where the key lives

- **Desktop app:** in the operating system's encrypted store
  (`credentials.bin`), like the other workspace keys. The server receives the
  Jev key as `OMB_JEV_API_KEY`, the OpenRouter key as
  `OMB_OPENROUTER_DECIDER_KEY`, the Workers AI token as
  `OMB_WORKERS_AI_TOKEN` and a custom endpoint's key as
  `OMB_CUSTOM_DECIDER_KEY` at start-up; `config.json` keeps only an empty
  placeholder.
- **Server or browser use:** in the server's own `config.json` (mode 0600),
  under `decider.key` (Jev), `decider.openrouterKey` (OpenRouter),
  `decider.workersAiToken` (Workers AI) or `decider.customKey` (a custom
  endpoint). `OMB_JEV_API_KEY`, `OMB_OPENROUTER_DECIDER_KEY`,
  `OMB_WORKERS_AI_TOKEN` and `OMB_CUSTOM_DECIDER_KEY` override them.
- **A custom endpoint's base URL, model ID and protocol are not secrets.**
  They are kept in `config.json` and shown back in Settings.
- **The Cloudflare account ID is not a secret.** It is kept in `config.json`
  as `decider.workersAiAccountId` and shown back in Settings.
- **The OpenRouter key is shared with your OpenRouter models.** The decision
  model uses the first of these it finds:
  1. a key saved here, in **Settings › AI › Routing and extraction**
     (`decider.openrouterKey` or `OMB_OPENROUTER_DECIDER_KEY`): the optional
     "use a different key" override, which wins so a key saved before
     sharing keeps working;
  2. the OpenRouter key under **Settings → API keys** (`openrouter.key` or
     `OMB_OPENROUTER_API_KEY`);
  3. none: it is off until one is saved.

  With the shared key, Settings says **Using your OpenRouter API key** and links
  to **API keys**; the master switch is available without pasting anything, and
  **Test** checks the shared key. Choosing OpenRouter does not turn decisions
  on by itself: the switch stays off until you switch it on. Clearing a key
  saved here falls back to the shared key and leaves the switch as it is.
  Decisions spend from the same OpenRouter account as your OpenRouter
  models. The shared key is sent only to OpenRouter's own address: with an
  `openrouterBaseUrl` set to anything else, only a key saved here is used. If
  the shared key is later removed, a switch left on stops having any effect
  until a key is saved again.
- **Cloud Pro:** decisions are included, with no key to paste. With no key of
  the person's own, the Cloud home uses its relay token
  (`OMB_CLOUD_DECIDER_TOKEN`), sent only to the Admin's relay, never to Jev or
  `baseUrl`, and only for the requests the relay accepts: room routing, inbox
  triage, a bot's own `decide` call and the key check, plus extraction for inbox
  reading, a bot's own `extract` call and the extraction key check (other jobs
  need a key of the person's own). Settings says **Included with your Cloud
  plan**, and the master switch is on until someone switches it off. A Jev or
  Workers AI key saved here wins for decisions (for reading, only a Workers AI
  key does); clearing it falls back to the included decisions. For decisions the
  relay speaks Jev's API only, so the included decisions are Jev's, and they
  come before an OpenRouter key whichever provider is selected. See
  [cloud-pro.md](cloud-pro.md), "Included Boat computers, voice and decisions".

The keys are write-only: `GET /api/config` reports only whether one is saved,
the provider and model, the Workers AI account ID (not a secret), and which
switches are on. Engines never inherit
them, and diagnostics exports mask them. Saving a key makes one tiny test
call; a key the provider rejects is not saved. The **Test** button makes the
same call on demand and, with no key pasted, also checks extraction. A Jev
room decision costs about $0.00003; the test call costs less. An OpenRouter
decision costs whatever the chosen model charges, usually a similar fraction
of a cent.

## What leaves this machine

Each decision goes to the provider whose key decides (see the key order
above). A room decision sends the state described above (the room's name, its
people, recent room lines and the new message) and the bots' descriptions. A
bot's own `decide` call sends the text and questions the bot writes. Inbox
triage sends what is listed below, and a bot's own `extract` call sends its
text or image to the reading provider. With Workers AI the provider is
Cloudflare, or the server `workersAiBaseUrl` points to, which also receives the
token. With OpenRouter that is OpenRouter and the host it routes the model to,
under OpenRouter's privacy settings and your account's data policy, or the
server `openrouterBaseUrl` points to, which also receives the key;
OpenMausBot does not set a data-collection preference. With a custom endpoint
it is the server at its base URL, which also receives its key.

Inbox triage first has each new email read, when a reading provider is set:
the first of your own Workers AI key (Clairic and Clef-flash each get the
email), Cloud's included relay, then OpenRouter. A Jev key is not used for
reading. Through OpenRouter, mail is read by `google/gemini-2.5-flash`, or by
your decision model when it is saved with `openrouterApi: "chat"`, with the
same OpenRouter key. The provider whose key decides then gets the email's
sender, subject and preview, the details that were read (such as an ask or a
deadline) and up to 20 recently dismissed senders.

Inbox triage has no switch in Settings: it stops with the master switch, or
with `"inboxTriage": false` under `jobs` in `config.json`. Either way, that
does not keep mail on the machine: the inbox watch can then sort mail with the
bot's own engine. Pause the watch to stop that (see
[proactive-routines.md](proactive-routines.md)). Likewise, switching room
routing off stops only the decision request: the bots' own engines still
receive the room's lines.

## Turning it off

Switch off **Use fast decisions and extraction** (**Use OpenRouter for fast
decisions** when OpenRouter's key decides) to stop every decision. Clearing a
key hands over to the next key in the order above (another key of yours,
Cloud's included decisions, or the OpenRouter key under **Settings → API
keys**); decisions stop only when no key is left. To keep the decision model
on but stop room routing, switch off **Who answers in rooms**. To stop one
room asking, set its responder to a lead, **Everyone responds** or **Only when
mentioned**.

## Configuration reference

```json
"decider": {
  "enabled": true,
  "provider": "jev",
  "key": "",
  "baseUrl": "https://api.typesafe.ai",
  "openrouterKey": "",
  "openrouterModel": "typesafe/jev-1.13",
  "openrouterApi": "decisions",
  "openrouterBaseUrl": "https://openrouter.ai/api/v1",
  "workersAiToken": "",
  "workersAiAccountId": "",
  "workersAiBaseUrl": "https://api.cloudflare.com/client/v4",
  "customKey": "",
  "customBaseUrl": "https://gateway.example.com/v1",
  "customModel": "<decision-model-id>",
  "customApi": "systemone",
  "reasoning": "default",
  "jobs": { "roomRouting": true, "inboxTriage": true }
}
```

`provider` is `"jev"`, `"openrouter"`, `"custom"` or `"off"`. A config with no
`provider` is Jev, so existing files keep working unchanged. `openrouterKey` is
optional: left empty, the decision model uses the top-level `openrouter.key`.

`baseUrl` points at a Jev-compatible server instead of TypeSafe's. It has no
Settings UI. It must be https, or http to this machine only. Requests go to
`{baseUrl}/v1/systemone` with model `jev-latest`.

`openrouterModel` is an OpenRouter model id (`vendor/model`); unset means
`typesafe/jev-1.13`. `openrouterApi` says which OpenRouter API serves it:
`"decisions"` or `"chat"` (the default for a saved model; the default model is
a decisions one). Settings sets it from the model picked, and saving a model
without it makes it `chat`. `openrouterBaseUrl` points at another
OpenRouter-compatible server instead of OpenRouter, with the same
https-or-loopback rule and no Settings UI; only `openrouterKey` is sent there,
never the key from **Settings → API keys**. A chat model's requests go to
`{openrouterBaseUrl}/chat/completions` with `temperature: 0`, a strict JSON
schema, and `provider.require_parameters`. A
decisions model's go to `/alpha/decisions` beside it (for the default base,
`https://openrouter.ai/api/alpha/decisions`), with Jev's request body. That
API is alpha at OpenRouter and may change. The model list comes from
`GET /api/decider/models`, which needs no key and spends nothing.

`reasoning` is how hard a chat model thinks before it answers, for decisions
and for extraction on OpenRouter: `"off"`, `"low"`, `"medium"`, `"high"`, or
`"default"` (the default), which sends nothing and leaves it to the gateway or
the model. Many gateways think at their highest by default, and these jobs are
simple, so `off` or `low` often makes them faster and cheaper. On OpenRouter it
goes as `reasoning.effort` (`"none"` for off); to a custom endpoint's
`chat/completions` it goes flat as `reasoning_effort`, the way OpenAI takes it.
A decisions model, and Jev's and Workers AI's protocols, take no such setting.
Settings shows the Effort row on OpenRouter, where extraction always reads a
chat model, and for a custom gateway only with `customApi: "chat"`.
If an endpoint refuses the field, set it back to `"default"`.

`customBaseUrl` follows the same https-or-loopback rule, and a custom key is
used only with one. `customApi` is `"systemone"` (the default),
`"decisions"` or `"chat"`; requests go to `{customBaseUrl}/systemone`,
`{customBaseUrl}/decisions` or `{customBaseUrl}/chat/completions` with
`customModel` as the model.

`workersAiAccountId` is 32 hexadecimal characters. `workersAiBaseUrl` has no
Settings UI and follows the same https-or-loopback rule. It is the REST root
the account path is added to; Cloudflare's own includes `/client/v4`.
Requests go to
`{workersAiBaseUrl}/accounts/{workersAiAccountId}/ai/run/@cf/cloudflare/clef-flash`
(or `clef`, or `clairic` for extraction).

## Measuring it

`server/decider/room-routing.eval.test.ts` replays 53 labelled room messages
(`server/decider/fixtures/room-routing.json`) against the live model. It is
skipped unless `OMB_JEV_LIVE_EVAL=1` is set with a key, and costs about
$0.002 per run. The same eval runs against OpenRouter with
`OMB_OPENROUTER_LIVE_EVAL=1` and `OMB_OPENROUTER_DECIDER_KEY`, using the
model in `OMB_OPENROUTER_EVAL_MODEL` (else the default); the cost depends on
the model. It is the check for whether a model's own probabilities hold up at
the 0.6 threshold.

`server/decider/turn-effort.eval.test.ts` does the same for Auto effort, with
46 synthetic messages at the 0.8 threshold and the same variables.
