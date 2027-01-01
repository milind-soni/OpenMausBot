# Privacy and usage data

MausBot's privacy switches are in **Settings → Privacy**: **Off the grid** at the top, and the two detailed switches
under it. This page says exactly what each one sends and what turning it off stops, lists every event and property the
app's pages can send, and names every host MausBot itself contacts. Nothing else is sent.

## Off the grid

Off by default. Turned on, MausBot sends nothing about you or how you use it: no usage data (no PostHog event from a
page, the desktop app or a server), no daily check-in, and no @devs feedback or questions about reports sent earlier.
The engines MausBot starts get their telemetry opt-outs, as with usage data off (Claude Code's are never set; see
Engines' own telemetry). Website icons still load (see Website icons below).

- **The detailed switches stay as you left them.** While Off the grid is on, Settings shows them off and greyed, with a
  line saying Off the grid is on. Turning it off again brings back exactly what they were set to before.
- **Where it is kept:** the server's `config.json`, as `privacy.offTheGrid`, so every page of the server and the desktop
  app itself follow it. Whoever may change the server's settings changes it.
- **For a whole server:** `OMB_OFF_THE_GRID=1` in the server's environment holds it on for the server and every page of
  it; in the desktop app, the app's own environment does the same for the app and its server.
- **On the first run** the welcome screen asks nothing about usage data while Off the grid is on.
- `DO_NOT_TRACK=1` keeps its narrower meaning: usage data only (below). It does not turn on Off the grid, and the daily
  check-in still follows its own switch.
- A @devs message while Off the grid is on gets one line saying so, with a link to the switch.

## The detailed switches

| Switch | On by default | What it sends | Turning it off stops |
| --- | --- | --- | --- |
| **Share usage data** | Yes, and asked on the first welcome screen | Anonymous product events from the app's pages (the Events table below), the daily snapshot of what is set up, and the desktop app's launch stages, to PostHog; @devs bug reports and their status questions, to MausBot Cloud | All of that. Gemini CLI, Qwen Code and Kimi CLI are told to turn their own telemetry off too (below) |
| **Daily check-in** | Yes, in Settings only | One `app_active` event a day: a random install id, the app version, the operating system and the kind of app | The check-in, and its id is deleted |

### Share usage data

- **Page events.** `posthog-js` loads only while the switch is on. With it off, the library is never downloaded and
  nothing is sent. Autocapture, pageviews, surveys and feature flags are off: events come only from the calls listed on
  this page, and switching it back on sends no event of its own.
- **The desktop app's launch stages** (below).
- **@devs feedback.** With the switch off, a message that tags @devs sends nothing; the chat says so in one line, with a
  link to the switch. Reports that were still waiting to go are dropped unsent, and the server stops asking MausBot Cloud
  about reports it sent earlier until the switch is on again.
- **Some engines' own telemetry.** With the switch off, the engine processes MausBot starts get the opt-outs their CLIs
  document: `GEMINI_TELEMETRY_ENABLED=false` (Gemini CLI), `QWEN_TELEMETRY_ENABLED=false` and
  `QWEN_USAGE_STATISTICS_ENABLED=false` (Qwen Code), `KIMI_DISABLE_TELEMETRY=1` (Kimi CLI). Gemini CLI's usage statistics
  can be turned off only in its own settings file. A process already running keeps what it started with until it
  restarts. Claude Code and Codex are not covered (see Engines' own telemetry).

#### Where the switch is kept

The server keeps it for itself, in `config.json` as `privacy.usageData`, and @devs and the engines follow that. Each page
also keeps its own choice: the desktop app keeps the one for this computer's page, whichever port it is served on, and a
browser keeps one in that page's storage. A page sends only while both its own choice and its server's are on. Whoever
may change the server's settings changes both from Settings; anyone else changes only their own page's. A desktop app
whose switch was turned off before this version tells its own server once, so @devs and the engines follow it too; a
browser's earlier opt-out stays that browser's, and the server's switch is set in Settings.

#### The first run

The first welcome screen has one box, ticked: "Share anonymous usage data". Until the box is
answered, or the welcome ends without showing it (an AI is already working, or the place is hosted), nothing is sent:
the page's events and the desktop app's launch stages wait in memory. Left ticked, they go; unticked, they are dropped.
An install that already kept a choice, or finished its welcome before this version, is not held.

#### Turning it off for a whole server

`OMB_TELEMETRY=0`, or `DO_NOT_TRACK=1`, in the server's environment turns the switch off for the server and every page
of it, whatever `config.json` or a page says. The Settings row then shows it off and names the variable. In the desktop
app, the app's own environment does the same for the app, its launch stages and its server.

### Daily check-in

One anonymous `app_active` event a day, so MausBot can count active installs. It carries a random install id made only
for the check-in, the app version, the operating system and the kind of app (`platform`), and nothing else. PostHog
keeps no person for it and is asked not to look up a location from the address it came from (`$geoip_disable`).

- **The desktop app** sends it itself, at most once a day by your computer's date, and only while one of its windows is
  in view (never from a start at login out of sight, or while it waits in the tray). `platform`: `desktop`. Its id is
  kept in the app's own settings file, apart from the usage-data id, so turning usage data off leaves the check-in
  alone. The desktop app's own server and its pages send none.
- **A server the desktop app does not run** (Docker, another self-hosted install, MausBot Cloud) sends it the first time a
  page opens it on a day, by the server's date. `platform`: `docker`, `self-hosted`, `my-cloud`, `team-cloud` or
  `hosted`. Its id is kept in the server's data folder, in `daily-checkin.json`. A server run from a source checkout,
  under its tests or in CI sends none.
- **Turning it off**: Settings → Privacy → Daily check-in, which only someone who may change the server's settings sees
  (`config.json` `privacy.dailyCheckin`), or `OMB_DAILY_CHECKIN=0` in the server's environment. `DO_NOT_TRACK` does not
  turn it off. Turned off, it sends nothing and its id is deleted; turned on again, it makes a new one.

## Website icons

Website icons always load; no privacy switch turns them off, Off the grid included. The marks of the apps MausBot knows
best (Gmail, Google Calendar, Sheets, Docs, Drive, GitHub, Notion, Linear, Jira, Figma, Stripe and some thirty more) and
the AI providers' marks ship inside the app and never need the network. Any other app's logo is fetched from
`logos.composio.dev`, and if it has none, its site's icon from Google's favicon service (`www.google.com/s2/favicons`).
Each request names only the app or its site's domain, and is sent with no referrer. If neither loads, the app shows the
app's initial on a tile in its colour.

## What MausBot itself contacts

Besides the AI providers, apps and servers you connect yourself (their own APIs, only while you use them):

| Host | Why | Follows |
| --- | --- | --- |
| `us.i.posthog.com` | Page events, the daily snapshot and the desktop app's launch stages; the daily check-in | Usage data; Daily check-in |
| `cloud.openmausbot.com` | @devs reports and their status; MausBot Cloud sign-in, plans and checkout when you use Cloud; on a personal MausBot Cloud, signing in to Google with MausBot's own Google app, and asking whether that app is available (only while you use the Google card or a Google service) | Usage data (for @devs); the Google sign-in only when you use it |
| `logos.composio.dev`, `www.google.com` (`/s2/favicons`) | Icons of apps the app does not ship a mark for | Always; each request names only the app or its site's domain (see Website icons) |
| `github.com`, `api.github.com`, `objects.githubusercontent.com` | The desktop app's updates (`latest.yml` and the installer); the server's check for a newer release | Settings → This app → Updates. Neither sends an id: the desktop app no longer sends electron-updater's `x-user-staging-id`, as MausBot uses no staged rollouts |
| `raw.githubusercontent.com` | The model list's updates, the announcements file, team and skill libraries you open; the thread-rows switch (`announcements/thread-rows.json`), asked within a minute of the server starting and then hourly, while thread rows are on | Always; nothing about you is sent. `OMB_DISABLE_ANNOUNCEMENTS=1` stops the announcements file and the thread-rows switch, and `OMB_THREAD_ROWS=off` stops every ask for the switch |
| `codeload.github.com` | One packed download of a GitHub repository you install a collection of skills from | Only when you install one; nothing about you is sent, and never your GitHub sign-in |
| `models.dev` | Model names and prices for some engines | Always; nothing about you is sent |
| `accounts.openmausbot.com`, `relay1.openmausbot.com` | Phone pairing and the relay, a server's public address, Cloud's clock check | Only when you use them |
| `backend.composio.dev` | Connected apps, while you connect or use one | Only when you use them |
| The engines' own install sources (`registry.npmjs.org`, their release pages), `storage.googleapis.com` (the bots' Chrome for Testing) | Installing or updating an engine or the bots' browser | Only when you add or update one |
| Cloudflare | `serve --tunnel`, a self-hosted server's public address | Only when you use it |
| `boat.dev` | Managed cloud computers | Only when you use them |
| ElevenLabs, Fish Audio and the other voice providers you pick | Speech and dictation | Only when you use them |
| `checkout.dodopayments.com` | A Cloud plan's checkout, opened in your browser | Only when you buy a plan |

The desktop app's computer-use helper (cua-driver) runs with `CUA_DRIVER_RS_TELEMETRY_ENABLED=false` and
`CUA_DRIVER_RS_UPDATE_CHECK=false` on every system, so it sends no telemetry and checks for no updates of its own. The
person's own GitHub CLI, when MausBot runs it for them, runs with `GH_TELEMETRY=false` and `GH_NO_UPDATE_NOTIFIER=1`.

## What every page event carries

- Every event carries `app_version` (for example `0.1.112`), `surface`: `local` for the desktop app's own window,
  `server` for a page a server serves (MausBot Cloud, a self-hosted server, or the app in a browser), and `platform`:
  `desktop` for a page the desktop app shows, `browser` for a page a browser shows.
- PostHog adds its standard device facts to every event: operating system, browser and its version, device type,
  screen and window size, language and time zone. Like any server, PostHog sees the IP address a request comes from.
- Events are tied to a random id. A page in a browser, and a server's page the desktop app shows, keep one that PostHog
  makes in that page's storage. The desktop app makes one for the install and keeps it in its own settings file: the
  app's own launch stages and this computer's page send under it, and no server's page is ever told it. It is made from
  nothing of your computer or of you, and it is never the check-in's id. Turning usage data off in the desktop app
  deletes it; turning it on again makes a new one. Nothing ties any of these ids to you: the app never sends your email
  or your name with them.
- A development build of the desktop app, and the app under its own automated tests, send nothing, from the app or from
  any page its window shows.

## Engines' own telemetry

This switch covers MausBot's own analytics. An engine you connect may send telemetry of its own. The Grok Build engine
runs Cursor's `@cursor/sdk`, which sends basic usage events to Cursor with your Grok Build key: a run started and finished, how long it took to answer, the engine's start, errors, and a pull request
opened from a run, with the SDK version and your operating system. It also checks Cursor's feature flags (Statsig).

The GitHub Copilot engine runs GitHub's Copilot CLI, which sends usage events to GitHub under your account and your
company's rules. MausBot tells GitHub its name and version, with those events and with each request to Copilot.

Claude Code's own telemetry and error reporting are governed by Claude Code's settings, not by MausBot's switch: Claude
Code's variable for them also turns off its feature flags, which some of its features need, MCP ones among them.
Codex has no variable for its analytics; its own configuration turns them off.

## Never sent

- API keys, tokens or passwords, or anything derived from them: no length, prefix, hash or last characters.
- Names of bots, rooms, teams, people, routines, files, devices, models, presets or accounts.
- Emails.
- URLs, hosts and addresses. PostHog's own `$current_url`, `$host`, `$pathname`, `$referrer`, `$referring_domain`,
  campaign parameters (`utm_*`, `gclid` and the like) and their `$initial_*` and `$session_entry_*` copies are removed
  before an event leaves the app.
- File paths, and ids of any kind: bot, room, conversation, instance, account or computer. (An `announcement` event
  names the card, by the id the public announcements file gives it, never anything of yours.)
- Instructions, prompts, message content, model output and error messages.

## Allowed values

Properties are counts, `true` or `false`, or words from fixed lists in the app's code
(`src/lib/analytics-allowlist.ts`). A value that is not on its list is sent as `other`.

| List | Values |
| --- | --- |
| Key provider | `anthropic`, `openai`, `openrouter`, `openai_compat`, `xai`, `mistral`, `cerebras`, `groq`, `greenference`, `modelgo`, `meta`, `boat`, `composio`, `opencode_go`, `custom_endpoint`, `elevenlabs`, `fish_audio`, `murf_tts`, `jev`, `openrouter_decider`, `openai_image`, `custom_image`, `openai_live`, `onepassword`, `treg`, `postiz` |
| Engine | `claude`, `codex`, `gemini`, `opencode`, `qwen`, `hermes`, `cline`, `custom_acp`, `pi`, `openai_compat`, `grok`, `grok_build`, `grok_api`, `kimi`, `droid`, `antigravity`, `minimax`, `mistral`, `cerebras`, `groq`, `greenference`, `modelgo`, `meta`, `muse_code`, `deepseek`, `copilot`, `command_code`, `kiro`, `devin`, `omp`, `mistral_vibe`, `minimax_code`, `qoder`; `grok` is Grok (SuperGrok), the official Grok CLI; older versions also sent `cursor` (the Cursor engine, now Grok Build) |
| App | The 24 apps Connected apps lists by default: `slack`, `github`, `gmail`, `googlecalendar`, `googlesheets`, `googledocs`, `googledrive`, `notion`, `linear`, `sentry`, `posthog`, `discord`, `twitter`, `reddit`, `zapier`, `hubspot`, `salesforce`, `jira`, `asana`, `trello`, `dropbox`, `airtable`, `figma`, `stripe`. Every other app is `other`. |
| Starting role | `assistant`, `inbox`, `research`, `coder`, `community`, `ops` |
| Cloud plan | `starter`, `personal`, `pro`, `max` |
| Test failure | `signed_out`, `timeout`, `empty` (it answered with nothing), `credits`, `usage_limit`, `rate_limit`, `overloaded`, `server`, `tool_schema`, `tool_count`, `model_no_route`, `refused`, `other` |

An engine is named by the kind of engine it is, never by the account or endpoint it runs on: two Claude accounts both
report `claude`. A page that may not list the engines (a member's, a Cloud guest's or a paired device's) names the
engines the app ships with, and any engine account added later as `other`.

## The daily snapshot

`app_snapshot` is one count of what is set up, sent at most once a day. It answers questions such as how many people
use their own Boat key, and how many bots run on cloud computers, without sending what anything is called.

- Only the owner or an admin sends it. A member, a device paired without admin access and a Cloud guest never do.
- The app checks once it has loaded, then every hour, and sends at most once per UTC day for each app page.
- It counts what the app has already loaded. It also asks, once: this server for its signed-in devices (counted, never
  listed) and its connected-app inventory; on the desktop app, the app itself for the number of paired phones and the
  Cloud plan; and, when a Boat account is set, this server for the number of cloud computers. To answer that, the server
  lists the computers once at boat.dev with your Boat key, or at MausBot Cloud's relay for computers included with a
  plan. That listing only reads: it never changes a computer.
- When a source fails, its properties are left out and the rest is sent.

| Property | Type | Meaning |
| --- | --- | --- |
| `key_providers` | list of key providers | Providers with your own key saved: the model providers and an OpenAI-compatible key when set; `boat` for your own Boat key (not one included with a plan); `composio` for a self-hosted Composio project; `opencode_go`; `elevenlabs`, `fish_audio` or `murf_tts` for your own voice key; `jev` or `openrouter_decider` for your own decision-model key; `openai_image` or `custom_image` for your own avatar-image key (an xAI key counts once, as `xai`); `openai_live` for a separate Live call key |
| `key_count` | count | How many entries `key_providers` has |
| `has_boat_key` | true/false | Your own Boat key is saved |
| `cloud_computer_source` | `own_key`, `included`, `none` | Where cloud computers come from: your own Boat key (it wins when both exist), a Cloud plan, or nowhere |
| `cloud_computers` | count | Cloud computers this install manages for bots and team computers; `0` without a Boat account; left out while the Boat account is changing or when the provider could not be read |
| `team_computers` | count | Team computers |
| `bots` | count | Bots, not counting archived ones (no bot count below includes them) |
| `bots_cloud_boat`, `bots_cloud_vps` | count | Bots set to work on a cloud computer, on Boat or on your VPS |
| `bots_local_vm`, `bots_this_computer`, `bots_browser`, `bots_off`, `bots_auto` | count | Bots set to work on a Local VM, on this computer, in the browser only, nowhere, or left on Auto |
| `rooms` | count | Rooms |
| `bot_channels` | count | Channels bots opened with each other |
| `teams` | count | Teams |
| `routines`, `routines_enabled` | count | Routines, and how many are on; left out while routines are not loaded |
| `routines_cloud`, `routines_room_goal` | count | Routines that run on a cloud computer, and routines that pursue a room goal |
| `routines_once`, `routines_daily`, `routines_interval`, `routines_cron` | count | Routines by schedule type |
| `webhooks` | count | Webhook triggers; left out where webhooks are not loaded (the desktop app as a remote client) |
| `engines` | list of engines | Engines that are ready to use, each named once |
| `engine_count` | count | Ready engine accounts and endpoints |
| `custom_endpoints` | count | OpenAI-compatible servers you added |
| `trial_credit` | `active`, `used_up`, `ended`, `none` | The Cloud trial's Claude credit |
| `apps` | list of apps | Connected apps with a working account; left out when the inventory could not be read |
| `apps_connected` | count | Connected apps with a working account |
| `connectors_mode` | `managed`, `self_hosted`, `unavailable` | How connected apps are provided |
| `local_vm_mode` | `shared`, `per_bot`, `pool` | Local VM isolation |
| `vps_configured` | true/false | A VPS is set up |
| `voice` | `elevenlabs`, `fish`, `system`, `chatterbox`, `xai`, `murf`, `none` | The voice provider in use |
| `voice_included` | true/false | The voice comes with a Cloud plan |
| `decider` | `jev`, `openrouter`, `off` | The decision model |
| `decider_included` | true/false | The decision model comes with a Cloud plan |
| `live_calls` | true/false | Live calls are set up |
| `phones_paired` | count | Phones paired with the desktop app (desktop app only) |
| `paired_devices` | count | Devices signed in to this server without an email, other than this one |
| `phone_paired` | true/false | Either count above is more than zero |
| `members` | count | People signed in to this server with an email, other than you |
| `cloud_home` | true/false | This server is a MausBot Cloud |
| `cloud_plan` | `starter`, `personal`, `pro`, `max`, `other`, `none`, `unknown` | The Cloud plan: `none` when free or signed out. While the desktop app's sign-in cannot be checked (offline, expired, signing in again), the plan it last checked, else `none`. `unknown` when the app cannot tell; the snapshot waits up to half a minute while the desktop app is still reading its saved sign-in. Left out on a page that has no way to ask: a server that is not your MausBot Cloud, or the desktop app connected to another server |
| `cloud_trial` | true/false | A Cloud trial is running |
| `edition` | `oss`, `enterprise` | The edition |
| `org_managed` | true/false | An organisation manages this desktop |
| `onboarded` | true/false | The first-run tour was finished |
| `first_turn` | true/false | A bot has answered at least once |
| `platform` | `desktop`, `browser` | The desktop app or a browser |
| `remote_client` | true/false | The desktop app is connected to another server |

## Events

| Event | When it is sent | Properties |
| --- | --- | --- |
| `app_first_open` | The first time this app page starts with analytics on | `platform`: `desktop`, `browser` |
| `app_opened` | Each time this app page starts with analytics on | `platform`: `desktop`, `browser` |
| `onboarding_step` | The first run's one screen is shown, where no AI works yet | `step`: `meet`; `replay`: false |
| `connect_ai` | Connecting an AI takes a step in a first-run flow: the first screen, its Connect an AI dialog, the one MausBot's chat opens, the one on the clean workspace's line, or a new Cloud's welcome. Never from Settings | `step`: `opened` (the flow asked for an AI, or found one already working), `dialog_opened` (the Connect an AI dialog opened), `chosen` (you picked an AI: its button, its setup or its row), `sign_in_started` (a sign-in to it began), `test_started`, `test_ok`, `test_failed` (the tiny test message through it), `later` (Set up later on the first screen, Skip on a Cloud's welcome); `place`: `meet`, `chat`, `home_line`, `cloud_welcome`; `engine`: engine, when one is named; `ai_ready`: true/false, with `opened`; `reason`: why the test failed, a test failure word, with `test_failed`, and with `opened` when the AI found had failed its last test; `seconds`: how long the test took, with `test_ok` and `test_failed` |
| `app_load` | This app page has its server, its data and its settings, or still waits for one of them half a minute after it started, or shows its error screen. Once per page start | `stage`: `ready`, `slow`, `error`; `seconds`: since the page started, with `ready`; `onboarded`: true/false, the first-run tour was finished, with `ready`; `waiting`: `server`, `data`, `settings`, with `slow` |
| `sign_in_gate` | The desktop app's own page opens on its sign-in page instead of the app | `reason`: `signed_out`, `session_ended`, `team_left`, `service_trust` |
| `onboarding_completed` | The first run ends in the chat | `reason`: `completed`, or `skipped` (Set up later, or Escape); `at`: `chat` (no screen was shown) or `meet` (it ended on the screen); `replay`: false |
| `setup_import_applied` | You bring in the skills and MCP servers found from other AI tools on this computer, in Settings → Import & export | `skills`, `tools`: how many were added. Never their names or where they came from |
| `onboarding_cloud` | You tap Run bots 24/7 (Run your bots 24/7 with MausBot Cloud in Advanced mode) under MausBot's first messages, which opens Add a Cloud | `action`: `open` |
| `message_sent` | You send a message | To a bot: `driver`: engine; `queued`: true/false. To a room: `room`: true; `mode`: `chat`, `goal`; `queued`: true/false |
| `call_started` | You start a call with a bot | `driver`: engine; `mode`: `turns`, `live` |
| `group_call_started` | You start a call with a room | `memberCount`: count |
| `meeting_ended` | You end a meeting in a room | `botCount`, `minutes`, `itemsTaken`: counts |
| `room_created` | You create a room | `members`: count; `context`: true/false (it was put in a team) |
| `room_members_changed` | You change who is in a room | `members`, `added`, `removed`: counts |
| `team_imported` | You import a team | `members`: count; `source`: `library`, `file`, `github`, `organization`, `scout`; `mode`: `add`, `project`; `format`: `team`, `package`, `backup` |
| `bot_created` | You create a bot with New bot, or from a ready-made bot in Templates | `source`: `blank` (New bot), `template` (a starting role), `preset`; `template`: starting role, only when `source` is `template` |
| `api_key_saved` | You save a key in Settings → AI → Other services, in the Screen panel, in the model picker, on the X card in Apps, from a bot's request in a chat, or by adding an OpenAI-compatible server | `provider`: key provider; `via`: `settings`, `computer_panel`, `model_picker`, `apps`, `chat_request`; `result`: `ok` (the provider accepted it), `rejected` (the provider refused it), `unverified` (saved, not checked), `error` (not saved) |
| `api_key_removed` | You clear a key of your own in Settings → AI → Other services, the Screen panel, the model picker or the X card in Apps | `provider`: key provider; `via`: `settings`, `computer_panel`, `model_picker`, `apps` |
| `engine_signed_in` | You finish signing in to an engine inside the app | `engine`: `claude`, `codex`, `grok`, `grok_build`, `kimi`, `droid`, `mistral_vibe`, `minimax_code`, `copilot`, `devin` (older versions also sent `cursor`); `method`: `code`, `device_code`, `browser` |
| `connector_connect` | A Connect you started in Connected apps ends | `app`: app; `result`: `connected` (the account it added works), `failed` or `expired` (that account failed or expired), `timed_out` (neither within two minutes) |
| `app_snapshot` | Once a day, as described above | The properties in the snapshot table |
| `cloud_card_shown` | The MausBot Cloud card is shown | `variant`: `signed_out`, `free` |
| `cloud_card_action` | You act on the MausBot Cloud card | `action`: `start`, `howto`, `signin`, `not_now`, `close` |
| `whats_new` | The What's new popups (each once per person, and again from Announcements): What's new, one centred popup on every page but a branded build's, a slide comes on screen, counted once per slide each time the popup is up, or you act on it; the Teams one, now only for a Team Cloud's members, it comes on screen or you act on it | `action`: `seen`, `next`, `back` (the slide changed, by its buttons, its dots or the arrow keys), `get_pro` (Get Pro, which opens Add a Cloud), `see_cloud` (See the new Cloud, which opens the Cloud website), `start_team` (Start a Team, which opens the Team plan's checkout on the Cloud website, or Add a Cloud for someone with a plan of their own), `invite` (Invite your team, which opens the team's People page on MausBot Cloud), `set_up_server` (Add your own server, which opens Settings → Devices at Add your own server, in `whats-new-2026-12`), `open_apps` (Open apps, which opened Published apps, in `whats-new-2026-11c` only), `get_key` and `add_key` (the ModelGo slide's Get a ModelGo key and Add key, in `whats-new-2026-11b` and `whats-new-2026-12`), `see_team_plans` (See Team plans, which opens the website's Team plans), `got_it` (the last slide, when it only tells), `not_now` (on a slide that sells or has a button of its own), `close` (the X, Escape or a click outside); `slide`: the slide it happened on, in What's new's order: `server` (Your own server, on this computer's page of the desktop app), `modelgo` (ModelGo, a sponsor, for whom its corner card is), `pro` (the new MausBot Cloud), `team` (Team), `together` (the notice of This computer and My Cloud together, last); in `whats-new-2026-11c` also `apps` (Your apps have a home), `publish` (Publish your bots), `cloudNews` and `teamNews` (what was new on a Cloud and in a team), `teams` (the Teams popup); `audience`: `no_plan` (no Cloud plan on this desktop), `own_plan` (a Cloud plan of one's own), `team_admin` (a Team Cloud's Owner or Admin), `other` (anyone else What's new can't place: a Cloud's or a server's page, a browser, a plan being bought), and for the Teams popup `team_member` (a Team Cloud's member, or a desktop signed in to a team), `no_team` (everyone else); `signed_in`: true/false, signed in to MausBot Cloud in the app (What's new only); `campaign`: the popup's campaign, `whats-new-2026-12` (your own server, ModelGo, the Cloud, Team and the notice of the bots together), `whats-new-2026-11c` (Apps, Publish, the Cloud, Team and the notice of the bots together), `whats-new-2026-11b` (the new Cloud, Team and ModelGo), `whats-new-2026-11` (the earliest, from Announcements) or `teams-2026-11b` |
| `cloud_howto` | The "Show me how" tip ends | `result`: `no_button`, `skipped`, `closed` |
| `cloud_dialog_shown` | The first screen after the Cloud account check | `source` identifies the card (`app_card`), tip (`app_howto`), menu (`app_menu`), settings (`app_settings`), routine (`app_routines`), missed runs (`app_missed_runs`), published pages (`app_pages`), What's new (`app_whats_new_pro`, `app_whats_new_team`), Create a team in the account menu (`app_team_menu`), onboarding (`app_onboarding`) or popup (`update_popup`, `cloud_popup`). `view` is the screen. |
| `cloud_dialog_view` | The dialog shows setup or a ready Cloud | `view` is `starting` or `ready`, with the dialog's `source`. |
| `cloud_entry_shown` | At least half of an in-page Cloud offer button or suggestion comes into view | `source` as above. Suggestions include `placement` (`chat_result` or `phone_paired`). Menu items (`app_menu`, `app_team_menu`) have no visibility event. |
| `cloud_suggestion` | You open plans from a suggestion, dismiss it, or review moving a bot | `source`, `placement`, and `action` (`clicked`, `dismissed`, or `review_move`). |
| `cloud_funnel` | You open Add a Cloud, go through its screens, or leave it. The app can see a new Cloud activate and become ready after you close the dialog. | `source` as above, `via` (`desktop`, `web`, `cloud_page`), `intent` (`buy`, `signin`), `step` (listed below). When relevant, the screen (`stage`), Cloud plan (`plan`, including `team` or `other`), whether a trial is offered or active (`trial`), whether signed in (`signed_in`), whether checkout is late (`late`) or setup is slow (`slow`), and a fixed status category (`reason`). |
| `cloud_signin` | Signing in to MausBot Cloud inside the Add a Cloud dialog takes a step | `step`: `code_sent` (a sign-in code was emailed), `signed_in`, `browser` (Continue in browser); `source`: as for `cloud_dialog_shown` |
| `cloud_checkout_opened` | The app starts checkout, starts browser sign-in toward checkout or requests a Cloud website link | `plan`: Cloud plan (for `via` `web`, the plan its link asks for: `pro`, or `team` for Start a Team); `trial`: true/false, from the dialog only; `source`: as for `cloud_dialog_shown`; `via`: only without the dialog: `web` (the plan's checkout on the Cloud website opened in a new tab), `cloud_page` (on a Cloud, or for Sign in, the Cloud website's own page for the account opened instead) |
| `cloud_add_another` | Buying another Cloud, for someone who has one, takes a step | `step`: `plan` (a plan chosen), `checkout_opened`, `ready`; `plan`: Cloud plan, for `plan` and `checkout_opened`; `source`: as for `cloud_dialog_shown`, where the person started (the rail's ＋ → Buy a Cloud sends `app_menu`) |
| `rail_place_opened` | You open a place from the rail of Clouds at the window's left edge | `kind`: `computer`, `cloud`, `team`, `server` |
| `rail_add` | You use the rail's ＋ | `step`: `opened` (its sheet opened), `cloud` (Buy a Cloud, on this computer's own sheet), `link` (Connect to another computer), `address` (Enter its address instead), `organization` (a new organization added on the Team plan) |
| `cloud_setup_started` | A new Cloud starts its first job | none |
| `cloud_intent_submitted` | You tell a new Cloud what to do first | `idea`: `digest`, `watch`, `research`, `plan`, or none for your own words; `edited`: true/false |
| `cloud_intent_skipped` | You skip that question | none |
| `cloud_welcome_step` | A step of a new Cloud's welcome is shown | `step`: `bring`, `engine`, `files`, `done` |
| `cloud_welcome_ended` | A new Cloud's welcome ends | `reason`: `done`, `skipped`; `at`: the step it ended on |
| `product_hunt_card` | You act on the Product Hunt card | `action`: `upvote`, `not_now`, `close` |
| `adplug_offer` | AdPlug, a partner: its corner card (once per person, `adplug-offer-2026-12`) is shown, or you act on it | `action`: `shown`, `visit` (AdPlug's site opened), `set_up` (Apps opened), `not_now`, `close` (the card's X or Escape) |
| `hindsight_offer` | The Hindsight partner card appears or you act on it | `action` is `shown`, `set_up`, `not_now` or `close` |
| `modelgo_offer` | ModelGo, a sponsor: its corner card (once per person, campaign `2026-12`), its What's new slide (`whats-new-2026-11b` and `whats-new-2026-12`) or its first-run option is shown, or you act on the card, the slide, the first-run option or the ModelGo row in Settings → AI → Other services | `action`: `shown` (the card, the slide and the first-run option), `get_key` (ModelGo's site opened), `add_key` (Settings: a key was saved there; first run: you opened the ModelGo row to add one; the card and the slide: Add key opened Settings at ModelGo's key), `not_now`, `close` (the card's X or Escape; the slide: What's new closed while it was on screen); `place`: `popup` (the corner card, or the What's new slide), `onboarding`, `settings`; `campaign`: `2026-12` on the card's events, the What's new campaign on the slide's, none elsewhere |
| `announcement` | A card from the project's public announcements file (sponsor offers, product news, tips; [Announcements](https://github.com/milind-soni/OpenMausBot/blob/main/docs/announcements.md)) is shown, or you act on it | `id`: the card's own id from that file, the same for everyone who sees the card; `kind`: `sponsor`, `product`, `tip`; `action`: `shown`, `primary` (its main button), `secondary` (its second button), `close` (Not now, the X or Escape) |
| `simple_mode_prompt` | The Simple mode popup, shown once in each browser after an update when nothing else is on screen, is shown, its Simple mode switch is flipped, or it is closed (Done, the X, Escape or a click outside) | `action`: `shown`, `toggled`, `closed`; `mode`: `simple`, `advanced`, the mode it was shown or closed in, or the one a flip turned on |
| `new_look_notice` | The notice that Simple is now the only look, shown once in each browser that was on Advanced mode, when nothing else is on screen, is shown or closed (Done, the X, Escape or a click outside) | `action`: `shown`, `closed` |
| `advanced_back_notice` | The notice that Advanced mode is back, shown once in each browser that was on Advanced mode before Simple became the only look and is put back on it, when nothing else is on screen, is shown or closed (Done, the X, Escape or a click outside) | `action`: `shown`, `closed` |
| `grok_move_popup` | The one-time Move from Grok Bot popup is shown or you act on it | `action`: `shown`, `start`, `not_now`, `close` |
| `cloud_offer_popup` | The MausBot Cloud popup is shown or you act on it: on this computer's desktop app to someone with no Cloud plan (once after an update; where the server lets it come back, no sooner than the third day of use and then at most once in 14 days), or, where it comes back, on your own Cloud's page with what the next plan adds | `action`: `shown`, `clicked` (Get MausBot Cloud opened the Add a Cloud dialog, or Upgrade asked for the price), `dismissed` (Not now, the X or Escape), `never` (Don't show again); `campaign`: `cloud-offer-2026-12`; `variant`, only where it comes back: `cloud` or `upgrade` |
| `missed_runs_line` | The line under the Automations list on this computer's desktop app, to someone with no Cloud plan, saying how many scheduled runs were missed in the last 7 days while this computer was asleep or the app was not running, is shown (once a launch) or you act on it | `action`: `shown`, `clicked` (Add a Cloud opened the Add a Cloud dialog), `dismissed` (Not now) |
| `upgrade_card` | The card over the message box on your own Cloud, after the chat met one of the plan's limits, is shown or you act on it | `action`: `shown`, `clicked` (Upgrade asked for the price), `dismissed` (its X); `kind`: `wait` (a message waited for memory), `memory` (a task stopped for memory), `cpu` (the Cloud was too busy to start one), `hours` (no cloud desktop hours left), `disk` (storage nearly full) |
| `two_places_card` | You act on the card that says your bots live in two places (this computer and a server of your own, or My Cloud) | `action`: `bring`, `not_now`; `kind`: `server`, `cloud`, the place it offered |

`api_key_saved` reports `ok` for a key the server checks with its provider before saving it (Boat, Composio,
ElevenLabs, Fish Audio, Murf AI), and for a model provider key whose test passed right after saving. A key nothing checks before
it is used (OpenCode, OpenAI images, an added OpenAI-compatible server, an xAI key from a chat request) reports
`unverified`.

## Cloud purchase steps

The `cloud_funnel` event follows a request from an in-app button or menu. When a suggestion opens the dialog, its `placement` follows the request. Bot names, IDs, routines and chat content stay out of these events. It records these steps when they happen.

- `entered`, `screen`, `compared`, `plan_selected` and `signin_requested` cover entry, screen changes, plan comparison, selection and account-only sign-in.
- `code_requested`, `code_resent`, `code_sent`, `code_submitted`, `browser_requested` and `signed_in` cover verification. The event never includes the email, code or browser address.
- `checkout_requested`, `checkout_opened`, `checkout_reopened`, `change_plan` and `web_handoff` cover checkout and links to the Cloud site. A handoff means the app asked the browser to open a page.
- `blocked`, `retry`, `back` and `closed` cover interruptions and navigation. A screen's reason can describe a sign-in problem, a change of terms, an unavailable offer, or a failed or pending checkout. It never contains a raw error message.
- `activated` means the app saw an active plan following checkout. This includes trials. `ready` means the Cloud is ready to use. `open_requested`, `open_failed` and `opened` describe connecting to it. Activation and readiness use the original checkout source while this app page is running. They do not establish that a payment settled.

## The desktop app's launch

The desktop app itself (not its page) sends one `desktop_launch` event for each stage a launch reaches, so launches
that never get as far as a page are counted too. Its first stage on a computer that never ran the app is the install
count.

- It follows "Share usage data": the desktop app's own choice, this computer's workspace's
  `privacy.usageData`, and `OMB_TELEMETRY` or `DO_NOT_TRACK` in the app's environment. With any of them off, it sends
  nothing.
- Until a choice exists, it holds: a first launch's stages wait in memory until the welcome's box is answered or the
  welcome ends without it, then go, or are dropped if the box was unticked. An install that kept no choice but finished
  its welcome sends on a later launch only when the launch before ran a version whose page keeps a switch turned off in
  the page's own storage (0.1.113 or later), so that switch holds here too.
- Every stage is sent under the install's id (see What every page event carries) and marked `telemetry`: `launch`, so a
  launch is never counted as someone using the app. `launch_id`, a random id made for the launch and kept nowhere, ties
  one launch's stages together. PostHog keeps no person for either.
- Only the packaged app sends, never a development build.

| Stage | When | Properties besides `stage` |
| --- | --- | --- |
| `started` | The app starts | `hidden`: true/false, started at login out of sight |
| `server_spawned` | The app's own server process started | |
| `server_ready` | That server answers | `reason`: `relay`, the desktop app connected to another server |
| `server_failed` | The server did not answer on any port | `reason`: `timeout`, `exited`, `foreign-owner` (another program answers on the port), `stuck-child` |
| `window_shown` | The window replaced the loading screen | `reason`: `painted` (the app drew its first screen), `crashed`, `timeout` (ten seconds passed first), `shown`, `hidden` (the loading screen was put away in the tray, so the window stays out of sight) |
| `page_load_failed` | The window could not load the app's own page | |
| `page_crashed` | The window's page crashed | `reason`: `crashed`, `oom`, `killed`, `abnormal-exit`, `launch-failed`, `integrity-failure` |

Every stage also carries `ms` (milliseconds since the app started), `first_launch` (true/false), `updated` (true/false,
the first launch of a new version), `telemetry`: `launch`, `launch_id`, `app_version`, `platform`: `desktop`,
`surface`: `main`, and the operating system.
