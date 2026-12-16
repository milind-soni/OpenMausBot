# Live calls: the call id and the call record

A Live call (OpenAI GPT-Live as the voice, the bot as the brain) leaves two
things in its chat. Every request spoken on it carries the call's id, and a call
that went live leaves one "call" row when it ends, which the desktop draws as a
record of what the bot did. This recipe checks both against the fake GPT-Live
(`server/testing/fake-openai-live.ts`) and the fake engine in a disposable
workspace. Nothing here touches audio, a real OpenAI key or a phone. The design
is "The call id and the call row" in
`docs/superpowers/specs/2026-09-25-live-call-bar-design.md`.

## Sub-features

- A request spoken on a call carries `callId` next to `via: "call"` on every
  path that delivers it: a new turn, a steer, the queue (also after a restart)
  and a late answer to a question. A typed line never carries one.
- A call that went live leaves exactly one `kind: "call"` row at the chat's
  active leaf, with the text `Call with <bot> · m:ss` and a `call` record. A
  call that never connected, or whose chat or bot was deleted during it, leaves
  none.
- With generated thread titles on, the bot's own engine names the call from its
  spoken requests and the title arrives as a patch of the row. With them off, or
  when nothing was asked, the row keeps `Call with <bot>`.
- The row is never bot context and never the next call's voice history.
- The desktop draws the row as a compact record: the title, the length, and the
  steps and approvals of the work the call's spoken requests started. It selects
  by call id and reads the whole transcript, so a record lists only its own
  call's work, also the steps that land after the row.

## Anyone may call, with their own OpenAI key

Live calls need no plan, from any client: the desktop app, a web browser, or a
phone through the companion. Each call uses the person's own OpenAI key: the
separate Live key when one is saved (`live.key`, `OMB_OPENAI_LIVE_KEY`, or the
desktop credential `openaiLiveKey`), else the OpenAI API key from Settings →
API keys (`openai.key`, `OMB_OPENAI_API_KEY`); `liveCallKey` in
`server/live-settings.ts`. A call on OpenAI itself sends `gpt-live-1.1` as
`session.model` (`OPENAI_LIVE_MODEL` in `server/live-call.ts`); Azure and a
custom endpoint keep `gpt-live-1` as their default name. `GET /api/config` reports `live.configured` and
`live.keySource` (`live` or `openai`), never the key. Without either key,
`POST /api/live/session` answers
`409 { "error": "Live calls use your own OpenAI key. Add it in Settings → API keys.", "needsKey": true }`
before anything reaches OpenAI, and the companion passes it to the phones
unchanged. The desktop and web app show that sentence under the call button
with **Open API keys**, which opens Settings at API keys.

```sh
pnpm exec vitest run server/live-settings.test.ts server/live-call-controller.test.ts server/routes/live.test.ts companion/test/proxy-response.test.ts
pnpm exec vitest run src/lib/live-call-media.test.ts src/components/CallView.live-mode.test.ts src/components/LiveKeyNeeded.test.ts src/components/LiveCallBar.render.test.ts
```

`server/live-call.e2e.test.ts` boots a server with no plan and no key: a
phone's start (through the companion or by its own client) and a desktop's
start answer 409 `needsKey`; after the OpenAI key is saved through
`PUT /api/config`, a phone's call starts with that key; a separate Live key
then wins; neither key appears in the config or the log.

## Codex sign-in (desktop and self-hosted servers)

Self-hosted installs (macOS, Windows, or Linux) offer **Codex (ChatGPT sign-in)**
in the **Service** picker when Cloud Home is not in use. The Codex CLI on the
server negotiates SDP; WebRTC audio stays on the caller's desktop, web, or phone.
The same admin / single-owner gate used for Azure Live applies. The saved
setting leaves the previous service and its key in the existing configuration
fields so an earlier release can read them.

```sh
pnpm exec vitest run server/live-codex.test.ts server/live-call-controller.test.ts server/live-settings.test.ts server/routes/live.test.ts server/sse-fanout.test.ts src/lib/live-call-media.test.ts
```

The Codex CLI fixture negotiates WebRTC SDP through a fake app-server. It
checks that API-key sign-in and active tools are refused, the ephemeral thread
has no tool environment or startup chat context, only the call's user
transcript is relayed, and the process stops on hang-up. The controller checks
that the transcript reaches the requested bot and thread, a spoken approval
leaves the approval card in chat, and a preconnected socket closes on
shutdown or cancellation. Progress reaches the current Codex peer through
its WebRTC commentary channel, which accepts quiet context. Replies still
use the Codex speech RPC. These checks use a disposable home and synthetic
SDP.

The call's audio is the page's own WebRTC, the same as an OpenAI call's; the
CLI only negotiates the SDP over its app-server. `localLiveCodex` accepts
`darwin`, `win32`, and `linux` and never the in-app ChatGPT plan sign-in
(`authMode: "chatgpt-plan"`), whose terms do not cover audio. Whether a
Windows build of Codex CLI answers `thread/realtime/start` has not been
checked on Windows; if it does not, the start answers 502 with
"Codex could not start Live calls. Update Codex CLI and check its ChatGPT
sign-in." and no call opens.

## Azure OpenAI as the Live provider

With `live.provider: "azure"` (`OMB_LIVE_PROVIDER=azure`) a call creates its
GPT-Live session on the person's Azure OpenAI / Foundry resource:
`POST {endpoint}/openai/v1/live/sessions` with the deployment name
(`live.azureDeployment`, `OMB_AZURE_OPENAI_LIVE_DEPLOYMENT`, default
`gpt-live-1`) as `session.model`, and the sideband attaches to
`wss://{endpoint}/openai/v1/live/sessions/{id}/attach`. Both send the resource
key as `api-key`, never as a bearer token, and the session request refuses a
redirect, since `fetch` would carry `api-key` to another host. The key is only
`live.key`; the OpenAI API key is never used for Azure. `live.azureEndpoint`
(`OMB_AZURE_OPENAI_LIVE_ENDPOINT`) must be `https` on an Azure OpenAI host
(`azureOpenAiRoot` in `server/live-call.ts`), and `PATCH /api/live/settings`
refuses any other.

`live.key` goes only where it was saved for. Saving a key records `live.keyFor`:
`openai` or `azure:<host>` (`liveKeyTarget` in `server/live-config.ts`), and
`usableLiveKey` hands the key out only while calls go there. Switching the
Service or changing the endpoint's host, through `PATCH /api/live/settings` or
`PUT /api/config`, forgets the key and asks for it again, even after changing
back (`liveSavePatch`). A new path or deployment on the same host keeps it.
`keyFor` is never taken from a request. A key saved with Azure chosen and no
endpoint answers `400`. A key with no `keyFor` is from before Azure was offered,
so OpenAI's. In the environment, `OMB_OPENAI_LIVE_KEY` with `OMB_LIVE_PROVIDER=azure`
and `OMB_AZURE_OPENAI_LIVE_ENDPOINT` is the operator's own pairing, unless the
file already says where the key may go. So a key the app forgot stays forgotten
until one is saved again, including the desktop's copy in the OS store, and a
different key in the environment takes no pairing from the file.

Without the key, or with a missing or invalid endpoint,
`POST /api/live/session` answers `409` with `needsKey` and the Azure setup
sentence before anything leaves the harness. A call keeps the endpoint it
started with even if the settings change mid-call.

Azure refuses `session.client` (`400 Unknown parameter`), so an Azure call goes
without `LIVE_DATA_CHANNEL`: the caller's data channel keeps Azure's default
events instead of "may only hang up". This is read from the code and was not
checked against Azure: assume the caller could send session or item events and
receive events holding the bot's instructions. So an Azure call is limited to
an admin, or the owner of a single-owner server (`azureLiveCallRefusal` in
`server/live-access.ts`, asked by `LiveCallController.start`, the only place a
session is created):

| Caller | Azure call |
| --- | --- |
| Desktop app's window; the owner's phone through the companion | yes |
| Single-owner server: local request, or a paired admin device | yes |
| My Cloud: the owner's session | yes |
| Team Cloud: Super admin, Admin | yes |
| Shared company workspace: admin | yes |
| Self-hosted with a sign-in list: admin session | yes |
| Team Cloud User, on the app or their phone; a workspace non-admin; a chat-only device | no, plain sentence |
| A local request where others use the server (a bot's shell): Team Cloud, shared workspace, sign-in list, a chat-only device or code | no |
| A sign-in that only moves a bot in | no |
| A published or inline page, with or without an admin's cookie | no |

The refused answer is `403 { "error": "Live calls here go through Azure OpenAI, so only an admin or the owner of this server can start one. Ask an admin if you need a call." }`,
with no `needsKey`. Nothing reaches Azure or OpenAI: a refused call never falls
back to another provider. `GET /api/config` and the stream tell a session
without the admin scope `live.provider`, never `azureEndpoint` or
`azureDeployment`. `server/live-access.test.ts` runs each caller above through
the sign-in gate and the limit. `server/live-azure-access.e2e.test.ts` does it on
the full server with a made-up key and its `fetch` stubbed.
`server/hosted-access.test.ts` does it for a shared workspace, with no key saved,
so a caller who gets through stops at the setup prompt.

## A custom endpoint as the Live provider

With `live.provider: "custom"` (`OMB_LIVE_PROVIDER=custom`) a call goes to a
server the person names that speaks OpenAI's GPT-Live API, such as their own
gateway: `POST {endpoint}/live/sessions` with `live.customModel`
(`OMB_CUSTOM_LIVE_MODEL`, default `gpt-live-1`) as `session.model`, and the
sideband attaches to `wss://{endpoint}/live/sessions/{id}/attach`. The request
is OpenAI's own: the key goes as a bearer token and `session.client` is sent.
`live.customEndpoint` (`OMB_CUSTOM_LIVE_ENDPOINT`) is read by
`customLiveApiBase` in `server/live-call.ts`: `https` on any host, or `http`
only on loopback (`127.0.0.1`, `localhost`, `[::1]`); no user name, password,
query or fragment; a bare host or one ending in `/live/sessions` becomes
`…/v1`. `PATCH /api/live/settings` refuses any other address, and the session
request refuses a redirect.

The key is only `live.key`, tied to `custom:<host>` the same way an Azure key is
tied to its host; the OpenAI API key is never sent to a custom endpoint. Without
the key, or with a missing or invalid endpoint, `POST /api/live/session` answers
`409` with `needsKey` before anything leaves the harness.

Nothing checks that a custom endpoint keeps to `LIVE_DATA_CHANNEL`, so its calls
have Azure's limit: only an admin, or the owner of a single-owner server, may
start one (`LIVE_CUSTOM_REFUSAL` in `server/live-access.ts`).

```sh
pnpm exec vitest run server/live-custom.test.ts server/live-call-controller.test.ts server/routes/live.test.ts
```

## Fish Audio Live 3 as the Live provider

With `live.provider: "fish"` (`OMB_LIVE_PROVIDER=fish`) a call uses the Fish
Audio key from Settings → API keys (`tts.fishKey`, `OMB_FISH_AUDIO_API_KEY`),
the same key Fish voices use; nothing else is asked. On the first call the
harness sets up an agent on that key's account (`server/live-fish.ts`
`setUpFishAgent`): a client tool `delegate` (`POST /v1/agent/tools`), an agent
named "<product> Live calls" (`productName` in `server/brand.ts`: MausBot, or a
white-label brand's name) on the `live3` engine in English with that tool (`POST /v1/agent/agents`),
`overrides_allowed: ["system_prompt"]` (`PATCH /v1/agent/agents/{id}`), and a
publish. It saves the agent as `live.fishAgentId` with `live.fishAgentFor`, a
short SHA-256 print of the key, so a key for another account sets up its own
agent. A saved agent that Fish answers `404` for is set up again once.
`OMB_FISH_LIVE_AGENT_ID` names an operator's own agent, used with any key and
never replaced. A Fish key saved as the Live key (`keyFor: "fish"`) is read as
the Fish Audio key while none is saved.

Each call is `POST https://api.fish.audio/v1/agent/sessions` with
`{ agent_id, overrides: { system_prompt } }` and the key as a bearer token,
redirects refused. Fish answers with a LiveKit token, which goes to the client
as `transport: { type: "fish", session, relayToken }`; the client joins with
`@fishaudio/agent-client` 1.0.0, which holds the microphone and the agent's
audio. The agent's voice is its own; the Voice setting is hidden. Hanging up
also calls `POST /v1/agent/sessions/{id}/end`. `OMB_FISH_LIVE_URL` points the
harness at a fake Fish for tests and is honoured only as `http://127.0.0.1:<port>`;
anything else falls back to Fish's own host.

An OpenAI or Azure key is never sent to Fish, and the Fish key never to them.
Without a Fish Audio key, `POST /api/live/session` answers `409` with
`needsKey` and the Fish setup sentence.

Fish has no server sideband. The client reports what it hears (final user
transcripts, the agent's speaking spans, the `delegate` tool call, the end) to
`POST /api/live/relay` with the call's random relay token, and long-polls the
same route for the bot's answers. `FishRelay` (`server/live-fish.ts`) turns the
reports into the GPT-Live sideband events `LiveCallController` already reads
and the controller's appends into commands the client hands the agent: the
answer to a pending `delegate` call as its tool result, anything later as a
user message prefixed `[OpenMausBot]`. Every report is a strict, bounded zod
shape; a wrong token or session answers `404`; the route needs the admin scope.
The `delegate` tool's arguments are ignored: the request is what the client
heard, as on GPT-Live.

Because the harness hears a Fish call only through its client's reports, a
Fish call is limited exactly like Azure (`fishLiveCallRefusal`), with the words
`Live calls here go through Fish Audio, so only an admin or the owner of this
server can start one.` The phone apps do not carry the Fish SDK yet, so a call
from iOS or Android answers `400`. The client must report `connected` within
`FISH_ATTACH_TIMEOUT_MS` (25 s, to allow a first microphone prompt).

The person needs a Fish Audio API key with Agent credit (about $0.07 per
minute of call). Live 3 speaks English only.

Checked with fixtures only: `server/live-fish.test.ts` (agent setup, session request,
errors, relay), `server/live-session-wiring.test.ts` (first-call setup, a
removed agent, an operator's agent), `server/live-call-controller.test.ts` "with Fish Audio chosen"
(a real `FishRelay` as the sideband: heard, delegated, the bot's answer back as
the delegate result, End and Fish's own end), `server/routes/live.test.ts`
(relay route), `server/live-settings.test.ts`, `server/live-access.test.ts`,
`src/lib/live-call-fish.test.ts` (client relay with a fake SDK session) and
`src/components/keys/KeysPage.dom.test.ts`. No call has been placed against
Fish Audio's live service.

## Verbatim Gemini calls and the bot's own updates

A desktop or web client starting a Gemini call sends `verbatim: true` on
`POST /api/live/session` unless `live.freeTalk` is on. The harness grants it
(`transport.verbatim: true`) only when `liveCallSettings` finds the bot's
read-aloud voice ready (`voiceReady`); a phone never gets it. A verbatim
session's locked setup is `geminiHearingSetup`: no tool, no bot instructions,
no chat history. The client (`earsOnly`) never plays, captions or answers
Gemini's output; Gemini starting to answer, or 2 s without words, ends the
person's utterance, and each one is relayed as `heard` plus a `delegate` the
client makes itself. The controller then sends no reply and no `thinking`;
its own lines go out as `speech` commands worded to be read as they stand
(`server/live-call-copy.ts`). The page speaks those and every bot reply in the
call's chat through `CallVoice` (`src/lib/live-call-voice.ts`): one queue, the
read-aloud voice, streamed replies through `SpokenReplyStream`, nothing new
while the person talks, and talking over it stops it and mutes the rest of
that message. A reply that has said all it has so far releases the queue
(the speaker stream's `onDrained`), so a prompt or update can be said while
the bot works, and speech during that silence is not a barge-in. On these
calls every bot reply in the chat is read, whoever it answers.

The bot's own updates on a call (main's `Started` / `returned` model in the
controller) go out as commentary outside any delegation; on relayed calls the
client holds such words while the person is mid-sentence
(`HOLD_WHILE_HEARD_MS` at most). On a verbatim call the controller sends none:
the read-aloud queue says them like any other reply.

```sh
pnpm exec vitest run server/live-call-controller.test.ts server/live-gemini.test.ts server/live-session-wiring.test.ts server/live-settings.test.ts server/live-fish.test.ts server/routes/live.test.ts
pnpm exec vitest run src/lib/live-call-voice.test.ts src/lib/spoken-reply-stream.test.ts src/lib/live-call-gemini.test.ts src/lib/live-call-fish.test.ts src/components/LiveCallSettings.verbatim.dom.test.ts src/components/CallView.start-request.test.ts
```

Fakes only. Not checked against Gemini: whether it obeys the instruction not
to answer (its output is dropped either way, but it is still generated and
billed), the timing of its transcription against its answer, and whether the
microphone's echo cancellation keeps the read-aloud voice from being heard as
the person talking over it.

## GPT-Live standby

`live.standby` in config.json (or `PATCH /api/live/settings`; there is no control in the app yet) opts direct OpenAI GPT-Live WebRTC calls into standby. It sends `session.wake_policy.type: "speech"` and `session.idle_timeout_s` (`live.standbyIdleSeconds`: whole seconds, 5–60; default 15), as [OpenAI documents](https://developers.openai.com/api/docs/guides/live-conversations#configure-standby). Standby is off by default and does not apply to Azure or custom endpoints. The microphone track and WebRTC session remain connected; `idleMinutes` still controls the app's own idle hang-up.

```sh
OMB_VITEST_WORKERS=3 pnpm exec vitest run server/live-call.test.ts server/live-settings.test.ts server/routes/live.test.ts server/config.test.ts server/live-call-controller.test.ts src/components/LiveCallBar.render.test.ts
OMB_VITEST_WORKERS=3 pnpm exec vitest run server/live-call.e2e.test.ts
pnpm typecheck
pnpm i18n:check
```

The e2e uses the fake provider to check the request payload, persisted settings, `session.paused`/`session.resumed`, the call remaining live while a bot reply is appended during standby, and reuse of the same provider session afterward. OpenAI documents that the same session retains conversation history on resume; this fixture does not contact OpenAI to verify that behavior, billing or microphone audio.

## User path

Start a Live call from the call button's menu, say something the bot must act
on, and hang up. The chat keeps what you said (labelled "via call"), the bot's
steps and answer, and below them one small record of the call.

## Drive and evidence

The server paths, including steer, queue, restart and late answers, need a
scripted voice, so their recipe is the end-to-end test:

```sh
pnpm exec vitest run server/live-call.e2e.test.ts server/chat-followups-restart.test.ts
pnpm exec vitest run server/live-call-record.test.ts server/live-call-controller.test.ts server/steer-queue.test.ts server/thread-title.test.ts server/delta-context.test.ts server/live-call.test.ts server/store.test.ts
pnpm exec vitest run src/lib/call-record.test.ts src/lib/live-activity.test.ts src/lib/activity-runs.test.ts src/components/CallRecordRow.test.ts src/components/ChatView.via-call.test.ts src/components/ChatView.rows.test.ts
pnpm typecheck
pnpm i18n:check
```

`server/live-call.e2e.test.ts` boots the real harness in a disposable home with
fake engines and the fake GPT-Live, starts calls the way a client does
(`POST /api/live/session`), plays the voice's side over the sideband (some
`session.input_transcript.delta` events, then a `session.delegation.created`)
and hangs up (`POST /api/live/call/end`). It checks the call id on a new turn,
a steered line, a queued line (also one lifted from the queue by Steer) and a
late answer; one row per call that went live, and none for a call that never
did or whose bot was deleted; the title patch; the row's absence from the next call's startup
history; and that the row and the server log hold none of the spoken words and
neither the log nor the event stream holds the key.
`server/chat-followups-restart.test.ts` kills a fixture server in the middle of
a dispatch and checks the recovered lines: one spoken on a call comes back with
its call id, a typed one that carried a stray call id comes back without it.

By hand, a call with no spoken request shows the row and the record. The
standalone fake cannot be scripted from the shell, so nothing is asked on it:

```sh
# terminal 1: the fake GPT-Live prints its base URL
node --experimental-strip-types server/testing/fake-openai-live.ts
# terminal 2: the renderer fixture, pointed at it (the key only ever reaches
# the fake)
OMB_OPENAI_LIVE_URL=http://127.0.0.1:FAKE_PORT OMB_OPENAI_LIVE_KEY=sk-fake \
  node --experimental-strip-types scripts/control-omb.ts ui launch
# terminal 3, with the url, botId and ui handle it prints
pnpm control:omb messages --bot BOT_ID --url http://127.0.0.1:PORT
curl -s -X POST http://127.0.0.1:PORT/api/live/session -H 'content-type: application/json' \
  -d '{"botId":"BOT_ID","sdp":"v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n","client":"desktop"}'
curl -s http://127.0.0.1:PORT/api/live/call
curl -s -X POST http://127.0.0.1:PORT/api/live/call/end -H 'content-type: application/json' \
  -d '{"callId":"CALL_ID"}'
pnpm control:omb ui wait-settle --ui /tmp/openmausbot-verify-data-XXXXXX/ui.json --timeout 60
pnpm control:omb ui snapshot --ui /tmp/openmausbot-verify-data-XXXXXX/ui.json
curl -s "http://127.0.0.1:PORT/api/threads/THREAD_ID/messages?limit=20"
```

`taskId` in the first command's JSON is THREAD_ID. Repeat the `curl` on
`/api/live/call` until `status` is `live`. Expected: the start answers `201` with
`status: "connecting"`; the hang-up answers `status: "ended"` with
`endReason: "hung-up"`; the last command lists one `kind: "call"` row whose
`call` holds `callId`, `botId`, `client`, `startedAt`, `endedAt`, `seconds: 42`
(the fake reports 42 s of usage, whatever the wall clock) and `endReason`, and
no `title`, because nothing was asked; and the snapshot's transcript has
`group "Live call: Call with Pepper, 0:42"`. Stop the fixture with Ctrl-C.

## Gotchas

- `pnpm control:omb messages` projects a fixed set of fields: it shows the
  row's `kind` and its text, but not `via`, `callId` or `call`. Read the last
  command above for those.
- A call is titled only from what was asked on it: a call where nothing was asked is never titled.
- The fixture's fake engine answers a title one-shot from
  `FAKE_CLAUDE_TEXT_ROUTES`, which crosses into the fixture like the other
  `FAKE_CLAUDE_*` variables. Without a route it answers "fake generated text".
- A call that must not go live needs the sideband refused with a 404
  (`refuseNextAttach(404)` in the e2e). Node's WebSocket retries a refused 401
  upgrade and the retry is accepted.
- Only one call runs at a time: while one is open, another start answers `409`.
  End a call a failed run left open, or restart the fixture.
- `OMB_OPENAI_LIVE_URL` crosses into a fixture only when it is a loopback
  `http://127.0.0.1:PORT`, and `OMB_OPENAI_LIVE_KEY` only with it.
- Without `OMB_OPENAI_LIVE_KEY` the fixture answers every start with `409`
  `needsKey`, and the desktop shows "Live calls use your own OpenAI key" with
  **Open API keys** under the call button. That is the way to see it by hand.

## Boundaries

- No audio, WebRTC, real OpenAI key or bill. The scripted voice sends what the
  e2e sends; GPT-Live may time its transcripts and delegations differently.
  Each client is still tested with real audio and a real key before its PR, as
  the call bar's design says.
- The title one-shot is the fake engine's scripted answer. This proves the gate,
  the excerpt (spoken requests only) and the patch, not the quality of a title.
- The renderer here is the web renderer in headless Chrome, not the packaged
  Electron shell. The e2e is POSIX-only (its fakes are shebang scripts), so
  Windows is not exercised.
- Phone builds read the same wire fields and, when they do not know the kind,
  the row's text; their own record is verified in SupaMaus/mausbot-mobile.
- Approval lines in a record ("Allowed", "Denied", "Expired", "by voice"), a
  hang-up while a turn is still working, a step that never reported how it went
  (running only while the chat works) and a call that began before the loaded
  page (the record says some of it may be in earlier messages) are covered by
  `src/lib/call-record.test.ts`, `src/components/CallRecordRow.test.ts` and
  `src/components/ChatView.via-call.test.ts`, and a spoken yes by the e2e's
  approval test. The fixture run below does not draw them.

## Last exercised

2026-10-08, isolated macOS fixture from `ui launch` on `feat/live-call-record`
at 0d761f09: harness on port 22340, the fake GPT-Live on a loopback port, the
fake engine, and headless Chrome for Testing 153 through agent-browser 0.37.0.
Generated titles were switched on with `ui flag --set
features.llmThreadTitles=true` after the first call, and a
`FAKE_CLAUDE_TEXT_ROUTES` entry answered the title prompt. The voice's side of
the calls that asked something was played by a throwaway script, not kept in the
repository, that called `startFakeOpenAiLive` and `emit` the way the e2e does.

- Call A, titles off: the spoken request "what is six times seven" landed as a
  user line with `via: "call"` and a `callId` equal to the call's id, the bot ran
  a Bash step and answered, and the voice was told the answer. After the hang-up
  (`endReason: "hung-up"`) there was one row, `Call with Pepper · 0:42`, with
  `seconds: 42` (the fake's usage, though start to end took 2.6 s on the wall
  clock), no title, and no patch within 12 s.
- Call B, titles on: the same, plus a message typed while the call was up. The
  typed line carried no `via` and no `callId`. The row was written untitled, and
  `Times table question` arrived as a `message.patch` of the same row, whose
  `text` stayed `Call with Pepper · 0:42`.
- Call C, the fake refused the sideband upgrade with a 404: the call ended
  `sideband-lost` with `seconds=0` in the log and left no row.
- Call D, live with nothing asked and titles on: one row, no title.
- Renderer: three `region "Live call: …"` records and none for call C. A read
  "Call with Pepper, 0:42" with one line, "Running a command (Done)". B read
  "Times table question, 0:42" with one line, although the typed turn ran its own
  Bash step during the call; that turn's chip and reply sit above the record,
  unlisted. D read "Call with Pepper, 0:42" with no lines. The sidebar row kept
  previewing the bot's last reply, not the record.
- The fixture's log had a `call started` and a `call ended` line for each of the
  four calls, `text=(spoken)` for the spoken turns, and neither the spoken words
  nor the key anywhere.
- Ctrl-C stopped the fixture and removed its data directory; no fixture, preview
  or driver process was left. The log stays at its printed path.
- `pnpm exec vitest run server/live-call.e2e.test.ts server/chat-followups-restart.test.ts`:
  2 files, 18 tests passed in 258 s with the machine's load average above 150.
  The 13 unit files in the second and third commands above: 404 passed.
- Since that run the final fix wave changed what the renderer draws: the record
  is a `group`, so the snapshot lists `group "Live call: …"` where this run saw
  `region`; the words a screen reader hears after a step are the tool chip's own
  ("Running a command (Completed)", where this run saw "(Done)"); a long line
  truncates inside the pill; and a step the harness never settled reads as
  running only while the chat works, and as a dash after.

## Re-exercised after the final fix wave

2026-10-09, the same isolated fixture (`ui launch`, the fake GPT-Live driven by
the same throwaway script, headless Chrome for Testing 153) on
`feat/live-call-record` at 40099d93, whose production code is d81c3b05's: one
call, titles off, one spoken request ("what is six times seven"), hung up.

- The row was written as before (`Call with Pepper · 0:42`, `seconds: 42`,
  `hung-up`, the spoken line carrying the call's `callId`). `ui snapshot`
  listed `group "Live call: Call with Pepper, 0:42"` with `StaticText "Call with
  Pepper"`, `StaticText "Running a command"` and `StaticText "(Completed)"`, and
  no `region`. The screenshot showed the pill centred under the reply, the
  waveform glyph, the title, `· 0:42` and one line with a check.
- Width, measured in the page: with a line of about 300 characters the pill
  stayed at its 32 rem limit, the list inside it at 478 px, and the line
  truncated; with `max-w-full` taken off the list (the old markup) the list
  measured 1816 px and ran from -108 px to 1708 px, past both sides of the
  pill.
- `text-ink-tertiary`, the dash's colour, resolved to a real colour
  (`rgba(252, 252, 252, 0.565)`, against `0.6` for the pill's own text). The
  console held four debug and two info entries and no error or warning.
- Not driven here, because the fake engine settles every tool call it makes and
  a page of more than 200 messages is out of reach of a hand run: a step with no
  outcome (the dash), "Expired", and the partial-record hint. The component
  tests pin them (`src/components/CallRecordRow.test.ts`,
  `src/components/ChatView.via-call.test.ts`).
- SIGINT to the exact `ui launch` pid removed its data directory and the driver
  was stopped; `ps` showed no fixture, preview, driver or browser process left.
