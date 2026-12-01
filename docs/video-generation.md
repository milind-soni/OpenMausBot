# Video generation

Bots can make short video clips in a chat: ask "make a clip of…" and the bot
calls its `generate_video` tool, on any engine. Each clip is paid from your own
OpenRouter credit and takes one to several minutes.

A card appears in the reply while the clip is being made, with its length,
its shape, the time so far and the start of the prompt. When the clip is ready
the same card plays it and names the model, the size, the length and what it
cost. The clip is also saved in the bot's working folder.

With `save_as` a clip is a working file: the chat shows only a small mark for
it, so a bot can make several shots, edit them together and show only the
result with `attach_file`.

## Setup

Open **Settings → AI → Video generation** (shown in Advanced mode). Choose:

- **Provider**: OpenRouter, the only one for now.
- **Model**: the models from OpenRouter's live video catalog
  (`/api/v1/videos/models`, fetched without a key and kept for an hour), each
  with what one second costs at 720p. Models that cannot make a clip from a
  prompt, such as upscalers, are left out. The default is
  `google/gemini-omni-1.2-flash`. When the catalog cannot be loaded, the page
  says so, and no clip can be made until it loads, because its price would be
  unknown.
- **Clips per reply**: the most clips a bot may make in one turn (1–30,
  default 12). Clips still being made count, so parallel calls cannot pass it.
- **Daily spend cap**: the most dollars bots may spend on clips in one day on
  this installation (1–1000, default 20). It is kept on disk, so a restart does
  not reset it, and it starts again at local midnight.
- **Key**: the same OpenRouter key as under **API keys**.
- **Test** (once a key is saved): checks the key with OpenRouter and that the
  chosen model is in its catalog. It makes no clip.

Bots are shown `generate_video` only while a key is saved. It has no per-bot
switch: every bot on the installation can use it, within the limits below.

## What a bot can ask for

| Parameter | Meaning |
| --- | --- |
| `prompt` | What happens in the clip, 1 to 4000 characters. |
| `seconds` | Length, 1 to 30. The model's shortest supported length at or above it is used, or its longest. 5 when omitted. |
| `aspect` | `16:9` (default), `9:16` or `1:1`. A shape the model does not make is refused with the ones it does. |
| `resolution` | `480p`, `720p` (default) or `1080p`. The model's nearest size is used when it lacks the one asked. |
| `audio` | Whether the clip has sound. The model's default when omitted. |
| `first_frame`, `last_frame` | A PNG, JPEG or WebP in the working folder, up to 10 MB, that the clip starts from or ends on. |
| `references` | Up to 4 images that fix the look or a character across clips. |
| `save_as` | A new `.mp4` path in the working folder. `videos/clip-<yyyymmdd-hhmmss>.mp4` when omitted. |
| `model` | Only when the person named one. It must be in the catalog. |
| `quote` | `true` answers the price and the settings that would be used. Nothing is made, spent or counted. |

The answer names the saved path, the settings used and the cost, for example
`Saved videos/clip-20261201-193005.mp4 (5 s, 720p, 16:9, with audio), made by
google/gemini-omni-1.2-flash on OpenRouter for $0.33.`

## Price

The price is worked out from the model's `pricing_skus` before anything is
sent, and that estimate is held against the daily cap while the clip is made.
When the job finishes, OpenRouter's own `usage.cost` replaces the estimate. A
job that fails keeps its estimate counted, because OpenRouter can still charge
for one.

- Per-second prices use the SKU for the chosen size and sound, then the
  unsuffixed one. A missing without-audio SKU is priced as with audio, never as
  free.
- Token-priced models (Seedance) are estimated as
  width × height × 24 × seconds / 1024 tokens.
- Image inputs and a per-generation minimum are added where the model lists
  them. Where a model lists dearer long or reference rates without saying when
  they start (HeyGen), the dearest is assumed.
- A model whose price cannot be worked out is refused. Nothing is spent blind.

## Guardrails

- **Only for a person**: `generate_video` makes a clip only in a turn a
  person's own message started. A routine, a webhook, an outside app, a guest
  or a room goal's coordinator is refused, so nothing spends the key
  unattended.
- **Never sent twice**: OpenMausBot does not retry. A request OpenRouter turns
  down with an HTTP 4xx is not billed, and frees its place in the reply and its
  hold on the daily cap. An HTTP 5xx, no answer, a timeout after 14 minutes or
  a stopped tool call can leave a paid job running: the bot is told so, the
  estimate stays counted, and the bot is told not to make the clip again
  without asking you.
- **A stopped call stops waiting**: when the bot's tool call goes away, polling
  stops. The job may still finish and be charged at OpenRouter.
- **The key goes to OpenRouter only**: the status and download addresses in
  OpenRouter's answers are used only when they are `https` on `openrouter.ai`
  or a subdomain. Redirects are not followed with the key.
- **Saving**: a path must be inside the bot's own folders (or its Local VM's
  workspace), checked by the real path so a link cannot lead outside. Missing
  folders are made. A file that is already there is never replaced: the call is
  refused before anything is spent. The file is `.webm` when that is what came
  back. Frame and reference images are read from the same folders only.

## Limits

A clip is limited to 250 MB. OpenRouter is polled every 10 seconds for the
first minute and every 20 seconds after, waiting as long as an HTTP 429 asks.
Provider error bodies are never shown or stored: an error names the provider,
the HTTP status and the model ID, and a failed job adds its own `error` line,
cut to 300 characters.

Image inputs are sent to OpenRouter as base64 data URLs.

## Voiceover with `generate_speech`

`generate_speech` turns text into an audio file in the bot's working folder. It
speaks with the bot's own voice, or the installation's voice when the bot has
none, on the voice provider set up for voice notes. A video's voiceover is one
file per beat, so the bot can time each beat from that file's length. The file
is a working file and is never attached; the bot shows it with `attach_file`.

| Parameter | Meaning |
| --- | --- |
| `text` | The words to say, 1 to 5000 characters. |
| `save_as` | A new `.mp3` or `.wav` path in the working folder. `audio/speech-<yyyymmdd-hhmmss>.mp3` when omitted. The file keeps the audio's real type, so `audio/b1.mp3` is saved as `audio/b1.wav` when the voice returns WAV. |

The answer names the saved path and its length, for example
`Saved audio/b1.mp3 (2.84 s), spoken with your ElevenLabs voice.`

ElevenLabs, Fish Audio, Cartesia and Grok voices return MP3. The built-in Mac
voices, OpenAI, Gemini, DeepSeek and Chatterbox return WAV. A voice that
answers with any other type is refused, and nothing is saved.

The length is read from the saved audio, never worked out from the text.
OpenMausBot runs `ffprobe` when it is on `PATH`, with the demuxer named (`mp3`
or `wav`), so ffprobe never picks a reader from the file's contents. Without
ffprobe, OpenMausBot reads a WAV's `fmt` and `data` chunks, or counts an MP3's
frames one by one. Frame counting keeps the encoder's start delay and end
padding, which ffprobe trims, so it can read up to about 0.1 s longer. When
neither way can read a length, the file is deleted and the call is refused.

- **Shown with voice notes**: bots are shown `generate_speech` only when they
  are shown `send_voice_note`, that is, when the bot has a ready voice and its
  **Voice notes** switch is on. The server checks the same again on each call.
- **Only for a person**: like images and clips, speech is made only in a turn
  a person's own message started.
- **20 files per turn**: files still being spoken count, so parallel calls
  cannot pass it. A call the voice refused frees its place. It is not a
  setting.
- **Saving**: the same rules as clips. A path outside the bot's folders, or one
  that is already there, is refused before anything is spoken.
- **Cost**: the voice provider bills its own usage, such as ElevenLabs
  characters. OpenMausBot keeps no daily cap for speech.
