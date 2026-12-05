# Image generation

Bots can create images in a chat: ask "make an image of…" and the bot calls
its `generate_image` tool, on any engine. Bot avatars use the same providers.
A card appears in the reply the moment the bot starts: it says what is being
made and shows the start of the prompt. When the image is ready the same card
shows it, with the model, the size and a Download button; a click opens it in
the viewer. If the provider fails or refuses, the card says why in a line.
Some engines can also make images with a tool of their own under the person's
sign-in; see [Engines with their own image tool](#engines-with-their-own-image-tool).

## Setup

Open **Settings → Image generation** (an AI page shown in Advanced mode; a
link from the avatar editor opens it in Simple mode too). Choose:

- **Base provider**: used first for every image. Until you choose one, it is
  the first provider you have connected, in this order: OpenAI, Gemini,
  OpenRouter, Grok (xAI), ModelGo. With none of those connected, no backup
  saved, no Custom endpoint or key, and Codex signed in with ChatGPT, it is the
  [ChatGPT sign-in](#chatgpt-sign-in).
  Your own choice always wins.
- **Backup provider** (optional): used only when the base could not start.
- **Model** for each: a list with the recommended models first. For
  OpenRouter, the rest of the list is its live image catalog
  (`/api/v1/models?output_modalities=image`, fetched without a key and kept
  for an hour). When the catalog cannot be loaded, the page says so and shows
  only the recommended ones. For ModelGo, the list is the image models your
  ModelGo key may call (`GET /v1/models`). **Other** opens a field to type any
  model ID.
  Custom has no list, so its model is always typed.
- **Images per reply**: the most images a bot may create in one turn (1–10,
  default 4). Images still being made count, so parallel calls cannot pass it.
  Images an engine makes with its own tool count toward the same limit.
- **A day's images**: bots make at most 50 images a day on one installation,
  counted on disk so a restart does not reset it, starting again at local
  midnight. There is no setting for it. Avatars made in Settings are not
  counted; images an engine makes with its own tool are.
- **Only for a person**: `generate_image` makes an image only in a turn a
  person's own message started (or work handed on from one). A routine, a
  webhook, an outside app or a guest's turn is refused with a line the bot
  can pass on, so nothing spends the image key unattended.
- **Connections**: each chosen provider's card says which connection it uses,
  such as "Uses your OpenAI connection". A provider is connected once, with an
  API key under **API keys**, and images use that key. A provider with no
  connection shows a **Connect** button that opens its row there. Only Custom
  has key and address fields on this page. A key pasted into a model field is
  refused.
- **Test** (once the provider is connected): checks the key with the provider and makes
  no image. For OpenRouter it also checks that the chosen model exists, and
  says when the account has no credit, since image models are paid. For
  ModelGo it checks that the key lists the chosen model and that ModelGo
  offers it on its OpenAI Images, Gemini or unified image API. For the other providers the model is
  only checked when the first image is made.

Bots are shown `generate_image` only while the base or the backup has what it
needs, so a bot never spends a turn finding out it cannot make images. With no
base chosen, that is as soon as OpenAI, Gemini, OpenRouter, Grok (xAI) or
ModelGo is connected, or Codex is signed in with ChatGPT.

`edit_image` changes an image the bot already has, from a prompt. It takes two
paths: the image (PNG, JPEG or WebP, up to 10 MB) and, optionally, a markup: a
transparent PNG of the same size with marks drawn over the image (circles,
arrows, scribbles) that point at where to change. Each path is in the bot's
working folder or is an image attached in the same conversation. It
calls `/v1/images/edits` and needs a GPT-Image-2.6 model (Sunburst or Flare) on
OpenAI as the base or the backup, or the [ChatGPT sign-in](#chatgpt-sign-in),
which edits from the prompt alone and refuses a markup. A markup that is not a transparent PNG, or not
the image's size, is refused before any request. It counts toward the images per
reply and the daily cap like `generate_image`.

With `save_as`, `generate_image` and `edit_image` save the image at that path
in the bot's working folder and answer with the saved path. The chat shows a
saved image as a small picture, in one row with the others of its run, instead
of a full card. The file keeps the image's real type, so `owl.jpg` becomes `owl.png` when
a PNG came back. A path outside the bot's folders, or one that is already there, is
refused before any request. A saved image counts toward the daily cap, not
toward **Images per reply**: it is a working file, such as a storyboard still
for [video generation](video-generation.md), that the bot shows at full size
with `attach_file` only when it is the result you asked for.

## Reference images

"Use this orb to make an image of orb gladiators in the colosseum" works when
you attach the orb: `generate_image` takes `references`, one to four image paths
that the new image is made from, such as a logo, a product shot or a character.
Each path is in the bot's working folder or is an image attached in the same
conversation, by you or by a bot, such as an image the bot made earlier.
Attachments are read only, and a bot cannot read an attachment from another
conversation. Each reference is a PNG, JPEG or WebP of up to 10 MB. A missing
path, any other file type, or a fifth reference is refused before any request,
and nothing counts toward the daily cap.

Each provider gets the references in its own request shape:

| Provider | Request with references |
| --- | --- |
| OpenAI | `api.openai.com/v1/images/edits`, each reference as an `image[]` part |
| Grok (xAI) | `api.x.ai/v1/images/edits`, the references as `images` data URLs |
| Gemini | `generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`, each reference as an `inlineData` part, because Google's OpenAI-compatible route takes no input images |
| OpenRouter | `openrouter.ai/api/v1/images`, the references as `input_references` data URLs |
| ChatGPT sign-in | `chatgpt.com/backend-api/codex/images/edits`, the references as `images` data URLs |
| ModelGo | on its OpenAI Images API, `api.modelgo.ai/v1/images/edits`, each reference as an `image[]` part; on its Gemini API, `api.modelgo.ai/v1beta/models/<model>:generateContent`, each reference as an `inlineData` part; on its unified image API, `api.modelgo.ai/v1/modelgo/images`, the references as `input_references` data URIs. ModelGo takes a request of up to 10 MiB, references included, so larger references are refused before anything is sent |

Higgsfield and Custom cannot take references. When the base is one of them,
the backup makes the image if it can, and the bot is told why the base was
skipped. When neither can, the bot is told which providers can. References are
never dropped silently.

## Providers

| Provider | Key | Default model | Endpoint |
| --- | --- | --- | --- |
| OpenAI | your OpenAI connection (`openai.key`) | `gpt-image-2` | `api.openai.com/v1/images/generations` |
| Grok (xAI) | your Grok (xAI) connection (`xai.key`) | `grok-imagine-image-2.0` | `api.x.ai/v1/images/generations` |
| Gemini | your Gemini key (Google AI Studio): the one saved for voices (`tts.geminiKey`), else the one saved for images | `gemini-2.5-flash-image` | `generativelanguage.googleapis.com/v1beta/openai/images/generations` |
| OpenRouter | your OpenRouter connection (`openrouter.key`) | `google/gemini-2.5-flash-image` | `openrouter.ai/api/v1/images` |
| ModelGo | your ModelGo connection (`modelgo.key`, `OMB_MODELGO_API_KEY`) | `gpt-image-2` | `api.modelgo.ai/v1/images/generations`, `/v1beta/models/<model>:generateContent` or `/v1/modelgo/images` (see [ModelGo](#modelgo)) |
| ChatGPT sign-in | none: Codex's own ChatGPT login | `gpt-image-2` | `chatgpt.com/backend-api/codex/images/generations` |
| Custom | optional, in this section | none: enter one | `<base URL>/images/generations` |

A key saved for images alone still wins: an OpenAI image key
(`imageGen.key`, `OMB_OPENAI_IMAGE_KEY`) is used before the OpenAI connection,
and a Gemini image key (`imageGen.geminiKey`, `OMB_GEMINI_IMAGE_KEY`) before
the Gemini voice key. The provider's card says so and offers to remove it.
Nothing is moved or deleted when you update.

Each key goes only to its own provider; a missing key is never borrowed from
another one. Signing in to a ChatGPT, Claude, Gemini, Grok Build or Copilot
subscription does not give API access, so it does not configure any of these.
The one exception is the ChatGPT sign-in below.

## ChatGPT sign-in

**ChatGPT sign-in** makes and edits images with the ChatGPT account Codex is
signed in to, with no API key, on the endpoint Codex's own image tool uses
(`chatgpt.com/backend-api/codex/images/generations` and `/edits`). Each image
counts against that ChatGPT plan; ChatGPT Free may not include it.

- **Which login**: the first Codex account whose login is on disk, in its
  `auth.json`: Codex's own (`codex login`, `~/.codex` or `CODEX_HOME`), or an
  added ChatGPT account that signs in with a code. A ChatGPT plan signed in
  with **Continue with ChatGPT** is never used: OpenAI's terms for that sign-in
  leave image generation out. The file is used only when Codex keeps its
  login in it (`cli_auth_credentials_store` unset or `"file"` in that Codex
  home's `config.toml`; `"keyring"` or `"auto"` can leave an older login in
  the file), its `auth_mode` is ChatGPT, and, before each image, Codex itself
  (`codex app-server`, `account/read`) names the same account as the file's
  ID token. Otherwise nothing is sent. A hosted workspace or Team Cloud never
  uses the host's login.
- **The token** is read from that file for each request, sent only to
  `chatgpt.com` with the account and residency headers Codex sends, and never
  logged, shown or written anywhere.
- **On HTTP 401** OpenMausBot asks Codex to renew its own login
  (`codex app-server`, `account/read` with `refreshToken`) and sends the request
  once more with the new token, only under the same Codex home and account:
  when the renewed login is another account, nothing is sent again. Cancel and
  the image timeout stop the renewal. OpenMausBot never spends the refresh
  token itself, so it cannot sign Codex out by racing it. When the token does
  not change, the bot is told to sign in to Codex with ChatGPT again.
- **HTTP 429** reads as the plan's image limit; **HTTP 403** as a plan that may
  not include images. Both come before any work, so the backup is tried. Any
  other failure names the status and the backend's request id, never its body.
- **Edits** take the image and any references as data URLs; a markup is
  refused. Animated GIFs need GPT-Image-2.6 on OpenAI. A bot can name it
  (`provider: "chatgpt"`) when the person asks for it.
- Settings' card for it says whether Codex is signed in with ChatGPT on this
  computer.
- **Going back a version**: `config.json` keeps the choice as
  `imageGen.chatgpt` (`{"slot": "primary" | "fallback"}`), never as a slot's
  provider. The release before this one ignores that key and shows Automatic;
  the rest of the file loads as it was.

## Engines with their own image tool

Codex can make images under the person's own sign-in, with no provider set
up here. Settings → AI → Images says which signed-in AIs can, one line
each, and which need a provider here.

| Sign-in | Own image tool | Plan |
| --- | --- | --- |
| Codex signed in with ChatGPT (`codex login`, or an added ChatGPT account that signs in with a code) | `image_gen.imagegen` | the ChatGPT plan; not on Free |
| Grok Build | none used yet: OpenMausBot does not attach images Grok Build's SDK makes | |
| ChatGPT plan ("Continue with ChatGPT" in Settings) | none | |
| Claude, Gemini, Antigravity | none | |
| Codex with an API key, a custom endpoint or company billing | none | |

Codex offers `image_gen.imagegen` (read in codex-cli 0.146.0 and 0.167.0) only on its `openai`
provider with its own ChatGPT login. The ChatGPT plan sign-in runs Codex on a
custom provider, which Codex refuses the tool, and OpenAI's terms for that
sign-in leave image generation out; OpenMausBot turns the feature off there
too. Apart from the [ChatGPT sign-in](#chatgpt-sign-in) provider, which uses
Codex's own login only when the person chose it or has no image key,
OpenMausBot never calls an image endpoint with a subscription's token.

When no picture provider or key is set up here but the bot's engine has its
own tool, the bot is told to use that tool, that it is counted against the
plan, and never to ask for an image key. `generate_image` is still offered;
called with no key, it tells the bot to use its own image tool when it has
one, and only otherwise to ask for a key on the secure card. When it has both, it uses
`generate_image`, the person's explicit choice, and the engine's tool only when
the person asks for it.

The same limits hold:

- **Only for a person**: a turn no person's message started (a routine, a
  check-back, a webhook, an app, a guest, a room goal's coordinator) starts
  the engine with its image tool off (`features.image_generation=false` for
  Codex). Titles, suggested replies and other background calls run with it
  off too.
- **A day's images**: once today's 50 are made, turns start with the tool off.
- **Images per reply**: the engine's tool cannot be stopped mid-turn, so an
  image past the limit is already made; it is not attached, and the chat
  shows a line saying why. The same holds for an image from a turn no person
  started, and for one made after the day's cap was reached during the turn.
- A bot whose person turned off **Images** in its tools gets neither tool.

## When the backup is used

The backup is tried only when the base confirmed that nothing started, the
same rule the text backups follow:

- the base has no key (or no URL and model, for Custom);
- the connection was refused or the host was not found;
- the base answered HTTP 401, 402, 403 or 429;
- ModelGo refused the request with a refusal it documents as coming before
  any work: a model not offered on the API asked, or a field the model does
  not take.

A timeout or an HTTP 5xx stays on the base, because the image may already have
been made and billed. A refused request (HTTP 400, including a moderation
block) also stays on the base: OpenMausBot does not retry a refused prompt
with another provider.

When the backup makes the image, the bot is told why the base did not, such as
`OpenAI image generation failed (HTTP 401, model gpt-image-2)`. When both fail,
the error names both reasons.

A provider chosen in Settings makes every image, whatever provider the bot's
call names: a call cannot show whether the person or the bot named it. With
Settings on Automatic, a provider the call names ("make it with Grok") steers
the choice to that provider's models.

A generation stops when the bot's tool call goes away (the turn is stopped or
the engine gives up on the call), and nothing is attached.

## Custom gateway compatibility

For a local gateway such as OmniRoute, a base URL might be
`http://127.0.0.1:20128/v1`. OpenMausBot appends `/images/generations`; pasting
that complete endpoint is also accepted. `localhost` and `127.0.0.1` refer to
the machine running the OpenMausBot server, including when you open the app
remotely. Public endpoints require HTTPS. HTTP is supported for local/private
endpoints. URLs must not contain embedded credentials, query parameters, or
fragments.

The gateway must accept a synchronous OpenAI-style Images API request with
`model`, `prompt`, `size`, `n: 1`, and `response_format: "b64_json"`. Its JSON
response must contain `data[0].b64_json` with raw base64-encoded PNG, JPEG, or
WebP bytes. Chat API compatibility alone is insufficient; URL-only responses,
redirects, and asynchronous job responses are not supported.

## Limits

Each decoded image is limited to 10 MiB, the response to 15 MiB, and
generation to two minutes. Provider error bodies are never shown or stored:
an error names only the provider, the HTTP status and the model ID. ModelGo's
documented refusals are the exception, read field by field: see
[ModelGo](#modelgo).

## ModelGo

A ModelGo API key, saved under **API keys** for ModelGo's chat models, also
makes images. The API an image is made on depends on the model: ModelGo's
public catalog (`modelgo-web-api.modelgo.ai/api/v1/catalog/models`, read
without the key and kept an hour; see
[video generation](video-generation.md#modelgo-prices)) lists the protocols each
model is offered on. The key goes to `api.modelgo.ai` only, never across a
redirect.

- **OpenAI Images API** (`openai_images`: the GPT image, MiniMax and Seedream
  models on 2026-12-02;
  [docs](https://modelgo.ai/docs/models/images/generations)): OpenAI's own
  request, `POST https://api.modelgo.ai/v1/images/generations` with `model`,
  `prompt`, `size`, `quality`, `n: 1` and `response_format: "b64_json"`,
  without WebP, which ModelGo refuses, and without `input_fidelity`. Reference
  images go to `/v1/images/edits` as multipart `image[]` parts when the
  catalog lists `openai_images_edits` for the model; the Seedream models have
  no edits, so references are refused for them with a sentence.
- **Unified image API** (`modelgo_images`;
  [docs](https://modelgo.ai/docs/models/images/unified)): used for a model the
  catalog lists on it, which no model was on 2026-12-02.
  `POST /v1/modelgo/images` with `model`, `prompt`, `size`, `n: 1`,
  `response_format: "b64_json"` and the references as `input_references`
  data URIs. ModelGo checks every field against the model before anything is
  reserved.
- **Gemini API** (`gemini_generate_content_managed`: `gemini-3.1-flash-image`
  (Nano Banana 2), `gemini-3-pro-image` and `gemini-3.1-flash-lite-image`;
  [docs](https://modelgo.ai/docs/models/images/gemini-image)): Gemini's own
  `generateContent`, the request OpenMausBot sends Google for Gemini images
  with references, on `POST https://api.modelgo.ai/v1beta/models/<model>:generateContent`
  with the key as a bearer token: the prompt and each reference as an
  `inlineData` part, the aspect ratio, and no `imageSize` (each model takes
  other sizes; 1K is the default) or `candidateCount` (one image a request).
  The image comes back inline in `candidates[].content.parts[].inlineData`.
- A model on none of these APIs is left out of the list and refused. While the catalog cannot be read, the
  OpenAI Images API is tried, which refuses a model it does not take before
  charging.

The answer carries the image inline, so no download link is ever handled.
OpenMausBot turns ModelGo's documented refusals into a sentence: a model not
offered on the API asked (`model_protocol_not_offered`), each refused field
with the values it takes, and an empty balance or a missing first top-up.
Images have no dollar cap, as for the other providers; ModelGo bills the
model's own image price.

Not verified without a live key: **Test** asks
`GET /v1/models/<model>/endpoints`, whose answer is not documented, and looks
for `openai_images`, `gemini_generate_content_managed` or `modelgo_images` in
it; and which fields each model
takes on the OpenAI Images API, where ModelGo may ignore one it does not.
