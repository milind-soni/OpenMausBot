# Video generation

Bots can make short video clips in a chat: ask "make a clip of…" and the bot
calls its `generate_video` tool, on any engine. Each clip is paid from your own
account with the provider that makes it (OpenRouter, Gemini, xAI or ModelGo) and takes
one to several minutes.

A card appears in the reply while the clip is being made, with its length,
its shape, the time so far and the start of the prompt. When the clip is ready
the same card plays it and names the model, the size, the length and what it
cost. The clip is also saved in the bot's working folder.

With `save_as` a clip is a working file: the chat shows only a small mark for
it, so a bot can make several shots, edit them together and show only the
result with `attach_file`.

## Setup

Open **Settings → AI → Video generation** (listed in Advanced mode only;
Simple mode uses the defaults, and a bot's link opens just this section).
Choose:

- **Provider**: OpenRouter, Gemini, Grok (xAI) or ModelGo. Until you choose
  one, it is the first you have connected, in that order. Your own choice
  always wins: a model the bot's call names is used only while Settings are
  on Automatic, since a call cannot show whether you named it.
- **Model**: the provider's video models, each with what one second costs at
  720p. The default is the provider's first model in the table below.
  - OpenRouter: its live video catalog (`/api/v1/videos/models`, fetched
    without a key and kept for an hour). Models that cannot make a clip from a
    prompt, such as upscalers, are left out. When the catalog cannot be
    loaded, the page says so, and no clip can be made until it loads, because
    its price would be unknown.
  - Gemini and xAI have no catalog to fetch, so their models, lengths, shapes
    and prices are a fixed list taken from their documentation (see
    [Gemini and xAI](#gemini-and-xai)).
  - ModelGo: the video models your ModelGo key may call that ModelGo's public
    catalog offers on an API clips are made with here, priced from that
    catalog (see [ModelGo](#modelgo)). A model the catalog does not price by
    the second is left out.
- **Clips per reply**: the most clips a bot may make in one turn (1–30,
  default 12). Clips still being made count, so parallel calls cannot pass it.
- **Daily spend cap**: the most dollars bots may spend on clips in one day on
  this installation (1–1000, default 20). It is kept on disk, so a restart does
  not reset it, and it starts again at local midnight.
- **Connection**: the provider's card says which connection makes the clips,
  such as "Uses your OpenRouter connection". The provider is connected once,
  with an API key under **API keys**; there is no key field here. A provider
  with no connection shows a **Connect** button that opens its row there.
- **Test** (once the provider is connected): checks the key with the provider
  and that the chosen model is in its list, and for ModelGo that the model is
  offered on its task or unified video API. It makes no clip.

Bots are shown `generate_video` only while the provider has a key: with none
chosen, as soon as OpenRouter, Gemini, xAI or ModelGo is connected. It has no per-bot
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
| `model` | Only when the person named one. It must be in the catalog. Used only while Settings are on Automatic. |
| `quote` | `true` answers the price and the settings that would be used. Nothing is made, spent or counted. |

The answer names the saved path, the settings used and the cost, for example
`Saved videos/clip-20261201-193005.mp4 (5 s, 720p, 16:9, with audio), made by
google/gemini-omni-1.2-flash on OpenRouter for $0.33.`

## Price

The price is worked out from the model's `pricing_skus` before anything is
sent, and that estimate is held against the daily cap while the clip is made.
When the job finishes, OpenRouter's own `usage.cost`, or a ModelGo task's
settled `billing.amount` in USD, replaces the estimate. Gemini and xAI do not
report a clip's cost, so their clips stay counted at the estimate and the
answer says "about". A job that fails keeps its estimate counted, because the
provider can still charge for one, unless ModelGo says it was `not_charged`.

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

- **Told once**: before a bot's first paid clip on a provider's key, the chat
  shows one line saying clips cost money on that key and the day's cap. It is
  shown once per person and provider, and remembered across restarts. Images
  and voiceovers get no such line.
- **Only for a person**: `generate_video` makes a clip only in a turn a
  person's own message started. A routine, a webhook, an outside app, a guest
  or a room goal's coordinator is refused, so nothing spends the key
  unattended.
- **Never sent twice**: OpenMausBot does not retry. A request the provider turns
  down with an HTTP 4xx (other than 408 or 409) is not billed, and frees its
  place in the reply and its hold on the daily cap. An HTTP 5xx, 408 or 409, no
  answer, a timeout after 14 minutes or
  a stopped tool call can leave a paid job running: the bot is told so, the
  estimate stays counted, and the bot is told not to make the clip again
  without asking you.
- **A stopped call stops waiting**: when the bot's tool call goes away, polling
  stops. The job may still finish and be charged at the provider.
- **Each key goes to its own provider only**, over `https`, and a redirect is
  never followed with the key:
  - OpenRouter: the status and download addresses in its answers are used
    only when they are on `openrouter.ai` or a subdomain.
  - Gemini: the key goes to `generativelanguage.googleapis.com` only. When the
    download is handed on to another address, that one hop is followed
    without the key, and only to `googleapis.com` or `googleusercontent.com`.
  - xAI: the key goes to `api.x.ai` only. The finished clip's address is
    fetched without the key, and only when it is on `x.ai` or a subdomain.
  - ModelGo: the key goes to `api.modelgo.ai` only; its public catalog is
    read without it. The finished clip's link needs no key and is itself the
    credential, so it is fetched without the key, only over https on
    `api.modelgo.ai`, never across a redirect, and never shown in an answer, a
    card or a log.
- **Saving**: a path must be inside the bot's own folders (or its Local VM's
  workspace), checked by the real path so a link cannot lead outside. Missing
  folders are made. A file that is already there is never replaced: the call is
  refused before anything is spent. The file is `.webm` when that is what came
  back. Frame and reference images are read from the same folders only.

## Limits

A clip is limited to 250 MB. The provider is polled every 10 seconds for the
first minute and every 20 seconds after, waiting as long as an HTTP 429 asks.
Provider error bodies are never shown or stored: an error names the provider,
the HTTP status and the model ID, and a failed job adds its own `error` line,
cut to 300 characters. ModelGo's documented refusals are read field by field
instead (see [ModelGo](#modelgo)).

Image inputs are sent to OpenRouter, xAI and ModelGo as base64 data URLs, and
to Gemini as inline base64 parts.

## Gemini and xAI

A Gemini key (Google AI Studio) or an xAI key makes clips directly, with no
OpenRouter account. Their models and prices are a fixed list, read from the
providers' documentation on 2026-12-01. A model that is not in the list is
refused before anything is sent.

| Provider | Model | Length | Sizes | Shapes | Frames | A second costs |
| --- | --- | --- | --- | --- | --- | --- |
| Gemini | `gemini-omni-1.2-flash` | 3–15 s | 360p, 720p, 1080p, 4k | 16:9, 9:16 | first | $0.023, $0.07, $0.104, $0.209 by size |
| xAI | `grok-imagine-video-1.5` | 1–15 s | 480p, 720p, 1080p | nine, 16:9 by default | first, last | $0.08 |
| xAI | `grok-imagine-video-1.5-lite` | 1–15 s | 480p, 720p, 1080p | nine | first | $0.02 |
| xAI | `grok-imagine-video` | 1–15 s | 480p, 720p | nine | first | $0.05 |

Sources: [Gemini Omni](https://aistudio.google.com/docs/omni),
[Gemini pricing](https://aistudio.google.com/docs/pricing),
[xAI video generation](https://docs.grok.com/developers/model-capabilities/video/generation)
and each model's page under
[xAI models](https://docs.grok.com/developers/models/grok-imagine-video-1.5).

- **Gemini** makes the clip in one request to
  `generativelanguage.googleapis.com/v1beta/interactions`, which answers when
  the clip is ready, then OpenMausBot waits for the clip's file and downloads
  it. Clips always have sound, so `audio: false` is refused. A clip takes a
  first frame or reference images, not both. The Gemini key is the one saved
  for voices, else the one saved for images. OpenMausBot waits up to 14
  minutes for that answer, as it does for any provider's job.
- **xAI** starts a job at `api.x.ai/v1/videos/generations` and is polled at
  `api.x.ai/v1/videos/<id>`. With reference images or a last frame, a clip is
  at most 720p, so a larger one is refused before it is sent.

## ModelGo

A ModelGo API key, saved under **API keys** for ModelGo's chat models, also
makes clips. Which API a clip is ordered on depends on the model: ModelGo's
public catalog lists the protocols each model is offered on (see
[ModelGo prices](#modelgo-prices) for that catalog).

- **Models**: the key's `GET https://api.modelgo.ai/v1/models` rows whose
  `output_modalities` include `video`, kept an hour, less the ones the catalog
  offers on neither API below (`wan3.0-video` and `wan3.0-video-prime` are on
  DashScope's own API only). The default is `veo-3.1-lite` when the key lists
  it, else the first priced model.
- **Content generation task API** (`content_generation`, every video model the
  catalog listed on 2026-12-02;
  [docs](https://modelgo.ai/docs/models/video/ark)):
  `POST /v1/content_generation/tasks` with `model`, a `content` array (the
  prompt as text, each image as an `image_url` data URI with the role
  `first_frame`, `last_frame` or `reference_image`), `resolution`, `ratio`,
  `duration`, and `generate_audio` only when the bot asked. The task id is
  read from `id`, else `task_id`.
  - ModelGo checks only the request's structure here, not each field against
    the model: a field the model does not take may be ignored while the task
    still starts, and a value out of range is refused by the model's vendor.
    A clip can come back another length than asked; the answer then says the
    length it has.
  - This API documents no `Idempotency-Key`, so a create that times out or
    answers 5xx is reported as a job that may have started, its estimate
    stays counted, and it is never sent again.
- **Unified video API** (`modelgo_videos`, which fronts the task API;
  [docs](https://modelgo.ai/docs/models/video/unified)): used for a model the
  catalog lists on it, which no model was on 2026-12-02.
  `POST /v1/modelgo/videos` with `model`, `prompt`, `duration`, `resolution`,
  `aspect_ratio`, `generate_audio` (only when asked), `frame_images` and
  `input_references`, and a fresh `Idempotency-Key`. ModelGo checks every
  field against the model before anything is held. When the create times
  out or answers 5xx, it is never sent again: one
  `GET /v1/modelgo/videos?idempotency_key=<key>` follows the task it made, so
  it is charged once; any other answer, `task_not_found` included (a slow
  create can still make the task), is reported as a job that may have
  started, stays counted, and is never tried on another model.
- **Following the task**: either task is polled at `GET /v1/videos/<id>`
  until it is `completed` or `failed`, and the clip is downloaded from
  `outputs[0].url`, else `metadata.url`. A settled task's `billing.amount` in
  USD replaces the estimate.
- **Refusals**: OpenMausBot turns the refusals ModelGo documents into a
  sentence: a model not offered on the API asked, each refused field with the
  values it takes, and an empty balance or a missing first top-up. Nothing is
  charged for any of them.
- **Lengths, shapes and frames**: ModelGo's API lists none of them. Only
  `veo-3.1-lite`'s lengths (4, 6 or 8 s) are known, from its catalog
  description; for other models the asked length is sent as is.

### ModelGo prices

ModelGo's API lists no price. The page
[modelgo.ai/models](https://modelgo.ai/models) reads one, with each model's
protocols, from `https://modelgo-web-api.modelgo.ai/api/v1/catalog/models`,
which OpenMausBot fetches page by page without the key and keeps for an hour.
It is not part of ModelGo's documented API, so it can change without notice;
every field is checked, and a model it does not price is not used.

Each model lists `price_tiers` such as `720P · With audio` at $0.0508 a
second. A clip is priced from the tiers that fit its size, its sound (either,
when the model chooses), and whether a frame image is sent (`Image to video`)
or not (`Text to video`); when several fit, the dearest is used. A charge per
input image is not added. A tier priced per million tokens (Seedance) or one
whose label is not understood prices nothing, so that model is refused.

| Model | A second at 720p (or nearest) |
| --- | --- |
| `veo-3.1-lite` | $0.0508 with audio, $0.0305 without |
| `minimax-h3` | $0.0758 at 768p |
| `wan2.7-t2v`, `wan2.7-i2v` | $0.0909 |
| `heygen-video-1` | $0.0365 at 768p |
| `doubao-seedance-*` | per token: refused |
| `wan3.0-video` | not on an API clips are made with here: left out |

### Not verified without a live key

- **Test** asks `GET /v1/models/<model>/endpoints` (or
  `/v1/models/endpoints?model=` for an ID with a slash), whose answer is not
  documented, and looks for `content_generation` or `modelgo_videos` in it.
- That the ids in `GET /v1/models` match the catalog's `model_id`, that the
  catalog's prices are what ModelGo bills, which fields each model takes on
  the task API, and the sizes ModelGo takes for `2K` tiers.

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

ElevenLabs, Fish Audio, Cartesia, Murf AI and Grok voices return MP3. The built-in Mac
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
