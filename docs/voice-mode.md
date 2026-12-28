# Voice in OpenMausBot

Historical decision doc, 2026-08-14. It records the original ElevenLabs-only
shape; the current product also supports Fish Audio, built-in Mac voices, and
local Chatterbox. See the current [voice guide](../apps/docs/content/docs/bots/voice.mdx).

## Shape

```
Renderer (src/)                        Harness (server/)
├── lib/tts/index.ts   the speaker     ├── tts/speech-text.ts  markdown → speakable
│     queue · prefetch · interrupt     └── tts/elevenlabs.ts   verify · voices · synthesize
└── components/CallView.tsx
      Apple STT endpointing            POST /api/tts/prepare → utterances
                                       POST /api/tts/speak   → mp3 bytes
```

One voice provider: **ElevenLabs, bring your own key**. No local model, no
second provider, no fallback ladder — if there is no key, voice is off and the
buttons say so.

## Why the key stays on the harness

The renderer never talks to ElevenLabs. `GET /api/config` reports
configured-or-not booleans and nothing else, which is the same rule every other
credential follows, and it is worth more than a saved round trip. So the app
asks the harness for audio and the harness holds the key.

A provider's key is saved once. OpenAI and Grok voices use the OpenAI and
Grok (xAI) keys under **API keys**. Gemini voices use the Gemini key
(Google AI Studio) saved for voices and, when there is none, the Gemini key
saved for images, so one Gemini key covers voices, images and video clips.

Two states worth distinguishing, because they need different instructions:
`configured` (a key is saved) and `ready` (a key *and* a chosen voice). Speaking
without either throws `NoVoiceConfigured`, which the route turns into a 409 —
"you haven't set this up" is not a provider failure and should not look like one.

## The spoken register

The half that decides whether this is pleasant. Agents write for a screen:
fenced code, file paths, tables, link soup. Read aloud verbatim, a diff is four
minutes of punctuation and `server/drivers/acp/core.ts` is "server slash drivers
slash a c p slash core dot t s".

`speech-text.ts` says the prose, names the artifacts, drops the syntax. It also
splits into utterances, because that is the unit of work — one request, one clip,
and the client fetches the next while the current one plays. One request per
utterance rather than the streaming-input WebSocket: same perceived latency, far
fewer moving parts, and no socket to leak when a turn is interrupted.

## Call mode

**Calls are half-duplex, on purpose.** The dictation helper is
`SFSpeechRecognizer` on raw `AVAudioEngine` input with no acoustic echo
cancellation. A microphone left open through playback transcribes the bot's own
voice back into the conversation and the two of them talk forever. So the mic is
live only when the bot is not speaking, and interrupting is a tap, the Space bar,
or Escape.

**Room meetings on macOS 14 or later can be talked over.** One helper session
(`--talk-over`) runs for the whole meeting with Apple's voice processing, which
takes the Mac's own output out of the microphone. The app tells it whose turn it
is through `--turn-file`. While a bot speaks, nothing is transcribed until a
voice fills most of 300 ms. The helper then sends `voice: true` and recognizes
from 700 ms earlier. The call window pauses the bot at once and gives up its turn
when words arrive. If none do, the bot goes on from the same place. After three
such false stops in a minute, only recognized words stop a bot. Words that match
the phrase being read are taken for an echo, unless the person goes on once the
bot is silent. The person's next line carries `cutOff`: how far the line had got
and which lines were never read.

The helper reports `no-echo-cancel` when voice processing is unavailable or
gives no sound, and the meeting goes on half-duplex. After `audio-changed` (new
headphones, another app's call) the window starts another session.

**Turn detection stays native and local.** A buffer-backed
`SFSpeechRecognizer` does not emit `isFinal` just because the speaker becomes
quiet; it finalizes only after its audio stream ends. Call mode therefore starts
the native helper with a silence timeout. Once a non-empty transcript stops
changing for the saved pause (1.7 s by default, `tts.callPauseMs` in Settings →
AI → Other services → Voice and calls), the helper stops capture and calls
`endAudio()`, which produces the final transcript sent to the renderer. Composer dictation omits the
timeout and keeps its press-to-stop behavior. No cloud STT or bundled VAD model
is involved.

**Narration is what makes it bearable.** An agent turn is 5–60 seconds of tool
calls, and silence that long reads as a dropped call. Every activity chip the
harness narrates is read aloud as it happens. The phrase is computed once,
server-side, into `tool.spoken` at fold time — so the chip you see and the phrase
you hear cannot drift apart.

**Approvals are spoken.** A `request.opened` card is read out and answered with
"yes"/"no". Anything that is not clearly a decision is refused and re-asked:
consent must never be inferred from a sentence that merely contained the word
"sure". Non-permission questions are read too, and the next complete spoken
turn is returned as the answer, so an agent asking for input does not strand the
call behind an invisible card.

**Latency, honestly.** Endpointing is 300–700ms and time-to-first-byte is
~100–250ms, against an agent turn of 5–60s. The agent dominates by 50–100x, so
voice choice is a quality decision, not a latency one. The way to make a call
feel conversational is to put the bot you call on a fast model and let it
hand real work to specialists with `coordinate_bots` — no new machinery required.

## Rejected

| Option | Why not |
| --- | --- |
| OS voices (macOS/Windows) | Audibly synthetic; would cheapen the feature |
| Piper | Same complaint, one tier up |
| Kokoro-82M in the renderer | Genuinely good and free, but it is a second provider, a 2.2MB chunk, an ONNX runtime and a first-run model download. Simplicity won. |
| Cartesia | Cheaper and faster to first byte, but a second provider earns its keep only once one is not enough |
| ElevenLabs Agents | Its custom-LLM `cascade_timeout_seconds` maxes at 15s and agent turns exceed that; it also wants to own turn-taking and tool calls, which is what the harness owns |
| OpenAI Realtime / Gemini Live (speech-to-speech) | They replace the brain, and the brain being Claude Code on your own machine *is* the product. (Later: GPT-Live's *client delegation* keeps the bot as the brain, so it became the optional Live call mode — see `server/live-call.ts`.) |

## Known gaps

- **Take-turns calls listen differently off the Mac.** On macOS the dictation
  helper listens on-device. On Windows and Linux the page records the mic
  (`src/lib/fish-speech.ts`) and `POST /api/tts/transcribe` sends each turn's
  clip, silence trimmed, to Fish Audio speech-to-text with the saved Fish key:
  as Ogg Opus where the browser can encode it, otherwise as WAV.
  Without that key Take turns is off. The voice half works everywhere. Live
  calls (GPT-Live, `server/live-call.ts`) need no dictation, so they work in
  the desktop app on any computer and on the phones, with the person's own
  OpenAI key. Fish Audio has no talking model, so Live stays OpenAI or Azure. A Cloud's page, in a web browser
  or the desktop app, runs the same code, but no Live call has been made end
  to end on a real Cloud yet.
- **Rooms don't speak yet**, though per-bot voices already exist (`bot.voice`).
- **No spend meter.** ElevenLabs bills per character. Auto-speak is off by
  default partly for that reason, but the app should eventually show usage.
- **Voice barge-in only in room meetings on macOS 14 or later** — see call mode
  above. Calls with one bot, and meetings elsewhere, are half-duplex.

## Failure boundaries

- Intentional microphone stops (playback, hang-up, or replacement) do not emit
  a natural `speech:end`; otherwise the renderer could reopen capture during
  the bot's audio.
- Call phases are updated synchronously alongside React state, so a helper exit
  in the same event-loop turn as a final transcript cannot observe a stale
  `listening` phase.
- Leaving the bot view owns and ends its call. A hidden overlay cannot leave a
  microphone session or a stale `currentCall` behind.
- Synthesis requests are abortable from the renderer and individual utterances
  are capped server-side to bound accidental hosted-voice spend.
