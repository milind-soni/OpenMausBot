# OMB Cloud: the home machine

OMB Cloud (the Starter, Pro and Max plans) gives one person an always-on
OpenMausBot server of their own (a plan may instead sleep when idle: see
[Sleeping homes](#sleeping-homes-the-power-read-and-the-sleep-handshake)). The plans differ in machine size, disk and
included allowances; everything on this page applies to all of them. Each
customer gets one Fly app with one `home` machine that is always on, a volume
at `/data`, and TLS at `https://<app>.fly.dev`. The desktop app, the phone and
the web are windows onto it. Local use of the app is unchanged and free.
Customers read its name as **MausBot Cloud** wherever they meet it (the
app, the Admin's pages, emails); "OMB Cloud" is this page's shorthand, and
the app itself is still OpenMausBot.

OMB Cloud includes no AI usage. The person signs in on their machine with their
own Claude or ChatGPT subscription, or an API key, through the same sign-in
flows as any OpenMausBot server. Nothing on a Cloud home is routed to a
platform model gateway. The one exception is a free trial's Claude credit, a
small one-time amount the Admin meters on its own relay, used only until the
person connects their own AI ([Trial Claude credit](#trial-claude-credit)).

This page is the OpenMausBot half of a contract with three parties:

- **the home machine**: this repository's `cloud-home` image (`Dockerfile`, `deploy/fly/`);
- **the Admin** (openmaus-cloud, `docs/consumer-cloud.md` there): provisions
  the app, holds the machine's signing secret, and answers the desktop's Cloud
  session;
- **the desktop app**: signs in to Cloud, lists the machine under Servers,
  and offers **Open My Cloud**.

Contract version: `1` (`cloudContractVersion` on the wire).

## What the person sees

1. They subscribe on the Cloud site. The Admin creates the Fly app and machine.
2. They open the desktop app, go to **Settings → Your account** and sign in (the
   existing device sign-in). A **Your Cloud** card says **Setting up** until
   the machine is up.
3. When it is ready, the machine appears under **Servers** as **My Cloud**, and
   the card offers **Open My Cloud**. One click opens the machine in the
   app window, signed in. There is no second confirmation.
4. The first thing the Cloud shows is its welcome
   (`src/components/cloud-welcome/`, `src/lib/cloud-welcome.ts`): **Welcome to
   {name}** (the name this app keeps for the server, **My Cloud** where it has
   none), three steps on the left and the step on the right. It is only for the
   owner's own session on a Cloud home, and never for a Cloud set up before it
   (one that answered the first-job question, or where a bot has finished a
   turn, before the welcome ever showed there). The first time it shows, it
   says so in the Cloud's record (`cloud-welcome-shown`), so a chat that
   finishes before its first step (from a phone, say) does not end it.
   1. **Bring your stuff** comes first, before anything starts a chat. In the
      desktop app, this computer's things come over by themselves with the
      one-time move: while they come, the step says so in one line and the
      welcome moves on to the AI, ticking the step once they arrived. Otherwise
      it offers **Start fresh** (the team library in Advanced mode, the
      assistant in Simple mode); **Skip for now** is kept
      (`cloud-setup-move-skipped`). An older desktop app that still copies by
      hand is told to update, so it brings the bots by itself. In a browser, on
      a phone, or in a desktop app that is another server's client, it offers
      Start fresh and says that the desktop app brings bots from a computer. On
      a Cloud that already has bots or chats of its own (a chat from a phone,
      say), it says **Your bots are already here**, and **Continue** moves on.
      A backup file is imported from Settings → Import & export, as on any server.
   2. **Connect your AI**: the engine sign-in's own tiles and sign-in panel
      (below), with **Connected** on one that can run. While the trial's Claude
      credit lasts and nothing of the person's own can run, a line says so
      (with the amount where the desktop app knows it), and **Use my credit for
      now** moves on.
   3. **Files and apps**, optional: **Share folders** opens Settings → MausBot
      Cloud in this computer's window, one click from Files (a browser is told
      to use the desktop app), and **Connect apps** opens Connected apps on the
      Cloud.
   4. **{name} is ready**: **Say hi to your Chief of Staff** (or to the first
      bot) opens its chat, and **Give it a job** asks the first-job question.

   Each finished step is kept in the Cloud's onboarding record
   (`cloud-welcome-bring`, `cloud-welcome-engine`, `cloud-welcome-files`),
   which never travels with a copy, so the welcome opens where it was left on
   any device; the steps can be visited in any order from the left. It ends for
   good at its last step or with **Skip setup** (`cloud-welcome-done`), and
   with Hide setup. A save the Cloud refuses (a 409 while provider settings
   are being changed, say) is tried once more; an end that still cannot be
   saved is kept on this device (`omb.cloudWelcome.done`), so the welcome does
   not come back on the next launch, and a small keeper beside the setup card
   (`WelcomeKeeper.tsx`) sends it again when the Cloud answers.
   The main pane and the setup card read the record the same way, with the
   hints written here and not saved yet. Picking another bot or room in the
   sidebar steps it aside for the session; **Continue setup** on the setup card
   brings it back.
5. The first-job question, **What should your Cloud do while you're away?**
   (`src/components/CloudIntent.tsx`, `src/lib/cloud-intent.ts`), is asked
   only when asked for: from the welcome's last step, or the setup card's
   **Give it a job** on a Cloud set up before the welcome. It is a box drawn
   like the composer, with `/setup` fixed in front of the text, four
   ideas that fill it in (a news digest, watching a page, a research roundup,
   a daily plan); hovering one previews its full text in the box. It is never a
   gate: **Skip for now** sits in plain view under the ideas, Escape skips while
   the box is empty, and picking another bot in the sidebar goes to that bot.
   The answer is sent as `/setup <job>`
   (server/setup-mode.ts), so the bot asks at most four questions and sets
   itself up for the job in the chat. With an engine already able to run, it
   is sent at once; the box becomes the composer on the way (a named View
   Transition) and the request is the chat's first message. Otherwise the job
   waits on this device (`omb.cloudIntent.pending` in browser storage) and
   the engine sign-in shows it at the top, with **Edit**. The Cloud keeps
   that the question was answered (`cloud-intent-asked`) and that a job was
   given (`cloud-intent-given`) in its onboarding record.
6. With no engine signed in, the engine sign-in
   (`src/components/CloudEngineSignIn.tsx`; the welcome's second step shows the
   same tiles and panel while it is open): provider tiles side by side (Claude, ChatGPT and
   Grok Build), where the picked one opens
   its sign-in in a panel underneath, and an API key below them:
   - **Claude**: the existing paste-code flow (open Anthropic's
     page, paste the code back);
   - **ChatGPT**: the existing Codex device-code flow;
   - **Grok Build**: a sign-in link, with no code: the person opens it in
     any browser, on any device, and the Cloud finishes the sign-in by
     itself. The key it creates stays in the Cloud's data folder;
   - **Use an API key**: the existing model-provider keys in **Settings →
     API keys** (Anthropic, xAI, or an OpenAI-compatible key such as
     OpenRouter).

   It says plainly that the person's AI plan limits apply to bots that work
   around the clock, and that Anthropic's Claude Max plan or an API key works
   best for heavy use.
   When a waiting job's engine can run, the screen says **Connected. Starting
   your job…** for a moment, the choices step back, and the job goes to the
   chat as above.
7. Until one of those engines can run, every bot on the Cloud, including the
   default one, shows this sign-in rather than a chat that fails its first
   turn. Once one can run, the chat takes its place. Sign-ins stay on the
   machine's volume (`~/.claude`, `~/.codex`, the server's own config and
   data folder, which holds Grok Build's key).

The Cloud's `GET /api/auth/session` answers `"cloudHome": true` for a paired
session; that is how the web UI knows to open the Cloud's welcome and engine
sign-in instead of the welcome flow, which describes the person's own computer
(it can still be replayed from Settings).

### Use My Cloud on your phone

1. Install MausBot on your phone from the App Store or Google Play.
2. The menu under your name → **Connect your phone · to your Cloud (always on)**, or
   **Settings → Devices → Pair with My Cloud**. The Cloud opens in
   the app window at its phone pairing.
3. **Create pairing code**, and scan the QR code with the phone app.

How it fits together (`src/lib/phone-pairing.ts`):

- **Connect your phone** opens Settings → Devices at the pairing that
  fits the window, with focus on the button that shows the code: this
  computer's phone flow in the desktop app on its own computer, the Cloud's
  own pairing code (`ServerPairingCard`) on a Cloud home, and any other
  server's pairing code only for a session that may make one (the owner on
  that machine or an admin session, where pairing codes are on).
- On this computer, when the verified snapshot shows a paid plan (any tier)
  and a Ready Cloud, the menu has two **Connect your phone** lines: *to your
  Cloud (always on)* first, which does what **Use My Cloud on your phone**
  does, then *to this computer*. A paid plan whose Cloud is not Ready keeps
  the single *to this computer* line, with a note that the Cloud will show
  there. A failed switch opens Settings → Plan & billing.
- **Use My Cloud on your phone** shows for a paid plan. With a Ready Cloud it
  calls `cloud-account:connectHomeForPhone`, which takes no arguments and
  connects as **Open My Cloud** does, adding the one fixed request
  `?desktop-settings=phone` (on `/pair` too, which carries it on once paired).
  The Cloud's page opens Settings on its phone pairing. It never makes a code
  by itself. Before the Cloud is Ready, or if opening it failed, the card
  lists the two steps instead. On the Cloud itself, Settings → Plan & billing
  offers the same button and opens the pairing directly.

### Only your own devices

A Cloud home is personal (`server/cloud-owner.ts`): only the owner's own
devices connect (the desktop app, a phone, a browser signed in from the Cloud
page), each with an admin session that the Admin's signed pairing, or one of
those devices, gave it. The server mints and accepts nothing else, and says
so in one line, "My Cloud is personal: only your own devices can connect.":

- `POST /api/auth/pairing` refuses a window without admin scope (Remote
  access offers no chat-only choice there), and `POST /api/auth/pair` and
  `POST /api/pair` never redeem one;
- email sign-in (`/api/auth/email/start`, `/api/auth/email/verify`) is off,
  and Settings' People section, with its invites, is gone (a `signIn` list in
  `PUT /api/config` is refused);
- a session without admin scope does not authenticate (nor its event-stream
  tickets), and the paired devices list shows only the owner's.

At every start, any stored session without admin scope is revoked (the log
says how many), and what it opened or wrote is nobody's. Its key is written
to `cloud-owner.json` before anything else happens, so no crash or failed
save can ever make it the owner's.

Before, every device carried its own key (v0.1.91), so a device the owner
unpaired made the owner's own conversations read as someone else's. Once, at
the first start of a personal Cloud home, and again after a restore, the
keys named until then are settled, in two tiers:

- **Adopted:** every key that opened a conversation, wrote a line or
  answered a card, except a revoked one. Its conversations and rooms are the
  owner's for who opened them, their approval level (Auto or Full stay) and
  their folder. A device that only ever wrote a line counts too.
- **Proven:** only a key with proof it was the owner's: a device of theirs
  still paired at that start, or one that answered a card (on a Cloud home
  only the owner's devices can). Only proven keys' words reach the lent Mac,
  memory capture, recall and the recent-work brief.

This is honest about what cannot be known. A guest the owner unpaired before
the upgrade (or whose session expired) cannot be told apart from an owner's
old device, so their conversations are adopted: they run at the bot's level,
in its folder. Their lines never reach lending or memory, though, and any
conversation holding one is kept out of both. A guest still paired at the
upgrade is revoked and stays nobody's.

Routines fail closed. A routine is the owner's only with proof: the owner's
key as its writer, the owner's fingerprint on it (a routine they wrote
from their own device), a routine the one-time move brought, or a restore the
owner started (a backup restored in Settings); a routine made from the owner's bot template,
or a proposal the owner approved, is recorded as theirs when it is made.
Every other routine is nobody's: it runs confined, like a guest's, and
reports into a conversation that is nobody's. An owner's routine reports
into a conversation that is the owner's: the bot's main thread, which only
a conversation the owner opened can be.

A webhook is the owner's: only their own devices can create, edit or rotate
one, so its runs work at the bot's own level, in its project folder, with its
shell, as on the desktop. What a webhook brings in still never reaches the
lent Mac, whether it starts a run or posts to chat (below).

The routines a revoked session wrote are paused at that start, and the
conversations it opened lose their working folder: their next turn works in
a folder of their own, never the owner's project.

A routine that ends up nobody's though it is the owner's (for example one a
v0.1.91 bot template made on the server, which recorded no writer) runs
confined, and a run that cannot says so: open it and save it once, and it is
the owner's again, with full access. A routine the owner approved on a bot's
proposal card is theirs (the card records who allowed it, and what it
showed: a routine from before counts only while it still runs exactly that,
the same instructions, bot, schedule and place, with no attachment), and so
is one created at once in the owner's own Full-access conversation, or by a
run of one of the owner's routines. A bot's own change applied with an Undo
receipt (a skill it authored, a team it set up) is nobody's answer, so it
never takes a conversation out of being the owner's own. Approving a change
(an edit, a pause, a resume) keeps a routine the owner's only if it already
was: it never makes anyone else's routine theirs.

A Cloud only its owner has ever used has nobody to confine. While no trace of
a second person exists anywhere on it (no session other than the owner's own
devices, current or revoked; no earlier key that was never proven the owner's;
no line, card answer, conversation or routine recorded under anyone else's
key; and a record that can be read), every routine and conversation runs at
its bot's own level, whatever writer it has on record. Only what came in from
outside stays confined: a routine a bot made or changed in a conversation a
webhook drove (its run, a payload posted into it, or work it handed on, for good
once that run has ended) is recorded as the outside's, and runs without full
access until the owner opens it and saves it once; what its runs hand a teammate
stays confined too, in that thread, after the work ends. Routines from before this that a webhook-driven
conversation made or changed are recorded the same way, once. The first trace
of a second person makes the Cloud shared for good: cloud-owner.json records
when, nothing clears it, and a restore never brings or removes it. If that
happens after a start found only the owner, every routine a bot made in a
conversation only the owner spoke in (lines copied from the owner's desktop
count) is recorded as the owner's at that moment; from then on the rules below
apply.

A routine runs at the level of the conversation it was made in. One a bot
creates at once, or changes while it is the owner's, in a conversation where
only the owner spoke (it was opened, written in and answered only by proven
keys, the owner's own devices, and nothing came in by webhook; what bots
posted there, such as receipts and routine reports, does not count) is the
owner's for its level, so its runs keep the bot's own level, Full access
included. It is proven for lending and memory only when that conversation also
holds no report of anyone else's routine. One a bot creates or changes at once
from any other conversation (someone else's line or answer, an adopted key's,
another bot's message, a webhook's post or run) is nobody's, like anyone
else's edit. At each start, a nobody's routine a bot made is the owner's again
when its creating card is still in that conversation, only the owner spoke
there before it, and the routine still runs exactly what that card showed;
proven too when no report of anyone else's routine came before the card. A
confined routine run's approval card says why: open it and save it once to run
it with full access. Resuming, moving or
retiming a routine keeps it the owner's when they are its writer and no
fingerprint of theirs is on it yet (a template, a restore); a fingerprint
that no longer matches what it runs is renewed only by the owner rewriting
its instructions. Each run of a routine works in a conversation opened like
its results conversation, so a nobody's routine's run is confined to a
folder of its own.

A key that is adopted but not proven still costs something: its lines keep
that conversation out of lending and memory, and if a turn there changes the
bot's memory files, the bot as a whole cannot use the Mac until the owner
reviews the change (the bot's **Memory** panel, **Mark reviewed**). Starting
new conversations avoids it.

At the first personal start the log also says to review **Settings → Remote
access → Paired devices**, which now shows only admin devices, and to sign
out any that isn't the owner's: a device paired with full access before is
the owner's from then on, and nothing can tell otherwise.

`cloud-owner.json` is this machine's alone: it is never in a backup, and a
restore leaves it in place and settles what it brought (it records the last
restore it settled, so one applied at a start that ended early is settled at
the next). A restore is proof only for routines that report into a
conversation that names nobody yet or the owner: a backup from before can
hold a guest's routine, which stays nobody's. The guest rules below stay,
fail-closed, for what a guest left behind.

The card shows one of: **Setting up**, **Ready**, **Stopped**, **Payment
problem**, **Could not be set up yet**. Only Ready can be connected to.
Signed out of Cloud, the app makes no Cloud request and nothing on this page
runs.

### Setup checklist

On a Cloud home a small card, **Set up My Cloud**, sits at the bottom left
until its steps are done or the person hides it (`src/components/CloudSetup.tsx`,
`src/lib/cloud-setup.ts`). Only the owner's own devices (an admin session on a
Cloud home) see it; desktop and self-hosted installs never do and keep their
welcome flow. The step to do now leads the card, with its explanation and
action, under a segment per step that fills as each finishes. Every other step
sits below it on one line; one not done becomes the lead with a click. The
chevron minimizes the card to its segments on this device only
(`omb.cloudSetup.collapsed` in browser storage), which is not hiding it. When
the last required step finishes in the session that is open,
the card gives way once to **Your Cloud is ready**, with the guide mascot;
a Cloud that opens already done shows nothing. Each step's state comes from
the Cloud or the app, never from a box the person ticks.

It is the welcome's steps in short, never a second checklist beside it: while
the welcome fills the window the card does not show. When the person steps
away from the welcome, the card lists **Create your Cloud** (done from the
start), **Bring your stuff** (done once this computer's things came over or
after a team from the library, skipped after Start fresh or Skip for now), **Connect your AI** (done once the welcome's step was
passed with an engine that can run, the trial's credit included; skipped when
passed without one) and **Files and apps**, and the step that leads offers
**Continue setup**, which opens the welcome on that step. After the welcome
ends, the card stays only while no engine can run, or while a job given at
the welcome's end waits for its routine (the steps below), and then gives way
once to **Your Cloud is ready**.

A Cloud set up before the welcome (it answered the first-job question, or a
bot has finished a turn there) keeps the first-job checklist:

1. **Create your Cloud**: done from the start; the Cloud exists.
2. **Give it a first job**: done once a job is given to the first question
   (`cloud-intent-given`), or once a bot's turn has finished on the Cloud: the
   server records `onboarding.firstTurnAt` once, on a Cloud home only, for a
   turn that finished (not a failed or stopped one) in a bot's conversation or
   a room. The onboarding record never travels with a copy, so copied-in chats
   do not count. **Give it a job** asks the question again.
3. **Connect your AI**, the one required step: done when any engine on the
   Cloud can run. From another view, its **Connect** returns to the engine
   sign-in above.
4. **Approve its plan**: listed once a first job is given. The bot asks its
   questions in the chat and proposes a routine; done once that routine
   exists, the job's bot's and made after the job was sent (this device
   remembers which bot got it, `omb.cloudIntent.sent`; another device counts
   any routine). **Open the chat** goes to that bot.

A job counts as given the moment it is sent, before the Cloud's record
answers, so no step flickers back. When the main pane already shows the step that leads (the question, or the
sign-in in the chat view), the card says **You're on this step** instead of
repeating it. With every listed step done but no turn finished yet, the card says the bot
is setting itself up in the chat. Lending this Mac to the Cloud is not a step:
it happens by itself (see "This computer works for your Clouds").

**Hide setup** is the only dismiss. The Cloud keeps it (`cloud-setup-hidden`
in its onboarding record), so it holds on every device and after browser
storage is cleared, and it is the welcome's end too. The card also goes
away by itself once an engine can run and the Cloud has done something: with
a first job given, its routine exists (the bot's first turn only asks its
questions, so a finished turn is not enough); without one, the welcome has
ended, or on a Cloud set up before it, a bot has finished a turn there. With a routine, **Your Cloud is ready** names it and its next
run, and **Run it now** starts it at once so the first result need not wait
for the schedule. Nothing asks for confirmation.

While a window shows a Cloud home, the sidebar's server switcher reads **My
Cloud · always on**; in a browser, a plain label says the same.

### Where bots work

A Cloud home is a headless Linux server, so its bots have two places: the
built-in browser and cloud computers. It never offers **This computer** (that
would be the server itself) or a **Local VM** (a Fly machine has no container
runtime). The person's own computer is reached only while it lends itself to
the Cloud (see "This computer works for your Clouds"), through the
shared-computer tools.

- Neither place is listed in the Computer panel, the composer's place chip, a
  bot's Works on setting or Settings → Computers (the config answers
  `"cloudHome": true`), nor in `select_computer`, which also drops `vm_exec`.
  Auto never lands on either.
- A bot still set to either (an older or imported setting) has each task
  refused with a sentence saying so, suggesting Auto, Cloud or Browser and,
  for This computer, the person's own computer while OpenMausBot is open on it.
- Every turn's system prompt says the bot runs in the cloud. Asked about the
  person's own computer, a bot with the shared-computer tools checks for a lent
  Mac and, finding none, says so and asks them to open OpenMausBot on it; a bot
  without them says it cannot reach it. Either offers the browser and cloud computers, never a
  place that cannot exist.
- The built-in browser is on unless the person switches it off in Settings.
  The desktop turns it on in its first-run welcome, which a Cloud home skips.
- The built-in browser never opens Reddit (`reddit.com`, `redd.it`,
  `redditmedia.com`, `redditstatic.com`, `reddit.app.link` and their
  subdomains): Reddit blocks bots that browse from data-centre addresses and can
  ban the person's account. The egress gate refuses those names, whether the
  page was typed, linked, redirected to or framed, and a bot's call that would
  open one is told so and pointed at the Reddit connected app or the person's
  own computer (`server/browser/egress/reddit.ts`). A cloud computer's
  `open_url` refuses them the same way. The desktop's and a self-hosted
  server's browsers are not limited.

`shared/cloud-home.ts` decides which places are offered, for the server and
the app alike.

### Live calls

A Cloud is personal, so in the desktop app its own page may use the
microphone for a Live call, as this computer's own page does. That is the
microphone only, never the camera or screen capture, and only for the main
frame of the app's window at the exact origin of the person's Cloud
(`electron/app-permissions.mjs`, `appPermissionHandlers`). One rule says which
Cloud that is, for the microphone and the Cloud page's Settings → Plan alike
(`electron/cloud-home.mjs`, `myCloudOrigin`): the machine the Cloud sign-in
verified or, failing that, the one this same account last verified in this
app session. That last one counts while a check is pending or has failed, and
also after the sign-in has ended or expired, when Settings → Plan on the Cloud
says "sign in again on your computer". A check that names no machine for the
account ends it (a stopped machine named without its address does not). A
call placed while a saved sign-in is still restoring, in the first seconds
after launch, waits for it (at most 5 seconds) rather than being refused.
Signing out of MausBot Cloud takes it away at once, and so do another
account, companion client mode and restarting the app before a check succeeds
(the last verified Cloud is kept in memory only); every other server's page
stays refused. In a web browser, the browser asks for the microphone for
the Cloud's address.

- **The key is the person's own.** No Cloud plan includes the key, and no plan
  is needed for Live calls: they use the OpenAI key in Settings → API keys, or
  a separate Live key, from a project with GPT-Live access. It is saved on the
  Cloud (`PUT /api/config`, as a server page has no credential store), and the
  Live copy says so.
- **The voice knows where it runs.** In the bot's own words
  (`CLOUD_HOME_PLACE` in `server/system-prompt.ts`), it is told it runs on
  the person's My Cloud, not on their own computer, and that the bot changes
  things on My Cloud (`liveInstructions` in `server/live-call.ts`).
- **A busy line names the app, never "this computer".** A Cloud is reachable
  from any machine, so a call is named by the app that holds it: a web
  browser (`client: "web"`) or the desktop app (`"desktop"`, on This
  computer or My Cloud). A second call is told "Another Live call is running
  in a web browser. Hang up there first." or "…in the desktop app…", and a
  browser's call shows in other windows' call bars as "Ada is on a Live call
  from a web browser". The phone apps show a client they don't know as
  "another device".
- **Take turns stays on This computer.** Take-turns calls listen in the
  desktop app (on-device on a Mac, through Fish Audio on Windows and Linux),
  which a Cloud's page can't use. On a Cloud,
  the call with one bot is a Live call, and a room has no call
  (`effectiveCallMode` in `src/lib/call-mode.ts`, `GroupCallButton`).

### Open in the app: `openmausbot://cloud`

The Cloud page (`https://cloud.openmausbot.com/cloud`) can offer **Open in the
app** as a link to exactly `openmausbot://cloud`. The app accepts that string
and nothing else: no path, query, fragment or trailing slash, and it ignores
any other form. Like `openmausbot://organization`, it is an action, not a
router. It never carries an address, a pairing code or a credential; the app
decides everything from its own verified state (`electron/cloud-entry.mjs`).

1. The link starts the app, or brings it forward if it is already running
   (launch argument, a second instance, or macOS `open-url`, including one
   that arrives before the app is ready). If the window already shows
   **My Cloud**, coming forward is all it does.
2. Otherwise the window returns to this computer (a hosted server that was
   showing stays saved under **Your computers**) and opens **Settings → Plan & billing**.
   Before that view acts, the app gives a saved Cloud sign-in up to five
   seconds to finish restoring, so it is never mistaken for signed out.
3. Opened this way, the view acts on its own, with no confirmation:
   - signed out: it starts the existing device sign-in at once, which opens
     the browser approval page with the code filled in
     (`/cloud/desktop?code=…`);
   - signed in and the Cloud is **Ready**: it connects to **My Cloud**,
     exactly like **Open My Cloud**;
   - after that sign-in completes, or when the Cloud becomes **Ready** while
     the view is still open, it connects then;
   - anything else: the card shows the status and the person decides.

It starts at most one sign-in (only when signed out on arrival; a later
sign-out in that view starts nothing) and one automatic connection per link.
A failed connection shows the card's error; clicking the link again retries.
Closing Settings or choosing another section ends it. While it is open, the
first-run welcome waits, as it does for Organization settings. A normal visit
to **Settings → Plan & billing** never signs in or connects by itself.

The link does nothing in development builds, and in companion client mode it
explains that the app must be disconnected from the other computer first.
The `openmausbot` scheme belongs to the installed app: on macOS through the
app bundle, on Linux through the `.deb`'s desktop entry, and on Windows (and
for an AppImage) once the installed app has started at least once, since it
registers itself at startup. Before that, or if the app is not installed, the
browser has nothing to open (it shows nothing or an error), so the Cloud page
should keep a download link next to the button.

### Use in your browser: `/pair#signin=…`

For people without the desktop app, or on another computer, a Chromebook or an
iPad, the Cloud page's **Use in your browser** opens the Cloud's own web UI in
a new tab, signed in after one **Continue**, with nothing to copy.

1. The Cloud page opens a blank tab from the click itself (so no pop-up blocker
   stops it) and cuts it off from the page (`opener` set to null).
2. The Admin sends the machine a signed pairing request with
   `"purpose":"browser"` and `"owner":"<the account's email>"` (below). The
   machine opens a **browser sign-in** window: single use, admin and client
   scopes, at most two minutes, redeemable only by its 256-bit credential
   through a browser sign-in, and recording its owner. The answer has no
   typeable code and says `"purpose":"browser"` back.
3. The tab goes to `https://<app>.fly.dev/pair#signin=omb_pair_…`. The
   credential is only in the fragment, which never reaches a server, a proxy
   log or a `Referer`.
4. Before anything renders, the web UI takes the fragment off the address bar
   and replaces the tab's history entry (`takeBrowserSignInFromLocation`,
   `src/lib/session.ts`). It asks the machine whose Cloud this is
   (`POST /api/auth/pair` with `{code, browser: true, preview: true}`, which
   redeems nothing and counts toward no lockout) and shows **Signing in to
   <owner>'s Cloud** with one **Continue** and a quiet *Not your email? Close
   this tab.* (`src/pair/BrowserSignInPage.tsx`). Nothing is redeemed until the
   person continues, so a link someone else sent never signs a browser in to
   their Cloud unseen.
5. **Continue** posts `{code, label, cookie: true, browser: true, attemptId}`
   to `POST /api/auth/pair`, always, whether or not this browser is already
   connected. The server redeems it into a session and sets this browser's
   `HttpOnly`, `SameSite=Lax`, `Secure` session cookie, replacing (and
   revoking) any session this browser already had here. The tab then goes to
   `/`. A retry after a lost answer reuses the page's attempt id and gets the
   same session. `browser` without `cookie: true` is a `400`.
6. A spent, expired or unknown sign-in shows the pair page with *This sign-in
   link has expired or was already used* and never shows the credential.

**Scope:** the session has admin and client scopes, the same as the desktop
app gets from its own Cloud pairing: the owner, who can sign engines in and
manage the Cloud. It is labelled with the browser (for example "Safari on
iPad") in the Cloud's paired devices, where it can be revoked; a session whose
answer never arrived is listed and revocable the same way. The sidebar's
**My Cloud · always on** adds *<owner>'s Cloud* under it (`GET
/api/auth/session` answers `owner`).

What keeps the credential safe is where it travels and that it works once: it
is only ever in the URL fragment (never sent to a server, a proxy log or a
`Referer`, and removed from the address bar before the page renders), it is
single use, and it lives at most two minutes. The session's own rules are
defence in depth on top of that, not the protection itself. It is
**cookie-only**: its token is accepted as this browser's cookie (never readable
by scripts) and refused as `Authorization: Bearer`. Its changes (any request
other than `GET`, `HEAD` or `OPTIONS`) must also say they come from this
Cloud's own page, with an `Origin` equal to the Cloud's origin or
`Sec-Fetch-Site: same-origin`, which every current browser (and the desktop
app's Chromium) sends; a request with neither is a `403`. Anyone holding the
token can still set those headers themselves. A browser sign-in window is never redeemed by
`/api/pair`, by an app, or by `/api/auth/pair` without `browser: true`; a
browser sign-in never redeems an ordinary pairing window or a typed code. So an
ordinary pairing link is still one click on the pair page.

Anyone with a Cloud can make a sign-in link for their own Cloud and send it to
someone else. The page says whose Cloud it is before anything happens, and
nothing is redeemed without **Continue**.

The fragment leaves the tab's address bar and its history entry, but the
browser's global history may still list the address it opened. By then the
credential is spent (single use) or expires within two minutes.

The web UI's pages are sent with `Content-Security-Policy: frame-ancestors
'none'`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`
(`serveStatic`, `server/index.ts`): no other page can frame them. Nothing
frames the web UI: the desktop app shows it in its own window.

## This computer works for your Clouds

The Cloud is home: bots and chats live there. The person's Mac or PC is a computer
the Cloud uses while it is awake: its folders, its screen and apps, its home
internet connection and their Chrome. There is no setting for it. Every Cloud of
the person's own uses this computer by itself while the desktop app runs and is
signed in as them (`lendAutomatically` in `electron/computer-sharing.mjs`): My
Cloud and each other Cloud the verified session lists as theirs
(`createLendingTarget` in `electron/lending-target.mjs`), never a Team Cloud and
never a server that only signed in with their account. A server of the person's
own that they made their bots' home (**Make <server> my home**, docs/self-hosting.md)
is lent the same way, last, once the move is done and while that server says it
is theirs alone. A self-hosted server this desktop paired with as its owner
(admin scope, no team or Cloud) is asked about once, in a popup, and lent only
after the person's Allow (`lendOwn`, `electron/server-lending.mjs`); the server
takes a computer from its admin pairings alone unless `features.sharedComputers`
is `false` (off) or `true` (every paired session, as before). Other servers and
hosted team workspaces keep computer sharing off unless a maintainer sets
`features.sharedComputers` by hand.

### What each Cloud gets

The grant (`automaticGrant`) is the same for every Cloud of the person's own:

- **Internet connection**: the sites that turn away data centres (Instagram,
  YouTube, Google sign-in) open for the bots' browser on that Cloud through this
  computer, so they see the person's home connection; every other site loads
  straight from the Cloud (see "The internet connection" below).
- **Your Chrome**: bots whose browser profile is **My Chrome** act inside Chrome
  on this computer, signed in as the person, in their own conversations and
  routines only (see "Your Chrome" below). Chrome needs remote debugging on
  (`chrome://inspect/#remote-debugging`) and asks the person to allow the
  connection. Activity lists it as **Used your Chrome**.
- **The home folder, to read and edit.** A write overwrites a file only after
  reading its current version (checked against its hash), and nothing is ever
  deleted. A read takes a file of up to 2 MiB (text whose escaping would not fit
  the Cloud's 4 MB request body is refused with "read it as base64"); a write is
  at most 256 KiB. No symbolic or hard links. The places that hold keys,
  passwords and sign-ins stay private inside it (see "What folders never reach"
  below), and a write through it never reaches its own hidden files and folders,
  `Library` (macOS) or `AppData` (Windows), where shell start-up files, git's
  configuration and apps' settings live (`insideHomeSettings`). Folders lent to
  that Cloud before (the move's project folders, a folder the Files page shared,
  a drive) stay lent as they were, by the same ids, so Files keeps their copies
  (`docs/files.md`); one deleted since is left out.
- **Apps and screen**, once computer control works here: on macOS once the
  person allowed OpenMausBot Accessibility and Screen Recording. macOS asks
  through the app's own permission flow: at start-up, from Settings' Retry, and
  the first time a Cloud's bot needs apps and screen, when main starts computer
  control again (at most every 10 minutes), which asks macOS for what it never
  asked. So that first request can reach it, a Mac that lacks only those
  permissions lends apps and screen, and the bot is told to have the person
  allow both in System Settings → Privacy & Security. Windows needs nothing;
  Linux lends them once its local control is on. Apps and screen follow
  computer control as it starts and stops.
- **Never the terminal, unless the person turned it on**: while computer
  sharing is off, no command starts on this computer on a Cloud's behalf, and a
  bot that asks is told not to run it another way. A grant that lends the
  terminal (`terminal: true`) is a standing decision by the person, and only
  then does the `run_command` operation run. The command comes from the Cloud's
  bot, so the desktop runs it through a shell on purpose
  (`electron/shared-computer-access.mjs`), gated by the `terminal` grant alone
  rather than by the grant fields that name shared folders. A lent MCP server
  whose configured launch is a `.cmd` or `.bat` shim reaches a shell too:
  Windows starts it through `cmd.exe` (`electron/lent-mcp.mjs`).

  Screen control is its own grant, and it can still act on a terminal that is
  already open. `computer_tools` and `computer_call` need `computer`, and a
  call's tool name and arguments are checked against a fixed lent-screen
  allowlist before the driver sees them (`electron/lent-screen-tools.mjs`).
  That allowlist admits typing and key presses into whatever window has focus,
  so a bot holding `computer` and not `terminal` can type a command into a
  terminal the person left open and press Return — which runs it, without
  `run_command` and without the `terminal` grant — and a capture can show one.
  What `terminal` alone gates is the bot starting a shell of its own through
  `run_command`; typing into one the person already started does not need it.

Nothing asks for a confirmation: each bot's own approval level (Ask for approval
or Full access) governs what it does with this computer, as with any tool. The move
to My Cloud lends each moved bot's own project folder with editing on top
(`lendProjects`); while lending is paused, or before My Cloud is signed in, the
move tries again later.

### The menu bar

While this computer is lent to a Cloud of the person's own, or paused with one
to resume, a menu-bar item (the notification area on Windows) shows it
(`electron/lending-indicator.mjs`):

- **In use**: "Client A is using this Mac" beside the icon and as the menu's first
  line, naming each Cloud running something on it or browsing through it (two
  names at most beside the icon, then "3 Clouds"). Otherwise the line says which
  Clouds can use it, and nothing shows beside the icon.
- **Pause** stops every Cloud at once: each is told the computer is no longer
  lent, a running action is cancelled (the computer-control transport is closed
  and the screen lease released) and nothing more runs, after a restart too
  (`automatic.paused` in `computer-sharing.json`). An action an app had already
  started may still finish. While paused the item reads **Paused** with
  **Resume**, which lends every Cloud again. Files keeps copying lent folders
  while paused, but bots' changes made on My Cloud wait there until Resume, as
  they do while this computer is away.
- If saving Pause fails, sharing stops at once and the item says the pause is
  not saved. **Retry saving pause** saves it without resuming. A Resume that
  can't be saved keeps sharing paused, and an ask's Turn on answers that it
  failed.
- **See activity** opens this computer's own record of what its Clouds did here
  (`electron/lending-activity-window.mjs`): every request, refused ones
  included, and each website opened through its internet connection (**Opened a
  website** with its name, once per site and outcome every 10 minutes, so a
  page's many connections are one line). Main draws it as a static page in the
  app's language (`electron/lending-words.mjs`, held equal to `src/locales` by a
  test): every value escaped, no script, nothing loaded.

There is no other control: no switch, no Which Cloud, no lending card in this
computer's Settings or on a Cloud's page, no popup, and no lending step in a
Cloud's welcome (its folders card says, in the app on a Cloud of the person's
own, that the bots use this computer's files by themselves). A **Use my Mac**
link in an older bot message shows as plain text. There are no analytics events
for lending: product events are sent from the app's page, and the menu-bar item
lives in main.

While a Cloud can use it, the app opens at login, out of sight
(`electron/open-at-login.mjs`: a login item on macOS and Windows, an XDG
autostart entry on Linux; only one this app added is ever removed, and only such
a launch starts hidden). Lending runs while the app is open: quitting it (or the
computer sleeping) only pauses it until the app runs again. When this app's
session on a Cloud has ended (unused for a month, or signed out there), main
signs the window back in to that Cloud with a fresh one-time code, at most every
15 minutes. A saved Cloud sign-in still being read at startup waits; it never
counts as a sign-out.

Each Cloud is checked at its own address and sleeps on a gate of its own, so one
asleep never holds another's lending. My Cloud sleeps by the Admin's word and
its own, on the gate this app shares with Files; another Cloud by its own "going
to sleep" answer alone. The grant calls nothing itself: it reaches a Cloud the
way any grant does, once that Cloud is awake, so a sleeping Cloud is never woken
for it.

### From the switches

Someone who had said no before lending was automatic starts **Paused**
(`saidNo`, read once from what `computer-sharing.json` kept): their own Off
(`stopped.reason` "you", or an Off kept from before the reason was) or an
unticked internet connection, for any Cloud of their own. Nobody is opened up
after saying no: Resume is theirs, and a Resume is kept, so the old Off never
pauses again. A **Not now** to the old popup was no Off: lending had only the
internet connection then, and becomes automatic like anyone else's.

Anyone else gets the automatic grant at the next start. A grant kept from before
keeps its folders, gains the home folder, the internet connection and Chrome, and
keeps a terminal it had: when every grant of one account lent the terminal and
nobody said no to lending, **Let Clouds run commands on this Mac** starts on for
that account and no other; a **Settings → This app → Your computers → Computer access** grant kept for
a Cloud's own entry gives way to it. Only a kept grant that already lends what it
should runs as it is: one that doesn't never connects, even for a moment.

### The internet connection

Every bot browser on a Cloud home already connects through its per-session
SOCKS egress gate (`server/browser/egress/gate.ts`). While the owner's lent
computer is online with the internet connection on, the gate has one more way
out for the sites that turn away data centres, the computer itself
(`server/device-links.ts`, offered by `server/browser/egress/registry.ts` for
the names in `server/browser/egress/home-sites.ts`):

- **The device link.** One WebSocket per lent computer, opened by the desktop's
  main process to `wss://<My Cloud>/api/shared-computers/<id>/link` with the
  same sign-in as the poll (the session cookie plus the grant's secret). It
  carries open, data, credit, end and close frames for many TCP streams, each
  side sending a stream's bytes only while the other has room (a 256 KiB
  window per stream, at most 128 streams), with pings both ways: a link that
  goes silent is dropped within seconds on either side. The Cloud advertises
  `capabilities.deviceLink`; a desktop never dials an older Cloud. The path is
  held like the poll, so it never keeps My Cloud awake, and the desktop never
  dials it while My Cloud sleeps: it waits on the same power gate, and My
  Cloud closes it as asleep (code 4001) the moment it agrees to sleep.
- **What goes through it.** Reddit is refused first, as before. A name for
  this machine (`localhost`) and every address that is not on the public
  internet stay on the Cloud's own way, under its own policy (a bot's dev
  server here still loads; the local network and metadata stay refused). Only
  the sites that turn away data centres become a stream on the link, and the
  computer resolves the name itself: Instagram (its 429), YouTube with its
  videos, which play only for the address that asked for them
  (`googlevideo.com`) and its player's check (`jnn-pa.googleapis.com`), and all
  of Google in every country (sign-in refuses a data centre and search answers
  it with "unusual traffic"; a Google account signed in from home stays on
  home). Every other site loads straight from My Cloud: through a home
  connection on the other side of the world it is much slower (measured in
  PR #3201: in India with My Cloud in Frankfurt, BBC News took 58 s instead of
  2 s and the Python docs 3.6 s instead of 0.6 s), and a site that answers a
  data centre gains nothing from it. The list is My Cloud's alone, so a new
  site needs only a Cloud update.
- **The computer's own check** (`electron/device-egress.mjs`, with the one
  address list both sides use, `electron/egress-addresses.mjs`): only ports 80
  and 443; never loopback, the computer itself, the networks it sits on (its
  own IPv6 prefix included), the private ranges (100.64/10 and fc00::/7
  included), the home's own public address (the address My Cloud sees the link
  come from), link-local, metadata or reserved addresses, after unwrapping NAT64
  and 6to4; every address a name resolves to must pass, and it connects only to
  the addresses it checked. A refusal reaches the bot's page-health line ("the
  person's own computer or home network", "a port other than 80 and 443").
- **When the computer is away**, those sites load from My Cloud's own
  connection at once, a connection in flight ends with the link, and the bot
  is told once, the first time one of them loads that way: "The person's Mac is
  away, so sites that turn away data centres, such as Instagram, YouTube and
  Google sign-in, load from My Cloud's own connection for now and may refuse…".

### Your Chrome

A browser profile set to **My Chrome** on My Cloud uses the person's own Chrome
on the computer that lends it, over the same device link as the internet
connection. Only a personal Cloud home advertises `capabilities.myChromeLink`,
and a desktop sends its Chrome only to a Cloud that does; on a Team
Cloud every profile stays built-in.

- **One door per browser session** (`server/browser/lent-chrome.ts`). The
  profile's agent-browser attaches to `ws://127.0.0.1:<port>/devtools/browser/<token>`,
  a loopback listener with a 32-byte token. Each connection is checked against
  who may use the lent computer, then opened as a Chrome stream on the newest
  online link of a computer that lends Chrome. My Cloud never names a host or a
  port for Chrome.
- **The computer finds Chrome itself** (`electron/device-chrome.mjs`). It reads
  `DevToolsActivePort` from Chrome's own data folders (Google Chrome, Chrome
  Canary, Brave), connects to `127.0.0.1` on that port only, and lets through
  one WebSocket upgrade to Chrome's browser or a page, with Chrome's own browser
  path and Host and no Origin; anything else gets 403. It opens a Chrome stream
  only while its own grant lends Chrome, whatever My Cloud asks.
- **Who may use it**: exactly the turns that may use the lent computer, so the
  person's own conversations and routines. agent-browser keeps its connection
  across turns, so when a turn that may not lend takes the browser, the open
  connection is dropped, and each of its calls gets "Someone else wrote in this
  conversation, so it can't use your Chrome. Start a new conversation to use it."
- **When it can't**, the call says why in one line the bot can pass on: the
  computer is offline, no computer lends Chrome (open OpenMausBot there), Chrome
  isn't open with remote debugging on, or Chrome did not accept the connection
  (it may be waiting for Allow). It never falls back to the built-in browser,
  whose sign-ins differ. A connection no bot has used for the desktop's browser
  idle time (10 minutes by default) is closed, so Chrome stops showing it as
  controlled; the next call connects again by itself.

### How it is enforced

On the Mac (the authority; `electron/computer-sharing.mjs`,
`electron/shared-computer-access.mjs`):

- **Outbound only.** Electron main dials the Cloud's HTTPS address with this
  app's own session cookie and a per-grant 256-bit secret; there is no
  listening port. The Cloud can only answer the Mac's long poll.
- **Bound to the account and the machine.** The grant records the Cloud
  account id and the machine's origin from the verified Cloud session
  (`cloud-account.mjs`), and the Cloud home's environment id on first contact.
  Signing out of OMB Cloud, another account signing in, the Cloud moving to
  another machine, or another server answering at that address ends that
  grant; a new one is made only once the verified session lists that Cloud as
  the person's own again. A Cloud
  sign-in that must be renewed pauses lending; a minute's re-verification or an
  unreachable Admin does not. The server must say it is a Cloud home
  (`cloudHome: true`) and this Mac's session there must be one of the owner's
  admin devices. Lending never reads the maintainer flag and it never goes to
  any other server.
- **Every operation is checked against the grant here**, whatever the server
  says: the folder must be lent, writes need a folder lent with editing, screen
  actions need apps and screen. Jobs are validated against the server's schema first.
- **What folders never reach**, read-only or not, and through the home folder
  too: this app's data and grants, keys and sign-in stores (`~/.ssh`,
  `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.git-credentials`, `~/.gitconfig`,
  `~/.claude`, `~/.codex`, `~/.cua`, keychains, browser profiles and cookies…;
  on Windows also Chrome's, Edge's and Brave's user data, Mozilla, the
  credential store and vault with their Protect keys), the shell start-up files
  that often export API keys (`.profile`, `.bashrc`, `.bash_profile`,
  `.bash_login`, `.bash_logout`, `.zshenv`, `.zprofile`, `.zshrc`, `.zlogin`,
  `.zlogout`) and places that run code (`~/Library/LaunchAgents`, the Windows
  Startup folder, PowerShell's profiles, git and fish configuration,
  `~/.local/bin`), decided by filesystem identity rather than spelling. Writes
  inside any `.git` directory are refused, and a write through the home folder
  never reaches its hidden files and folders, `Library` or `AppData`.
- **Screen tools and their arguments are an allow-list**
  (`electron/lent-screen-tools.mjs`), derived from the local driver's own
  schemas: observation and input only. The driver's tools that work outside
  the screen (uploading a file by path, recording or replaying to a path,
  configuration, installing, DevTools, killing a process, raising permission
  prompts) are refused and hidden, and so is every argument that names a path,
  a command line or a port: screenshots come back inline (never
  `screenshot_out_file` or `debug_image_out`), `launch_app` takes no extra
  arguments or inspector port and opens only `http`/`https` addresses, and a
  cursor image cannot be read from a path. Any other argument is refused, and
  the tool list the Cloud sees shows only what is accepted. Chrome's DevTools
  are never reached through the screen: Chrome is lent only over the device
  link, to the port this computer finds itself (see "Your Chrome" above).
- **Activity log**: `lending-activity.jsonl` in the app's data folder, owner
  only: time, action, folder and relative path, tool name or website name, and
  whether it ran (a refused website keeps the computer's reason). Never contents, output or typed text. The app only ever appends to it
  (never through a link); a full file of 500 entries is moved to
  `lending-activity.jsonl.1` intact. No folder or screen argument reaches it.

On the Cloud home (`server/shared-computers.ts`, `server/index.ts`):

- Lending is on for every Cloud home, with no maintainer flag.
- Only the owner's admin sessions (the Admin's signed pairing gives the
  desktop one) can lend.
- **What it remembers** (`server/lent-computers.ts`, `lent-computers.json`):
  for each computer lent to it, by name, its platform (sent by desktops once
  the Cloud advertises `lendingDetails`), how many folders it lends and whether
  apps and screen or a terminal, when it was last online (written at most once
  a minute) and last used (a page opened through its internet connection
  counts, at most once a minute), whether it stopped lending (paused there,
  signed out of MausBot Cloud, or the paired session that lent it ended: Remove
  in Devices or removing the server in the desktop app; another live session of
  the person still serving it keeps it lent), and that session's id. Never a
  folder name or path, a secret or anything a job carried; kept 90 days.
  Devices offers **Remove** for a lent computer that is away
  (`POST /api/shared-computers/:id/forget`). The paired session it lent with
  ends first, then its record is forgotten; a failure at either step answers
  500 and keeps the record, so Remove can be tried again. A desktop that was
  only asleep then pairs before it lends here. Three cases end no session: a
  record saved before sessions were recorded, a computer lent with the very
  session asking for the removal, and one whose session has since lent another
  computer (ending it would cut that one off); their desktop can lend here
  again without pairing. One online still lends; turning lending off on it stops
  that.
- **What bots are told.** `list_shared_computers` lists online computers with
  their `device` ("PC", "Mac" or "computer"). When none is online it adds
  `offline` and a `say` sentence naming the computer, its kind and when it was
  last online ("Their PC ASH-PC is lent to My Cloud but offline (last online
  …)"), or that it no longer lends itself (paused there, or signed out of
  MausBot Cloud, and how to resume). The Cloud prompt names the
  person's computer the same way and tells bots never to call a PC a Mac; an
  offline `shared_computer` call says the same.
- The server refuses operations outside the scopes the Mac registered before
  queuing them, never retries an operation with an unknown outcome, and never
  substitutes its own files for an offline Mac.
- Only turns that provably act for the owner may use the lent Mac
  (`server/cloud-lending.ts`): a conversation the owner started from one of
  their own devices (a live session with admin scope), a room member's turn
  answering the owner's own line in that room (the run that line started,
  members it mentions included: `requestMessageId` on the room's turn
  operation, checked per turn generation), a scheduled run of a
  routine the owner wrote or last rewrote from one of those devices, or a run
  of it the owner started by hand. Never a webhook-started run (its payload
  comes from outside), a guest's conversation or routine (a device paired
  with chat-only access), a routine someone else rewrote, a room's goal run or
  any room turn no line of the owner's started, a turn a
  teammate handed a bot (`coordinate_bots`), a local process on the Cloud, a
  team Cloud's room, or anything the harness cannot trace. A conversation qualifies only while the owner opened
  it and it holds nobody else's words, anywhere in it, before or during the
  turn: one line from a guest, a teammate bot or a local process (sent,
  queued, steered or handed in, or history imported with a move), one card
  answer from someone else, one report of a routine the owner did not
  write, or one message a webhook posted (a webhook that posts to chat
  writes into the bot's Updates conversation), takes that conversation out
  of lending for good, because a resumed session carries everything said in
  it. A conversation a bot opened (a hand-off's work thread, one a bot
  started itself, a Chief's notices) starts with that bot's words, which are
  no line in it, so it is not the owner's for memory capture, the daily log,
  recall or the brief. For the Mac, work handed on with `coordinate_bots`, whose
  result comes back to its sender, keeps the Mac only when the turn that handed it on could itself use it at that
  moment, on the owner's own line in a one-on-one conversation (not a card, a
  routine or a webhook), recorded by the harness as it was handed on, and only
  at a level no looser than that turn's conversation. A one-way notice
  (`reply: "none"`) or a consult never carries it. The thread opened for it then counts
  as the owner's for the Mac and nothing else: it can't write the bot's memory
  or reach their phones, and what it writes is still watched. More work or an
  answer from a turn that can't use the Mac ends that for good. A result
  reported back by work it handed on does not: as with any turn, that is
  evidence to check. A thread a bot starts with
  `start_thread` stays refused, since Stop on the turn that started it doesn't
  reach it. A conversation a guest opened (and
  named) is never the owner's, whoever writes in it. Whenever a computer is lent but a turn can't use it,
  `list_shared_computers` answers why in `unavailable` and `say` (`cloudLendingRefusalText` in
  `server/cloud-lending.ts`), and a refused `shared_computer` call answers the same, so the bot says the reason instead
  of asking the person to open OpenMausBot: lines from before My Cloud carried the owner's name, someone else's words ("Someone else
  wrote in this conversation, so it can't use your Mac. Start a new conversation to use it."; in a room, "Start a new
  thread in this group chat to use it."), a webhook's or another's routine's post where no other person wrote, a changed memory, a room turn no line of the owner's started, or any other
  turn that isn't provably the owner's. A move marks the lines and answers the owner wrote in a room as theirs, as in
  a bot conversation (`stampOwner`, `stampHeld`); a room moved before that keeps naming nobody, so a new thread in it
  is the way to use the Mac there. The owner's own edits count as theirs,
  and the harness's own automatic card settlements do not count. A
  routine stops being the owner's once anyone else edits it in any way (its
  instructions, schedule, results destination or whether it is on); the
  owner rewriting its instructions makes it theirs again. A bot whose
  **Computer** setting is off cannot use lent apps and screen.
- On a Cloud home only the owner's own devices (admin sessions) can answer a
  card or remember an approval; a guest can read along but never answer.
- A guest writes only in conversations it opened: it cannot send into the
  owner's conversations (not even steer a line into a running turn), and it
  renames, edits, compacts, switches versions of or deletes only its own. Only
  the owner's own devices change a bot's name, title, description, standing
  instructions or notifications (a guest keeps its picture and voice), rename
  the owner's rooms or change their bulletin, change a conversation's approval
  level or a bot's default model, or point a routine's results at the owner's
  conversations. On a guest's device (or one of the owner's paired with
  chat-only access) the composer of any other conversation is replaced by a
  **New conversation** button.
- A conversation a guest opened (or a guest's routine opened for its
  results, or a room a guest opened) runs in Ask whatever the bot's own
  level: no Auto reviewer, no Full access, no saved command answers for it
  (judged by the conversation the turn runs in, a room's for a room turn,
  never by whichever of the bot's conversations is active).
  So does a room turn whose latest line from a person is a guest's, and any
  work a guest's turn hands a teammate (`coordinate_bots`: work, a question
  with `consult`, a room hand-off), however deep — every hand-off is an
  assignment on the job runtime with the guest's outside lineage
  (docs/runtime-contract.md §4, §9). Work or a question for a teammate runs
  in the work thread the guest's conversation has with that teammate, opened
  as the guest's, never in the owner's conversation with it, and is never
  folded into a turn running there. Such a turn reaches no conversation or room
  of the owner's at all (`retry_thread`, `post_to_room`, `coordinate_bots` with a
  thread or a room, an answer to a question there), and what it writes to a
  room's bulletin waits on the owner's card; of the server's own routes it reaches only those
  `server/host/outside-fence.ts` lists. It works in a folder of its own, never the bot's
  project folder the owner's conversations share, and a card it raises
  never offers "always allow". One that already ran in another folder keeps
  it, except a conversation a revoked session opened: it is unpinned at boot,
  so its next turn works in a folder of its own.
- A guest's turn gets no shell and reads nothing outside its own folder, on
  every engine; an engine that cannot run it that way refuses it with one
  line, before anything is recorded. On a personal Cloud that line speaks to
  the owner, since only what came before is confined: for a routine, "This
  routine was made before this update. Open it and save it once to run it
  with full access."; for a conversation, that it is from before the Cloud
  was only theirs, and to start a new one:

  | Engine | A guest's turn |
  | --- | --- |
  | Claude Code (2.1.257 or newer) | `--restricted` and only Read, Grep, Glob, Edit, Write and WebSearch: no Bash, PowerShell or WebFetch; reads outside its folder refused outright (`blockReadsOutsideWorkingDirectories`, plus deny rules); the folder's own `.mcp.json` and settings never load; only the harness's own MCP tools are pre-allowed, every other call asks the owner. The session's `init` must list no command-running tool, or the turn stops. An older Claude Code refuses. |
  | Codex / ChatGPT (codex-cli 0.159) | no environment (`environments: []`: no `exec_command`, `apply_patch` or `view_image`, and calls to them are refused), `features.shell_tool`, `unified_exec` and `view_image` off and web search disabled, proven in `config/read` before the turn starts, or the turn refuses. |
  | API models (OpenAI-compatible, MiniMax, Mistral, Grok API) | no shell or file tool on the machine at all; only the harness's own agents tools are pre-allowed, every other MCP call asks the owner, and no owner's "Allow for this session" applies or is kept. |
  | Qwen, Gemini, Hermes, Pi, OpenCode, Grok Build, Antigravity, Droid, Kimi, a custom ACP engine, Boat | refused: each runs its own shell or reads files outside its folder without asking in Ask (Qwen, Gemini, OpenCode and Pi could have it switched off; that needs a separate process per guest conversation, a follow-up). |
- Everything the owner's own devices write carries one owner identity, so
  pairing a device again (or revoking one) never makes the owner's earlier
  conversations someone else's. A guest never carries it.
- On a Cloud home a request from the machine itself without a session (a
  bot's shell, any local process) is only a service, whatever
  `OMB_LOOPBACK_TRUST` says: it may reach the health check, the Slack
  worker's guarded routes and a turn's own capability routes, decline a card
  and nothing else. It cannot open a pairing window, change a setting or a
  bot, answer a card or review memory.
- A bot's memory and its other conversations reach every one of its turns,
  so on a Cloud home nothing a conversation the owner did not write produces
  flows into them (`server/lending-memory.ts`):
  - memory capture skips such conversations, and they leave no line in the
    bot's daily log;
  - the bot's memory tools (`memory_update`, `memory_log`) refuse to write from
    them;
  - recall, the recent-work brief and, in a turn that may use the Mac, the
    session tools (`session_search`, reading a message included, and `list_threads`) draw
    only on conversations the owner alone opened and wrote in (a title is
    words too);
  - a change while such a turn runs flags the bot: to MEMORY.md, a topic file
    or a daily log, or to an instruction file its engine reads in the folder
    of a conversation the owner opened, the bot's own folder, or a folder
    above one (`CLAUDE.md`, `AGENTS.md`, `.mcp.json`,
    `.claude/settings.json`, skills, agents and commands). The folder of a
    new conversation and the skill links the harness makes in it are not a
    change: a link counts for nothing only when it is named for a skill and
    points exactly where the harness would point it, a skill the bot has
    switched on or one from the person's computer, and each switched-on skill's
    `SKILL.md` counts once, whatever links to it. Anything else there is
    judged as above, a real folder under a skill's name included. A skill
    going away from a bot's own folder or a conversation's flags nothing: it
    plants nothing, and the harness takes back links this way. A guest's own
    folder is not watched: nothing there reaches the owner's turns. A skills,
    agents or commands folder of more than 200 entries is judged as a whole
    (any entry added or removed there, or an edit to an entry or its
    `SKILL.md`, is a change). A working folder, `.claude` folder or skills
    folder that is a link is read through it, and a folder that could not be
    read is looked at again next time. A
    line someone else steers into the owner's running turn makes that turn
    count as theirs from then on. A link is judged by where it points, and
    on a Cloud home memory is never read through one. A flagged bot's turns
    cannot use the Mac, and the bot says "This bot's memory was changed in a
    conversation you didn't write, so it can't use your Mac. In this bot's
    settings, open Memory, check what changed and tap Mark reviewed, then ask
    again here." A refusal checks every gate first and names only ways out
    that work: where the conversation is refused too, it says to review and
    then start a new conversation, never the new conversation alone. What a
    refused call answers also tells the bot only the person can change this,
    so it stops instead of trying again, opening a conversation itself or
    handing the work on. When the turn answers the owner's own line, the refusal
    raises a card in the chat instead (`server/host/lending-lifts.ts`): it
    shows what changed, and **Allow** does what **Mark reviewed** does, for
    exactly what it showed; if anything changed since, the card shows that and
    waits. It is one card per line of theirs, written by the harness, answered
    only on screen from one of the owner's own devices (not by a Live call, a
    reaction or a process on the Cloud), and counted only while it records
    the owner as its answerer; the request goes on by itself once they allow
    it (in a group chat they ask again). **Not now** is
    not asked again for that line. The moment a bot's memory locks, a card like
    it also goes to the bot's own main chat, so the owner hears about the lock
    instead of finding out when something fails: **Allow** there accepts
    exactly what it showed and starts no turn, and **Not now** holds until the
    memory changes again. A webhook's or a routine's run, or a line a
    bot handed in, never raises one. The same card lets the owner's own line
    through the work a bot opened a conversation with, for that line alone:
    work a bot hands into it after they allowed it (made or run then) shuts it
    again. The same card lets a line of the owner's
    through what a webhook or a routine they didn't write posted in that
    conversation, for that line alone: another post, another person's words or
    their next line shuts it again, what that turn says still feeds no memory, and if it changes the
    bot's memory the bot is flagged as above. The bot's **Memory** panel shows the same notice,
    lists the files that changed, and **Mark reviewed** (one click, only from one of the
    owner's own devices, never a local process) accepts exactly what was
    shown: if anything changed since, the panel shows it again. The owner's
    own turns, their edits in the Memory panel (save, delete, undo), upkeep
    on their conversations and the tidy-up never flag it. A damaged record
    (`lending-memory.json`) flags every bot that existed when it was found
    until the owner reviews each; a bot created later starts clean.
- What this cannot stop: any conversation whose bot can run commands without
  the owner approving (Auto or Full access, or a remembered command), a
  guest's included, controls the Cloud machine: it can change other bots'
  files and these records.
- Not covered yet: a bot whose memory changed can still pass its words to
  other bots through rooms and `coordinate_bots`, and a turn that may use
  the Mac can still read room names and routine listings through its tools.

### What the Cloud can see: `GET /api/shared-computers`

For the Cloud UI and the next step (placing a step on the Mac, "Waiting for
your Mac"). Client scope; on a Cloud home only the owner's own devices (admin
sessions) see the lent Mac and a guest sees an empty list; elsewhere a session
sees only its own person's. No secrets, no local paths.

```json
{ "computers": [ {
  "id": "5b3e…", "name": "MacBook-Pro",
  "online": true, "busy": false, "lastSeenAt": 1790000000000,
  "scopes": { "folders": [ { "id": "9f1c…", "name": "Plans", "write": false } ], "terminal": false, "screen": true }
} ] }
```

`online` is false once the Mac has not polled for 40 seconds (asleep, app
closed, offline); the entry stays until lending is stopped, the Mac's session
ends, or 14 days pass. The list is in memory and empty after the Cloud
restarts, until the Mac registers again (within seconds of being online).
Server code can call `sharedComputers.status(principal)` directly. Bots use
the `list_shared_computers` and `shared_computer` tools.

## The image

The `Dockerfile`'s `cloud-home` target shares the server image's runtime
layers (Node, Chrome's libraries, agent-browser and its Chrome) and adds:

- Caddy, as the only listener the network can reach: `0.0.0.0:8080` with
  `deploy/fly/Caddyfile`, and also 443 for the home's own domain with
  `deploy/fly/Caddyfile.tls`, or a loopback listener for the home's own
  tunnel with `deploy/fly/Caddyfile.tunnel` (all import the same routes,
  `deploy/fly/edge-routes.caddy`);
- `cloudflared`, pinned and digest-checked by `scripts/prepare-cloudflared.mjs`,
  run only for a home reached through its own tunnel, as the `omb-tunnel` user;
- the engine CLIs from `CLOUD_HOME_ENGINES` (default Claude Code and Codex);
- the app files, root's, with `server/cloud-home-start.ts` (bundled to
  `dist-server/cloud-home-start.js`) as the entry point. The build fails if
  any file under `/app`, or Caddy, is not root's or is writable by others.

```sh
docker build --target cloud-home -t omb-cloud-home .
```

The app files are the last layers, so an image built from a later commit
differs from the previous one only in those (a few MB) unless Chrome, an
engine, or the Node base image changed in between.

**What a new home downloads before its bots can work: nothing.** Claude Code
and Codex run from `/usr/local/bin`, Grok Build from the app files, agent-browser from its global npm
install, and both browser drivers (agent-browser's launcher and OpenMausBot's
own `engine: "chrome"`) run the Chrome the image names in
`AGENT_BROWSER_EXECUTABLE_PATH` (`server/browser/chrome/resolve.ts`, "named"),
so `tools/chrome/` stays empty on a Cloud. The data folder gains tools only for
what someone uses later: an engine installed from Settings (`tools/npm`,
`tools/standalone`), a Bitwarden vault (`tools/bitwarden`, 46 MB), a spreadsheet or
database read by the Data tools (`duckdb-extensions/<duckdb version>`, 4 to
15 MB each). None of these are in backups or moves.

**Engine copies in the data folder.** The data folder's npm prefix
(`tools/npm/bin`) goes ahead of `/usr/local/bin` on the engines' PATH, so a copy
installed there runs even when the image carries a newer one, and the engine
updater keeps it current. With `OMB_IMAGE_ENGINES=1` in a home's environment
(passed to the server by `serverEnvironmentAllowed`; off by default, never on
Windows, desktop unchanged), `server/image-engines.ts` changes that for a
package both places hold:

- the image's copy runs unless the data folder's is newer (a newer copy
  someone installed from Settings, or one an update installed because the
  image's copy is below what the driver needs, keeps running);
- while the image's copies run, the updater downloads nothing for a
  data-folder copy no newer than the image's, unless the image's copy is
  below the engine's `minimum` or an exact
  `target` in `server/engine-versions.ts`, or a CLI path saved on the engine
  runs that copy (`configuredClis`);
- PATH is one list, so when any shared package is newer in the data folder,
  the data folder's bin stays first for all of them, as today;
- a CLI path saved on the engine always wins, as before.

Nothing is removed. A later cleanup may remove, on a home with the switch on:
`tools/npm/lib/node_modules/@anthropic-ai/claude-code` and `@openai/codex`
(and their `tools/npm/bin` links) when no newer than the image's, and
`tools/npm-home/cache`; `tools/chrome/*`, which a Cloud never runs;
`tools/agent-browser/<version>` when the image carries the same version;
`duckdb-extensions/<older duckdb versions>`; and
`cache/node-compile/v<older node>-*` (a home runs `index.js` with
`NODE_COMPILE_CACHE`, which keeps every Node version's entries).

At boot the launcher, running as root, hands the volume's mount point to the
`maus` user, locks the volume for as long as it runs (`flock` on the volume's
root: a second home on a volume a live home holds refuses to start, which
Docker on your own server does not prevent by itself), binds the volume to
this machine as `maus` (`/data/.omb-cloud-home.json`; another machine's
volume, or an unmarked volume with data on it, is refused), clears the
data-directory lease records another machine or container left on it (a home
killed uncleanly leaves one, and on one Docker host every container shares the
boot id while its pids start again from 1, so the lease names its pid
namespace and its process's start time too), and runs two children as `maus`: the
server on `127.0.0.1:8799` (webhooks on `127.0.0.1:8800`) and Caddy on
`:8080`. It stays a small root supervisor: if either child exits, both stop
and Fly restarts the machine. Two exceptions (`server/restart.ts`): after a restore
commits (a backup restored in Settings), the server exits with code 75 and the
launcher starts only the server again; after a crash (exit 70 from
`server/crash-guard.ts`, or killed by the system, as out of memory) it starts the
server again after 1, 2, 5, 15 and 30 s, then gives up so Fly restarts the machine.

The machine's secrets (`OMB_CLOUD_BOOTSTRAP_SECRET` and the relay tokens
`OMB_CLOUD_BOAT_TOKEN`, `OMB_CLOUD_VOICE_TOKEN`, `OMB_CLOUD_DECIDER_TOKEN`, `OMB_CLOUD_X_TOKEN`,
`OMB_CLOUD_HOSTING_TOKEN`)
arrive as the launcher's environment, from the Fly app secrets the Admin
sets. The launcher never puts them in a child's environment, because
`/proc/<pid>/environ` keeps a process's starting environment for anything
running as the same user to read. It writes them to the server over an
inherited pipe (`OMB_CLOUD_SECRETS_FD`). The server reads it and closes it
as its very first step (`server/cloud-secrets-boot.ts`, its first import),
before any other module loads, so no process it starts inherits the pipe.
The server's environment is built from an allow-list: the process basics,
what the image sets and the parts of the boot contract that are not secret
(`serverEnvironmentAllowed`). Anything else, a secret the platform adds
later included, never reaches it; the launcher logs the names it left out,
never their values. The launcher's own environment and memory belong to
root, out of `maus`'s reach. A server started without the pipe (tests,
development) reads them from its environment and says so in its log.

The launcher runs and trusts only code `maus` cannot change: the image
makes `/app` root's and not writable by anyone else, and the launcher
refuses to start if Node, itself, the server's entry point, Caddy or its
config (or any folder above them) is not root's, is writable by others, or
is on the volume. Only the `/data` volume is `maus`'s.

`HOME=/data`, so `~/.claude`, `~/.codex` and OpenMausBot's own
data (`/data/.openmausbot`) persist on the volume.

### Memory

A home is one machine, without swap on Pro and Max, and every engine process
(OpenCode, Claude Code, Codex and the other agent CLIs) starts its own copy of
each MCP server: one OpenCode thread measured 361 MB on its own and 623 MB
with six MCP servers before its first prompt. Several at once can fill the
machine, and then the kernel thrashes for a long time before its OOM killer
acts: the health check stops answering and the stalled turns read like a
provider outage. So on a Cloud home (`server/engine-memory.ts`):

- **A turn that needs a new engine process waits for memory.** It starts
  once the machine's available memory (plus half of any free swap), less a
  tenth kept for the server, Chrome and the page cache, and less what engines
  admitted in the last 90 s have yet to take, fits one more engine (the
  average the engines here measure, 700 MB until one is measured). The chat
  says "Waiting for memory: N tasks are running on this Cloud …", again every
  ten minutes (which keeps both stall checks quiet), and the turn starts by
  itself. Stop ends the wait. A thread whose engine is still running never
  waits, and the only task is never held back.
- **How many threads a bot may run.** No number decides on a Cloud: up to 16 per
  bot unless one is saved, and this gate holds the rest. A Starter Cloud runs one
  thread per bot for what a person or a routine starts; the Admin says so with its
  signed `POST /api/cloud/plan` `{"v":1,"tier":"starter"}` (`server/host/cloud-plan-tier.ts`), and a
  home it never told has no such limit. What a bot's own turn starts always goes through,
  and a teammate's hand-off never takes that one thread from the person.
- **How many bots a Starter Cloud makes and keeps awake.** Any number; five of them,
  beside its MausBot and its Chief of Staff, take turns (`STARTER_AWAKE_LIMIT` in
  `server/host/starter-awake.ts`), from the same signed plan, and the rest are paused with
  everything they know kept. An archived bot or one that moved away isn't counted. The awake
  set is written down (`starter-awake.json`) while every bot still fits, so a bot made past
  the five starts paused and never pushes out one the person was using: `POST /api/bots`
  answers it with `"paused": true`, and the app opens **Keep these awake** with the new bot
  chosen in place of the least recently active one that isn't working (`POST /api/starter/awake`).
  A Chief's `create_bot` answers with a `paused` line for the person. Places filled without a
  choice (a restore or a move into a Cloud that never wrote a set down, or a chosen bot deleted) go
  to the most recently active, except that once the routines are loaded a bot with an enabled
  routine comes first. A paused bot's turn answers `409` `{"code":"bot_paused"}`, a hand-off to it
  is refused, and its daily memory upkeep waits. Every bot wakes as soon as the Admin tells the
  home its new plan, with no restart. An older server refuses a sixth bot with `409`
  `{"code":"bot_limit"}`; the app still shows its upgrade popup for that. Every Cloud plan holds at most
  100 bots (`MAX_WORKSPACE_BOTS`), counted on `POST /api/bots`, a package import and a Chief's
  setup. A Cloud home or Cloud team machine ignores `OMB_MAX_WORKSPACE_BOTS` (logging one line
  that it did); only a self-hosted server can raise its limit (`docs/self-hosting.md`, "How many
  bots").
- **A routine gets priority for its bot.** The limit never fails a routine, webhook, app-event or
  Run now run (`server/host/starter-routine-wake.ts`). When a routine (or a trigger that runs the
  bot; a webhook that only posts doesn't count) is made or switched on, or runs, for a bot only the
  limit paused, that bot takes the place of the awake bot that has no enabled routine, has nothing
  in flight and waits on nobody (no turn, queued message, hand-off, question card, check-back or
  wait), wasn't paused by the person, and has been idle longest, at least an hour
  (`STARTER_SWAP_MIN_IDLE_MS`). The swap is written down like a choice, so **Keep these awake**
  shows it and the person can swap back, and one quiet line in the woken bot's chat says what woke
  it and which bot was paused for it. A routine bot the person left paused in their own last
  choice stays paused, so does one no awake bot can make room for, and a run of a switched-off
  routine swaps nothing: in each case the run still goes ahead in its own conversation (the rest of
  the bot stays paused, and a person's new message in that conversation meets the paused line
  too), and the bot's chat says so once. Run now of a switched-off routine, or a person's test of a
  switched-off trigger, for a bot the limit paused is refused with the paused line. Such a routine's next run counts as due,
  so a sleeping home is woken for it. The two turns at once below still apply: the run waits for a
  place like any turn. A bot the person paused (`paused-bots.json`) is never woken by a routine.
- **How much a Starter Cloud runs at once.** Two turns Cloud-wide, and four hand-offs waiting
  beyond them; past that a new hand-off is refused (`server/host/starter-caps.ts`).
- **Who goes first.** The gate only changes the order, never how much it lets in. A
  person's own work goes first: their line, or a turn going on from what they answered.
  Bot work that has waited 5 minutes takes its place by arrival, so it is never starved
  (`server/host/turn-order.ts`). A stop never waits: a line made only of stop words stops
  running work at once in any of the app's languages, and an `@everyone` stop starts no engine on a bot with nothing running.
- **Saying why.** A turn waiting for memory writes one row naming what runs and
  what is ahead of it; on Starter it adds that a bigger plan runs more. Its record
  (`assignment_events`) gets a `held` row with the same facts, as does a hand-off
  the coordinator holds, each time the reason changes. A hand-off held 30 seconds
  writes one row in the chat that sent it, naming the limit (`server/host/wait-words.ts`).
  While something waits for memory `GET /api/config` says `waitingForRoom`, and the
  room card may show though a turn runs; at any other time it waits for the turn to end.
- **OpenCode threads share a process.** Threads whose OpenCode would start
  the same way (same login, approval level and settings) run as sessions of one
  `opencode acp` process, up to six at a time and twelve over its life
  (`server/drivers/acp/host.ts`). Five sessions measured 811 MB in one process
  against 2,381 MB in five. A session joining a running process waits only for
  a session's worth of memory (200 MB). OpenCode 1.19.3 keeps a closed
  session's memory and MCP servers until its process exits, so a process
  holding closed sessions ends once none of its sessions has run a turn for a
  minute, and each thread's next turn loads its session in a new process.
- **An engine nobody is using gives way first.** Engines stay up between
  turns; one that is idle is stopped to make room before anything waits.
- **Idle engines stay up only for the conversation in front of a person**
  (`engineIdleMs` in `server/drivers/session-idle.ts`). A thread a person
  wrote in from any channel, or opened or read in the app, in the last 30
  minutes keeps its engine the configured 10 minutes after a turn, scaled by
  the memory left: all of it with half the machine free above the tenth, down
  to a tenth of it as memory runs out. Any other thread (a teammate's
  delegated work, a routine) keeps its engine 30 seconds.
- **About to run out, the home stops its newest engine** rather than freeze:
  every 2 s while engines run, when free memory falls under 4% (160 MB at
  least), or the memory stall reaches 40% below the tenth, it stops an idle
  engine, else the newest of two or more busy ones, at most every 15 s, and
  not in the tick right after the kernel's own OOM killer acted.
- **The kernel's order** (`server/oom-score.ts`): everything a bot runs is
  born with `oom_score_adj` 1000: its engine and every tool and MCP server
  that engine starts, the MCP servers the server runs for it, the helper
  engines (background text, keep-warm pings), and its browser (agent-browser,
  its daemon and Chrome, whose tabs Chrome then scores 200 and up). The
  server is -800 and Caddy -900, so the health check is the last to go, and
  the root supervisor that restarts them is -1000, never picked. When memory
  runs out the kernel takes a bot's process, never the workspace.
- **OpenCode, omp, Grok Build and GitHub Copilot reach OpenMausBot's own tools over HTTP.**
  The agents, browser, computer, Data, Email and phone servers are endpoints of
  this server (`/api/internal/mcp-http/<name>`, `server/routes/own-mcp-http.ts`)
  with the turn's capability in the Authorization header, instead of a Node
  proxy process each (about 20–30 MB PSS and 7 threads apiece, all counted
  against the pids limit) in every session. Grok Build and GitHub Copilot get this in
  each session whose `initialize` answer says `mcpCapabilities.http` (their engine
  processes always say so); otherwise they keep the stdio proxies. In the bot box the engine reaches the endpoint the way its proxies
  did, through the box's bridge to the harness gate. A server behind a tool
  selection keeps its stdio gate; the person's own servers and the connected
  apps' connector are unchanged. `OMB_OWN_MCP_HTTP=0` puts every engine back on
  the stdio proxies.
- **The reason is said, in one line.** A turn whose engine was stopped for
  memory, by the home or by the kernel (a SIGKILL while `/proc/vmstat`'s
  `oom_kill` rose), ends with "Ran out of room, so I closed the browser to
  keep everything else running." when its bot's browser was open (it is
  closed too), else "Ran out of room, so I stopped this task to keep
  everything else running."; a turn that stalled while memory was short says
  so after "no activity for 20 minutes". The health report counts both as
  `out_of_memory`.
- **The work starts again when there is room.** A routine run gets its one
  automatic retry, and a teammate's thread its Chief's; any other run stopped
  for memory (the Chief's own chat, a bot without a Chief) starts once more by
  itself 30 s later (`server/host/chief-notices.ts`), as a continuation of the
  same request, and the memory gate holds it until it fits. The person hears
  of it only if that run fails too.
- **The day's pressure is reported** (`room` in the health report, below):
  tasks that waited for memory and how long, turns stopped for it, processes
  the kernel stopped, and minutes the machine stalled on memory (its `full
  avg10` at 20% or more). The Admin offers a bigger plan from it
  (openmaus-cloud `server/cloud-room.ts`).

### Why the server stays on loopback

`server/request-auth.ts` treats an unproxied loopback request on a Cloud
home as a service, never the owner (see above), and the server never binds
a public interface. Caddy
(`deploy/fly/Caddyfile`) forwards every request with `X-Forwarded-Proto:
https` and `X-Forwarded-For`, so the server sees each one as remote: it needs
a paired session, whatever `Host` it claims. On Fly (`FLY_APP_NAME` is set),
Caddy trusts `Fly-Client-IP` only from Fly's private ranges. On your own
server, where any local process can reach the published port and a bot can
reach the edge's loopback, it trusts no client-address header by default: the
client is the connection's peer. Only proxies the owner names may name one
(below). The launcher sets these values (`edgeClientAddress`). That address
feeds the pairing lockout, never authorization. Apart from `/api/health`,
Caddy answers only for the machine's own name (`OMB_PUBLIC_URL`) and refuses
any other `Host`.

**A home that moved to another provider.** Its old address (say
`<app>.fly.dev`) is served by a forwarder that proxies to the new one and
rewrites `Host` to the new name, so the edge's host matcher, and in
`OMB_CLOUD_EDGE_TLS` mode the certificate it serves for that name, already
match: the edge is not widened for the old name. What still names the old
address is the `Origin` of a page or client on it (a browser tab, a device
paired by code straight to it), which the server's same-origin checks would
refuse. `OMB_CLOUD_LEGACY_ORIGINS` lists those old origins, and the server
counts exactly those as its own besides its `Host`'s: for cookie sessions,
a browser sign-in's changes, WebSockets, the event stream and the viewers.
`X-Forwarded-Host` is never read. Requests through the forwarder reach the
edge from the forwarder's address, so in `OMB_CLOUD_EDGE_TLS` mode they share
one pairing lockout unless the forwarder is named in
`OMB_CLOUD_TRUSTED_PROXIES`. New pairing links name the new address.

### On your own server: how people reach it

A home on a server of its owner's (Team on your own server) runs the same
image. Its agent on the server sets these, with the boot contract below, on the
home's container. None of them may be set on Fly: the launcher refuses to
start.

| Variable | Value |
| --- | --- |
| `OMB_PUBLIC_URL` | `https://` and the name people use, e.g. `https://mausbot.acme.eu`. Its DNS points at the server. |
| `OMB_CLOUD_EDGE_TLS` | `1`: the edge gets and renews a Let's Encrypt certificate for that name and serves it on 443. Unset or `0`: the edge serves only `:8080`, for the agent, and something else ends TLS. |
| `OMB_CLOUD_EDGE_ACME_EMAIL` | With `OMB_CLOUD_EDGE_TLS=1`: a fallback CA for when Let's Encrypt refuses a certificate (its rate limits, say). The address of the account ZeroSSL's ACME endpoint gets: Caddy creates that account by itself from the address, with no sign-up or key to set. Let's Encrypt stays first and keeps its own account, and whichever CA issued the certificate stays on the volume. Unset or empty: Let's Encrypt alone. Anything but one plain address stops the home with a message naming the variable. It has no default; the operator sets it. |
| `OMB_CLOUD_TRUSTED_PROXIES` | Only when the owner's own proxy stands in front: its addresses or ranges (`10.0.0.5`, `10.0.0.0/24`, `private_ranges`), separated by spaces or commas, at most 32. Unset: none. A `/0` range, a host name or anything else stops the home with a message naming the variable. |
| `OMB_CLOUD_CLIENT_IP_HEADER` | The header those proxies put the client's address in. Default `X-Forwarded-For`; it needs `OMB_CLOUD_TRUSTED_PROXIES`. |
| `OMB_CLOUD_EDGE_HOST_REWRITTEN` | `1`: the hosting proxy in front replaces `Host` with the machine's private address, so the edge puts `OMB_PUBLIC_URL`'s name back. It needs `OMB_CLOUD_TRUSTED_PROXIES` and does not go with `OMB_CLOUD_EDGE_TLS` or `OMB_CLOUD_TUNNEL_TOKEN`. Unset or `0`: `Host` is taken as it comes. |
| `OMB_CLOUD_TUNNEL_TOKEN` | For a server with no inbound port: the connector token of the home's own Cloudflare tunnel. `OMB_PUBLIC_URL` is then the tunnel's address. Not with `OMB_CLOUD_EDGE_TLS`. |

**Its own domain (`OMB_CLOUD_EDGE_TLS=1`).** The agent publishes the
container's 443 (and 80 if the owner opens it). Let's Encrypt checks the name
over TLS on 443 (TLS-ALPN), so port 80 is optional; a certificate took 6 to 8 s
in tests. Clients reach 443 directly, so the edge counts each by its own
address with no header at all, and the agent's requests, which arrive through
`127.0.0.1:8080` from the Docker bridge, are counted apart from any stranger
on 443. The certificate and the ACME account live on the volume, in
`/data/.omb-edge/caddy`, outside the server's data folder (no workspace backup
or export carries the key) and never in `/tmp`: an update or a rollback is a
new container, and Let's Encrypt issues the same name at most 5 times a week.
The edge speaks HTTP/1.1 and HTTP/2 only, so UDP 443 stays closed.

Docker gives a container on its default bridge no IPv6 address, and then
forwards IPv6 clients of a port published on `[::]` through its own proxy,
from the bridge's gateway, `172.17.0.1`: the address the agent's requests come
from. Measured on Docker 29: ten wrong codes from one IPv6 client made the
Admin's next signed pairing answer 429. So the agent publishes 443 on IPv4
only (`0.0.0.0`) and the name has no AAAA record, unless the home's Docker
network has IPv6 of its own (not verified).

**The owner's own proxy in front.** It ends TLS and forwards to the home's
`:8080` (published where the proxy can reach it). Name it in
`OMB_CLOUD_TRUSTED_PROXIES` and, if it does not use `X-Forwarded-For`, its
header in `OMB_CLOUD_CLIENT_IP_HEADER`, or every member shares one lockout:
ten wrong codes from anyone would also refuse the Admin's own pairings for a
minute. A proxy on the same host reaches a published port from the Docker
bridge's gateway (usually `172.17.0.1`), which the agent shares; naming the
gateway lets anything that arrives from it name a client, so do it only when
no port is published on `[::]` (Docker's proxy sends IPv6 clients from there
too). Only the named peers are believed, and only the last address they add,
so a client's own `X-Forwarded-For` or `Cf-Connecting-IP` changes nothing.

**A hosting proxy that rewrites the `Host` header
(`OMB_CLOUD_EDGE_HOST_REWRITTEN=1`).** The edge answers only for its public
name, so behind such a proxy every page would be 403 while `/api/health`, which
also answers by address, says all is well. With the setting, a request gets the
public name before the edge's host rules when it comes from an address in
`OMB_CLOUD_TRUSTED_PROXIES`, carries the client address header, and comes
neither from loopback, nor from an address the machine had at start, nor in on
loopback, nor from the very address it connected to. Such a local request keeps
its own `Host` (403 for a wrong one) and is counted as itself whatever client it
names. One local case is left: a process that connects from an address the
machine got after its start to another of its own can name a client, which
changes only whose lockout its failed codes count toward, never who is signed
in. All this rests on the machine's port being reachable
only through the proxy: name the proxy's own address if other machines share
its private network. The proxy's original name is lost, so every name it
forwards to the home is served as the public one.

**No inbound port: a Cloudflare tunnel.** The same managed tunnel as
`openmausbot serve --tunnel`, one per server: the control plane's
`ensureEndpoint`, called with the server's installation credential
(`fleetAccess` in `server/tunnel.ts`), returns the address
(`https://c-<32 hex>.<zone>`) and the connector token, which go into
`OMB_PUBLIC_URL` and `OMB_CLOUD_TUNNEL_TOKEN`. The home then runs the pinned
`cloudflared` from its image (`/usr/local/bin/cloudflared`, the release
`scripts/prepare-cloudflared.mjs` checks) as its own user, `omb-tunnel`: the
token rides that process's environment, which `maus`, and so no bot or engine,
can read. If it stops, the launcher starts it again after 5 s, doubling to
5 minutes. The control plane points every tunnel at `127.0.0.1:8812`, where
the edge (`deploy/fly/Caddyfile.tunnel`) listens on loopback only and believes
`Cf-Connecting-IP`, which Cloudflare's edge sets, so each member is counted
on their own; `:8080` still believes no header. The home lives in one
container, so a restart brings its tunnel back with it. Cloudflare decrypts
the traffic at its edge, which EU customers are told plainly. A boxed turn has
its own loopback, but a process that shares the home's (a bot's browser, or
a turn when the box is off) could name any address to `:8812`. That changes
only whose lockout its own failed codes count toward, never who is signed in.

**Private, on a tailnet.** `tailscale serve --bg --https=443
http://127.0.0.1:8080` on the server serves `https://<machine>.<tailnet>.ts.net`
to the tailnet; set `OMB_PUBLIC_URL` to that name, and name the bridge's
gateway in `OMB_CLOUD_TRUSTED_PROXIES` so each member's tailnet address is
counted apart. The Admin never needs that address: its requests come through
the agent. Not verified on a tailnet.

### Fly

The Admin creates the machine through the Machines API; `deploy/fly/fly.toml`
is the same shape for a manual deploy: `internal_port = 8080`, `force_https`,
no auto-stop, one machine always running, a volume `omb_home` at `/data`,
restart policy `always`, and an HTTP check on `GET /api/health` (it answers
`{"app":"openmausbot"}` with no session). Each customer's app lives in its
own Fly private network, so no machine can reach another's over 6PN.

## Boot contract

Set by openmaus-cloud's provisioner (`server/cloud-machines.ts`). Any of the
first four switches the server into Cloud home mode; then all of them are
required and the whole contract is validated. A partial or invalid contract
stops the server before it serves, with a message that names the variable and
never echoes a secret.

| Variable | Fly | Value |
| --- | --- | --- |
| `OMB_CLOUD_ROLE` | env | `home`. (`desktop` belongs to the Cloud desktop image and is refused here.) |
| `OMB_CLOUD_MACHINE_ID` | env | The Admin's machine id (a UUID). Binds the volume. |
| `OMB_CLOUD_ADMIN_URL` | secret | The Cloud origin, exact `https://`, e.g. `https://cloud.openmausbot.com`. |
| `OMB_CLOUD_BOOTSTRAP_SECRET` | secret | 43 base64url characters (256 bits): the key the Admin signs pairing requests with. |
| `OMB_PUBLIC_URL` | env | The machine's exact `https://` origin, `https://<app>.fly.dev`. |
| `OMB_CLOUD_LEGACY_ORIGINS` | env | Optional, only for a home that moved to another provider: the exact `https://` origins it answered at before, comma-separated (at most 8, never a loopback name), e.g. `https://<app>.fly.dev`. |

- The machine must not also carry `OMB_ADMIN_URL`, `OMB_ADMIN_WORKSPACE` or
  `OMB_ADMIN_MEMBERSHIP`: a Cloud home is a personal server with pairing codes
  on, not a hosted team workspace with portal membership.
- `HOME=/data` and `OMB_DATA_DIR=/data/.openmausbot` are set by the image.
- The server keeps the secret in memory and removes it from its environment at
  startup; no engine or tool it starts ever inherits it.

### No model gateway

OMB Cloud includes no AI, so the contract has no model gateway. If a Cloud
home is ever given `OMB_HOSTED_MODEL_URL`, `OMB_HOSTED_MODEL_TOKEN` or
`OMB_HOSTED_MODELS` (an Admin from before this decision set all three), it
still boots, logs one warning naming the variables (never their values), and
ignores them:

- the launcher drops them from the server's environment, and the server drops
  them from its own at startup, so no engine or tool ever sees them;
- the portal workspace model policy (`server/hosted-models.ts`) stays off on a
  Cloud home whatever they hold, so no instance is routed to a gateway;
- no `included.*` or other read-only instance is served, apart from a free
  trial's Claude credit (below); the person's own engines are otherwise the
  only way to a model.

### Included Boat computers, voice and decisions

Pro includes Boat cloud computers, ElevenLabs voice and the decision model
(TypeSafe's Jev, [decision-model.md](decision-model.md)) with no key to paste.
For each service the Admin has configured, it also sets:

| Variable | Fly | Value |
| --- | --- | --- |
| `OMB_CLOUD_BOAT_URL` | env | `https://cloud.openmausbot.com/api/cloud/services/boat/api/box/v1`, the Admin's Boat relay. The app speaks Boat's public API v1 (`/sandboxes`, `sandbox` envelopes); this relay still serves Boat's retired box API (`/boxes`, `box` envelopes), so for a base ending in `/api/box/v1` the app translates paths and answers in one place, `server/boat-relay.ts`. A base ending in `/api/v1` gets v1 as it is. Bots use it only for cloud computers, as a tool on their own engine; no turn runs on Boat's own agent, so nothing calls its `/prompt`, `/events`, `/prompts/{id}` or `/interrupt` routes. |
| `OMB_CLOUD_BOAT_TOKEN` | secret | This machine's Boat relay token (`box_omb_…`). It is not a Boat key and works only through the relay. |
| `OMB_CLOUD_VOICE_URL` | env | `https://cloud.openmausbot.com/api/cloud/services/voice/v1`, the Admin's voice relay. |
| `OMB_CLOUD_VOICE_TOKEN` | secret | This machine's voice relay token (`omb_voice_…`). |
| `OMB_TTS_DEFAULT_VOICE` | env | An ElevenLabs voice id, used until the person picks a voice or another speech provider in Settings. |
| `OMB_CLOUD_DECIDER_URL` | env | `https://cloud.openmausbot.com/api/cloud/services/decider`, the Admin's Jev relay. It is a Jev base URL, used as it is: the decider adds `/v1/systemone`, so every included decision goes to exactly `<OMB_CLOUD_DECIDER_URL>/v1/systemone`, and extraction adds `/v1/extract`. |
| `OMB_CLOUD_DECIDER_TOKEN` | secret | This machine's decision relay token (`omb_decide_…`). It is not a Jev key and works only through the relay. |
| `OMB_CLOUD_X_URL` | env | `https://cloud.openmausbot.com/api/cloud/services/x`, the Admin's treg relay; the client calls `<OMB_CLOUD_X_URL>/call/<endpoint>` for the X tools' eight endpoints, `/research/search`, `/research/endpoints/<id>` and `/research/call/<id>` for the research tools, and `GET /usage` for the month's calls on the Apps page's X card (`GET /api/x/status`). The home asks `GET /research/search` with no job at start, which spends nothing: a 400 means research is on, an off answer hides the research tools (x_search stays) until an hour later or a restart, and a research call refused as off does the same. A person's own treg key (Settings → API keys) wins over it and goes straight to treg. |
| `OMB_CLOUD_X_TOKEN` | secret | This machine's X research relay token (`omb_x_…`). Not a treg key; it works only through the relay, within the plan's monthly X research calls. A signed-in desktop gets its own (`omb_xd_…`) from `POST /api/cloud/desktop/services/x` and hands it to its server in memory. |
| `OMB_CLOUD_HOSTING_URL` | env | `https://cloud.openmausbot.com/api/cloud/services/hosting/v1`, the Admin's app hosting relay, set only where the Admin has included app hosting on and the plan is paid. The server lists the Cloud's apps and the plan's count (`GET /apps`), publishes a bot's folder (`PUT /apps/<key>`, then each file the relay asks for) and deletes (`DELETE /apps/<key>`); `server/host/included-hosting.ts`. Absent: bots publish to the person's own Netlify account, as on a computer. |
| `OMB_CLOUD_HOSTING_TOKEN` | secret | This machine's app hosting relay token (`omb_host_…`). Not a Netlify token; it works only through the relay, within the plan's apps and monthly publishes. Bots never get it: they call `publish_app`, and the server publishes. |

A service is included only when both its URL and its token are set
(`server/included-services.ts`). The real Boat, ElevenLabs and Jev keys stay
on the Admin, which checks the subscription, the monthly caps and which
computers belong to this machine on every request.

- **The person's own key always wins.** An included token is a fallback, used
  only while the person has no key of their own: none saved in Settings
  (`box.token`, `tts.key`, `decider.key`, `decider.workersAiToken`) and no
  `BOX_TOKEN`, `OMB_TTS_KEY`, `OMB_JEV_API_KEY` or `OMB_WORKERS_AI_TOKEN` in
  the environment (for extraction, only a Workers AI token with its account ID
  counts: a Jev key does not read). Adding a key switches to it at
  once; removing it falls back to the included service again (for Boat, once
  that key's cloud computers are deleted: removing a Boat key that still has
  computers is refused). The choice is made on every request.
- **Each credential goes to one place.** The relays know only the Admin's
  accounts, so an own key goes only to the provider (`OMB_BOAT_API`,
  `OMB_ELEVENLABS_API` or `decider.baseUrl` when set, for development and
  tests, else Boat's, ElevenLabs' and Jev's own APIs) and an included token
  only to its relay, whatever those settings say.
- **The decision relay takes four decision requests and three extraction
  requests, and the app sends it nothing else.** Through the included token
  the app sends only these decision requests, to `/v1/systemone`:
  - room routing's request: one question `answer`, a choice with the fixed
    instructions in `server/decider/room-routing.ts`, and state keys `room`,
    `humans_in_room`, `bots_in_room`, `new_message` and, when there are recent
    lines, `recent_messages`;
  - inbox triage's request: one choice with the fixed instructions and
    options in `server/decider/inbox-triage.ts`, and state keys `email`
    (`from`, `subject`, `preview`), `details` (each text value at most
    300 characters) and `dismissed_senders` (at most 20);
  - a bot's own `decide` call: 1 to 8 questions within `BOT_DECIDE_LIMITS`;
  - the Settings key check's fixed request.

  Each stays within the relay's caps (a body of at most 64 KiB, a state of at
  most 24,000 bytes as JSON). `server/decider/relay.ts` checks each request
  before it is sent, and Cloud's Admin runs the same checks from
  `server/decider/fixtures/relay-seams.json`. One that does not fit is not
  sent, and the job falls back as for any other decision-model failure.

  It also takes these extraction requests, to `/v1/extract`: inbox reading (the
  fixed fields in `server/extractor/contract.ts`, one email's text of at most
  8,000 characters, no images), a bot's own `extract` call (text, an image or
  both, within `EXTRACT_LIMITS`) and the extraction key check.
  `server/extractor/contract.ts` checks each one before it is sent, and the
  Admin runs the same checks from
  `server/extractor/fixtures/extract-relay.json`.

  Any decision job added later uses only a key of the person's own (Jev,
  Workers AI or OpenRouter) until the relay accepts it too. For decisions the
  relay speaks Jev's API only: included decisions are Jev's. An own Jev or
  Workers AI key comes before them; an OpenRouter key comes after them,
  whichever provider is selected in **Settings › AI › Routing and extraction**.
- **Included decisions are on until switched off.** While the decision model
  runs on the included token, its master switch counts as on unless the person
  switched it off in **Settings › AI › Routing and extraction**; an explicit off
  always wins, and switching it back on needs no key. The per-job switches keep
  their defaults, so rooms set to Auto ask who answers, and new rooms start on
  Auto, as with a saved key. An own Jev key is on once saved, as anywhere else,
  and clearing it falls back to the included decisions without switching them
  off.
- **An included token is never the person's key.** It is never written to
  `config.json`, never sent to a client (Settings sees `configured` and
  `included: true`, and says "Included with your Cloud plan"), and Settings
  never verifies, rotates or clears it. The decision model's **Test** button,
  with no key pasted, makes one tiny decision call and one extraction check
  through the relay, never to Jev directly. Boat's account-change rules still
  apply: adding an own Boat key while included cloud computers exist is refused
  until they are deleted, because the new account cannot reach them.
- **What holding the tokens does and does not do.** The server receives the
  tokens over the launcher's pipe, never its environment, keeps them in
  memory, and they are on the credential list. So no process the server
  starts inherits them, including tools that copy its environment as it is
  (the browser, docker, ssh, MCP bridges), and no process finds them in the
  server's `/proc/<pid>/environ`. They are still in the server's memory, and
  that is the remaining exposure: the server runs as `maus`, like every
  engine, so a process running as the same user that may trace it (the
  kernel's ptrace policy, `kernel.yama.ptrace_scope`, decides) could read
  them there. That is why a guest's turn gets no shell (above); the complete
  fix is engines under a user of their own. A relay token is only this customer's own OMB Cloud
  allowance: it works only through the Admin, only on this machine's cloud
  computers, voice and decisions, and only up to the monthly caps.
- A refusal from the Boat or voice relay (for example, the month's cloud
  computer hours are used up) is shown as the relay's own message. A resume
  that fails with a server error is retried on the next poll, as Boat asks.
- An included cloud computer goes to sleep through the relay's `POST
  /boxes/{id}/stop` after 10 idle minutes, as one on a person's own key does
  at Boat; a refused stop is retried later, a longer wait each time. A
  computer stays on when a routine that uses it runs within the next 30
  minutes, since every wake counts against the Boat account's shared starts.
- A refusal from the decision relay (401 for an unknown token, 402 without an
  active subscription, 429 over the month's cap or a rate limit, 502 or 503
  upstream) never reaches a turn: as with any decision-model failure, the room
  does what it would without it (its lead answers). Only **Test** shows it,
  as a fixed sentence.

### Included connected apps

Connected apps (Gmail, Outlook, Slack, LinkedIn, Calendly and the rest of the
catalog) come with the plan through OpenMausBot's managed connection service,
the same one the packaged desktop app uses. The Admin sets nothing for it: at
every start the server registers the Cloud's own installation if it has none,
keeps the token owner-only in `/data/.openmausbot/connected-apps-installation.json`
(never in a backup, a move or `config.json`), checks it with the service, and
retries with backoff while the service is down, without holding up the start.
An owner's own Composio project key still wins. The details are in
[composio.md](composio.md#mausbot-cloud). `OMB_COMPOSIO_BROKER_URL` (env, not
secret, optional) points a Cloud at another service, such as a staging one.

For a paid plan the Admin also sets `OMB_CLOUD_CONNECTED_APPS_GRANT` (secret):
a grant it signs for the machine id, which the server presents to the service
once it holds its token. The service then gives this installation a paid
Cloud's app-event limit (2,000 a day instead of a desktop's 500). Without it a
Cloud gets the desktop limit. The grant's format is in
[the broker's README](../cloudflare/composio-broker/README.md#paid-clouds).

### Trial Claude credit

A free trial may come with a one-time Claude credit (the Admin's
`OMB_CLOUD_TRIAL_CREDIT_USD`). While it lasts, and only while the person has
no AI of their own on My Cloud, bots run on Claude through the Admin's relay,
which holds the provider key and meters the credit. For an account with a
credit, the Admin also sets:

| Variable | Fly | Value |
| --- | --- | --- |
| `OMB_CLOUD_AI_URL` | env | `https://cloud.openmausbot.com/api/cloud/services/ai/v1`, an OpenAI-compatible base URL with its `/v1` (as the Admin sends it): `POST {url}/chat/completions` and `GET {url}/models` only. Nothing Anthropic-shaped (no `/v1/messages`) answers a credit token. |
| `OMB_CLOUD_AI_TOKEN` | secret | This machine's credit token (`omb_ai_…`), sent as `Authorization: Bearer`. It works only through the relay, only for this account's credit, and not at all once it is spent or the Cloud is deleted. |

- **OpenMausBot's own chat engine, nothing else.** `server/cloud-credit-provider.ts`
  adds one read-only **Trial credit · Claude** engine: the OpenAI-compatible
  driver (`openai-compat`, the same chat engine and tools as any API key) with
  the relay as its address and the token as its own key, on the models the
  relay lists, the default first (the Admin lists Sonnet first, Haiku after;
  OpenRouter's `provider/model` ids too). Never Claude Code and never Codex: the
  platform's key is never used to run another product's agent for anyone, and
  no `ANTHROPIC_*` variable or Claude config folder ever holds the token. It
  is never saved to `config.json` and has no sign-in. The token is held like
  the included tokens (pipe, memory, the credential lists) and reaches only
  the relay; it is never shown, saved or logged. The address must be HTTPS and
  the token the Admin's shape, or there is no credit.
- **Out of the box.** A new Cloud's first bot runs on it when nothing of the
  person's own can run there (the first start waits up to 15 seconds for the
  relay's model list), so My Cloud opens on the chat, not the engine sign-in.
  A bot runs on the credit's default model unless the person picks another;
  when the relay's default changes (Haiku to Sonnet), bots still on the old
  default follow it.
- **Every bot runs.** While nothing of the person's own has ever been signed in
  here, a bot on an engine My Cloud can't run (a desktop copy's own Claude or Codex, signed
  out here, or an engine only that desktop has) moves onto the credit when the
  engines are read: at start, when the credit's list arrives, when the app
  reads the engines, and before a message to that bot is sent. Where it came
  from is kept in `providers/trial-credit/moved.json` (it never travels in a
  backup or a move). An engine whose sign-in can't be read yet is left alone
  (`server/cloud-credit-moves.ts`).
- **Their own always wins.** A new bot gets the person's own engine whenever
  one can run. From the moment one is signed in for sure (a sign-in, a key),
  each bot and conversation still on the credit moves to it, with one line in
  each, and the credit is not offered to bots any more. A bot that came from
  another engine goes back to that engine and model when it is the one signed
  in; otherwise it takes the new-bot default among the person's own. From then
  on the credit takes no bot by itself: signing out of the last engine (or a
  sign-in that lapsed) leaves every bot where it is, so a message to one says
  to sign in again and routines wait
  ([Routines wait while the owner has left](#routines-wait-while-the-owner-has-left)).
  A bot can still be put on the credit by hand. That an engine of the person's
  own was signed in is kept in `providers/trial-credit/own.json`.
- **Checked once connected.** Right after an engine is connected in the
  welcome's **Connect your AI** step or the engine sign-in, the app sends it
  one tiny real message (`POST /api/instances/:id/check`) and says
  **Claude is working** or what to fix (sign in again, the provider's own
  refusal in plain words), with **Test again**. No step is added; an engine
  already connected is not checked again.
- **Used up or gone.** The relay's refusal reads as one plain sentence that
  names the next step, never the API's JSON (`server/trial-credit.ts`), told
  apart by the relay's own error `code`, which it puts first in its error
  object (the chat engine keeps only the start of an error body): `402`
  `trial_credit_used_up` is used up, `402` `trial_credit_ended` or `401`
  `invalid_api_key` (a token it no longer knows) is no longer on this Cloud.
  The engine then stops offering itself until another token arrives (kept
  across restarts), and with no AI of their own My Cloud opens on its engine
  sign-in, saying why. In a chat, used up or gone is a quiet note with
  **Connect your own AI**, never an error. A `401`, `402` or `403` without the relay's code (a
  proxy's page) is an ordinary failed turn. `429` (paused for now: the day's
  ceiling, a Cloud being stopped, or the Admin's own account with Anthropic)
  and `400` `trial_credit_too_low` (too little left for this chat; a new chat
  still runs) are only failed turns. A background call (a title, a summary)
  the relay refuses for good ends the credit the same way. Chat words each
  refusal again in the reader's language (`shared/trial-credit.ts`).
- **A plan's monthly credit.** It runs through the same relay and engine. `402`
  `plan_credit_used_up` reads as used up, `402` `plan_credit_unavailable` as no
  longer on this Cloud and `400` `plan_credit_too_low` as too little left. The
  person reads the relay's own sentence, its renewal date included. The same
  token pays again next period, so the first two are never kept: the engine
  stops offering itself for one minute, then the next turn tries the credit
  again, so a routine runs at its first slot after the credit returns (the
  second, when the first falls within that minute), whether
  it runs one bot, posts in a room or starts a goal. Known limit: a run where
  another of the room's bots failed for a reason of its own, or whose goal had
  already had a turn answered, counts as an ordinary failure. After the
  third of those in a row the routine's scheduled runs are skipped for
  an hour, then for four hours after each further failure.
  After `plan_credit_unavailable` (a first month's credit, once it is over)
  `GET /api/instances` goes on listing the engine as `ended`, also after that
  minute and across restarts, until the relay answers a turn: that refusal may
  never lift, and it stops no turn from trying.
  Meanwhile My Cloud keeps its chats on screen instead of its
  engine sign-in, with **Connect your own AI** on the failed turn. A moved AI
  key held while the credit lasts is released the first time it runs out and is
  not held again when the credit comes back.

## Pairing: the Admin's signed request

`POST https://<app>.fly.dev/api/cloud/pairing`

```http
POST /api/cloud/pairing
Content-Type: application/json
x-omb-cloud-timestamp: 1790000000
x-omb-cloud-nonce: <base64url, 16–128 characters>
x-omb-cloud-signature: v1=<base64url HMAC-SHA256(OMB_CLOUD_BOOTSTRAP_SECRET, canonical)>

{"label":"OpenMausBot app (Cloud)","ttlSeconds":300}
```

where `canonical` is

```text
v1\n<timestamp>\n<nonce>\nPOST\n/api/cloud/pairing\n<base64url SHA-256 of the raw body>
```

`200`:

```json
{ "code": "ABCD-EFGH-JKLM", "credential": "omb_pair_…", "expiresAt": 1790000300000 }
```

`code` and `credential` are two encodings of **one ordinary pairing window**
(`server/sessions.ts`): single use, admin and client scopes, redeemed at the
machine's existing `POST /api/auth/pair`.

With `"purpose":"browser"` and `"owner":"<the account's email>"` in the body
(the Cloud page's **Use in your browser**, above), the machine opens a browser
sign-in window for that owner instead and answers

```json
{ "credential": "omb_pair_…", "expiresAt": 1790000120000, "purpose": "browser" }
```

`ttlSeconds` then defaults to and is capped at 120. Only
`POST /api/auth/pair` with `browser: true` and `cookie: true` redeems it, and
only by `credential`. A machine from before this ignores `purpose` and answers
with an ordinary window and no `purpose`; the Admin then discards it and does
not open the browser.

| Status | Body | Meaning |
| --- | --- | --- |
| `401` | `{"error":"invalid_signature"}` | Wrong key, tampered request, or malformed headers. Counts toward the per-source pairing lockout. |
| `401` | `{"error":"stale_request"}` | Timestamp more than 300 s from the machine's clock (or, while the home has measured its clock off, from the measured true time: "The home's clock" below). A health, power or diagnose read's refusal adds `clockErrorMs` when the home has measured its clock. |
| `401` | `{"error":"replayed_request"}` | Nonce already used in the last 10 minutes. |
| `429` | `{"error":"rate_limited","retryAfterSeconds":n}` | Too many bad signatures from this source. |
| `400` | `invalid_body`, `invalid_label`, `invalid_ttl`, `invalid_purpose`, `invalid_owner` | Not a JSON object; label not plain text of 80 characters or fewer; TTL not a positive integer; `purpose` present and not `"browser"`; `owner` missing on a browser sign-in, or not one email address of 254 characters or fewer in printable ASCII with exactly one `@` and no `<` or `>`. |
| `405`, `415` | | Not a POST; not JSON. |

Rules the machine enforces: the signature is checked first, in constant time;
the timestamp within ±300 s; each nonce refused for 10 minutes; `ttlSeconds`
defaults to 300 and is capped at 600; nothing about the request (headers, body
or code) is logged. Nonces live in memory, so a restart forgets them; a
captured request is still bounded by its five-minute timestamp window and TLS.

## Health: the Admin's signed read

`GET https://<app>.fly.dev/api/cloud/health?after=<cursor>`, signed like
pairing, with `canonical`

```text
v1\n<timestamp>\n<nonce>\nGET\n/api/cloud/health?after=<cursor>\n<base64url SHA-256 of the empty body>
```

The path and query are signed exactly as sent (`cloudRequestSignature` in
`server/cloud-home.ts`; the same function signs pairing, with `POST` and
`/api/cloud/pairing`). The Admin polls each Ready home every 5 minutes and
passes the `cursor` of its last answer, so it gets only what changed. A
cursor from another boot, or none (`after=0`), reads everything since this
boot. Answered before the session gate, with its own nonces: a bad health
signature never counts toward the pairing lockout. `401` (`invalid_signature`,
`stale_request`, `replayed_request`), `503` (`busy`) and `405` as for pairing.

`200` (`server/cloud-health.ts`, at most 64 KB; incidents that do not fit
wait for the next read, `truncated: true`):

```json
{
  "v": 1, "version": "0.1.110", "image": "registry.fly.io/…@sha256:…", "bootedAt": 1790000000000, "at": 1790000300000,
  "cursor": "1790000000000.12", "truncated": false,
  "incidents": [{ "kind": "turn", "code": "rpc_error", "engine": "codex", "count": 3, "firstAt": 1790000100000, "lastAt": 1790000290000,
    "botId": "<uuid>", "threadId": "<uuid>", "seq": 12 }],
  "turns": { "started15m": 6, "failed15m": 3, "started24h": 40, "failed24h": 5, "boot": 52 },
  "routines": [{ "routineId": "<uuid>", "status": "failed", "at": 1790000200000, "consecutiveFailures": 2 }],
  "schedule": { "v": 1, "seq": 4182, "unreadable": false, "nextDueAt": 1790086400000, "oldestUnconfirmed": null,
    "lastConfirmed": { "dueAt": 1790000000000, "startedAt": 1790000001250, "state": "ran" },
    "due": { "boot": { "ran": 1, "failed": 0, "missed": 0, "late": 0, "retried": 0 },
             "day":  { "ran": 1, "failed": 0, "missed": 0, "late": 0, "retried": 0 } }, "slowStops": 0 },
  "engines": [{ "kind": "codex", "used": true, "available": true, "authenticated": false, "version": "0.130.0" }],
  "connectors": { "checkedAt": 1790000000000, "failed": false, "items": [{ "slug": "gmail", "connected": false }] },
  "browser": { "available": true, "installing": false, "interrupted": 0 },
  "system": { "totalBytes": 4294967296, "availableBytes": 2147483648, "rssBytes": 314572800, "load1": 0.4, "cpus": 2,
    "disk": { "totalBytes": 10737418240, "freeBytes": 8589934592 }, "eventLogWritable": true },
  "firstHour": { "startedAt": 1790000000000, "apps": ["gmail"], "look": "delivered",
    "ms": { "seen": 41000, "firstMessage": 52000, "offered": 61000, "firstApp": 118000, "firstLook": 171000, "briefOn": 172000, "phoneOffered": 172000 } },
  "value": { "sorted": 40, "drafted": 6, "prepped": 4, "routines": 0, "minutes": 110 },
  "room": { "waits": 3, "waitMs": 360000, "stopped": 1, "killed": 1, "stallMinutes": 2,
    "boot": { "waits": 5, "stopped": 1, "killed": 1, "stallMinutes": 4 } },
  "speed": { "windowS": 300, "steal": 1.2, "psi": { "cpu": 3.4, "memory": 0, "io": 0.8 }, "bootMs": 5400, "wakeMs": null,
    "turnStarts": [12, 3, 1, 0, 0, 0], "loop": { "n": 2, "boot": 1, "worstMs": 1800 } },
  "clock": { "v": 1, "errorMs": 21660000, "measuredAt": 1790021660000 },
  "dataFormat": { "marker": 2, "reads": 2, "writes": 2 },
  "signIns": { "attempts": 3, "open": 0,
    "engines": [{ "kind": "claudeAgent", "attempts": 3, "completed": 0, "last": { "outcome": "interrupted", "at": 1790000780000 } }],
    "recent": [{ "kind": "claudeAgent", "method": "paste-code", "outcome": "wrong_code", "at": 1790000420000 },
               { "kind": "claudeAgent", "method": "paste-code", "outcome": "interrupted", "at": 1790000780000 }] }
}
```

**`signIns`** is the home's engine sign-ins (`server/sign-in-trace.ts`, kept
in `sign-in-trace.json` so a stop can't wipe it): `attempts` since the first
one (each press of an engine's sign-in), how many are `open` now, per engine
kind its attempts, completed ones and the last event, and the last 10 events
(`started`, or an outcome). An outcome is a fixed code
(`shared/sign-in-outcome.ts`): `completed`, `wrong_code` (a pasted code that
is not a code; the sign-in stays open), `refused` (the provider refused it),
`expired`, `cancelled`, `exited` (the engine's login command ended),
`interrupted` (the server stopped or restarted under it, which the next boot
records, or the engine's settings changed), `not_installed`, `timed_out` or
`failed`. `method` is the provider card's (`paste-code`, `device-code`,
`browser-pkce`, `browser`, `callback-url`). Never a code, link, account,
session or flow. Each event is also one log line, such as `sign-in:
claudeAgent paste-code wrong_code after 1m 12s`. Left out when it can't be
read; older homes don't send it, and an Admin that doesn't know it drops it.
The sign-in status the screen polls (`GET /api/instances/<id>/auth/status`)
carries the same code as `reason` on a finished sign-in, and an error from
`auth/start`, `auth/complete` or `auth/cancel` carries it as `reason` where
known: a flow the server's stop cut short reads `{"phase":"failed",
"reason":"interrupted"}`.

**`clock`** is the home's clock as it last measured it ("The home's clock"
below): `errorMs` how far it is behind the true time (negative: ahead), and
`measuredAt` when, in true time; both `null` when nothing measured it in the
last 10 minutes. Older homes don't send it.

**`dataFormat`** is the data folder's format (`data-format.json`, from
`server/data-format.ts`): `marker`, the format the folder is in (1 when it has
no marker, `null` when the marker can't be read), beside the formats this
version `reads` and `writes`. The Admin uses it to keep a Cloud off any image
that can't read its data. Older homes don't send it, and an Admin that
doesn't know it drops it.

**`speed`** says how fast the machine is for this home (`server/cloud-speed.ts`),
read from `/proc` when the report is built, with no timer or sampler of its
own. `windowS` is how many seconds the CPU figures cover: since the previous
read at least a minute before (a read sooner, such as the next page of the
same poll, repeats the last figures), or since the process started. `steal`
is the percent of all CPU time in that window the hypervisor ran something
else on this machine's CPUs (`/proc/stat`). `psi` is the percent of the window
in which some task waited for CPU, memory or disk (the kernel's pressure
`some` line, the home's own cgroup's in a container, else the machine's).
Each is `null` where the kernel doesn't expose it, and for a window whose
counter went down. `bootMs` is this process's start to its server listening;
`wakeMs`, on a boot that woke the home from a sleep it was stopped for with
a request waiting, the time from the machine's start (the process's, in a
container on a long-running server) to that request reaching the server.
Fly's own start before that, and a resume from a suspend, are not in it.
`turnStarts` counts people's messages since boot by how long each waited
from being stored to its engine's turn starting: up to 0.5, 1, 2, 5 and 15
seconds, and longer. A message sent while its thread runs a turn, a bot's, a
routine's and a steer are not counted. `loop` is the event loop's stalls
(`server/perf/loop-stalls.ts`, read from the recorder's own minutes, nothing
measured for it): `n`, delays of a second or more since this process started
(finished minutes; it never falls); `boot`, how many of those `n` came while
the server was starting, until 30 s after it listened (older homes don't
send it); and `worstMs`, the longest delay in the
last 15 minutes and the minute under way, so one read the Admin missed still
shows; a sleep or pause is not a stall; `null` where no recorder runs. Older
homes don't send `speed`: the Admin reads that as unknown, never as zero.

**`room`** is the last day's memory pressure where the home watches it (a Cloud
home on Linux, `server/engine-memory.ts`), else `null`: how many tasks had to
wait for memory and how long they waited in all (a wait still going counts its
time so far), how many turns were stopped for memory (`stopped`), how many
processes the kernel stopped (`killed`), and in how many minutes the machine
stalled on memory. Counted in memory since boot, so a restart starts them
again. `boot` is the same counts (no wait time) since this process started:
they never fall, so the Admin keeps each hour's increase (its Cloud history),
which the rolling day can't give.

**`firstHour`** is there on a personal Cloud that began with its first hour
(`server/host/first-hour.ts`), else `null`: `startedAt` is the first boot,
and each milestone in `ms` is how long after it that step happened, present
once it has: the person first opened the app (`seen`), wrote (`firstMessage`),
was offered Gmail and Google Calendar (`offered`), connected one (`firstApp`)
or set the offer aside (`declined`), got the first look (`firstLook`), was
told the 8:00 morning brief is on (`briefOn`), was offered the phone
(`phoneOffered`), paired it (`phonePaired`), and got the day-two recap
(`recap`). `apps` names the apps connected when the first look began (whether or not it
ran), and `look` says whether
it was `delivered`, `failed`, or left to the person's own task (`own-task`).
**`value`** is on any personal Cloud: what its Chief really did, counted when
it happened (`server/host/value-ledger.ts`): emails sorted, reply drafts
written, meetings prepared, routine results posted since the first hour
began, and the minutes that adds up to at 1, 5, 10 and 3 minutes each.

**Incidents** come from one tap on the store: every failed-turn row
(`shared/failed-turn.ts`, the only way a server writes one) is counted in a
bucket by `kind` (`place` when the row names a place, else `turn`), `code`
and `engine`, with counts since boot, first and last time, the last bot and
thread ids, and a sequence number the cursor follows; at most 200 buckets,
the one quiet longest dropped first. The code is the first that applies: the
place's state (`shared/place-view.ts`); a cause the server words itself
(`stalled`, `restart`, `could_not_start`, `incident_undelivered`,
`approval_undelivered`, `event_log`); an engine that did not start, by why,
instead of the provider-looking code its words would get (`server_error`,
`rpc_error`, `spawn_error`): `start_overloaded` (the Cloud too busy to start
it: the plain line `chat.notice.cloudBusyStart` or `cloudOutOfCpu`, or no room
for another process), `start_not_installed` (its CLI missing), `start_provider`
(the engine's or its provider's own transient refusal of the start, noted by
the ACP start for its thread, `server/engine-start-failures.ts`); a sign-in
refused at the start keeps `auth`/`auth_required`, which the Admin's
engine-auth alert reads; the trial credit's refusal
(`trial_used_up`, …); the turn's stop reason when it says more than "failed"
(`auth_required`, `shutdown_timeout`, `provider_safety`, `update_required`,
`spawn_error`, `quota`, `tool_error`: a tool call that failed or wasn't allowed); the cause's class (`server/drivers/retry.ts`:
`auth`, `quota`, `rate_limited`, …); the generic stop reason (`rpc_error`);
else `unknown`. A turn that ends in `shutdown_timeout`, `auth_required`,
`update_required`, `spawn_error` or `rpc_error` without a failed row of its own
counts once too. `turns` counts turns started and failed rows per minute,
and `boot` the turns started since boot (it never falls);
`routines` gives, for each routine that is on and each outside trigger, its last
outcome and its failures in a row, counted from the saved run rows at every read,
so a restart does not start the count again. A row that only counts occurrences
skipped while the routine was at work is not a result and is left out.

**`schedule`** says what is due on this home, what has not started and what
last did (`server/routine-schedule-report.ts`), worked out from the occurrence
ledger (docs/routine-schedules.md) each time the report is read, on every page
of a truncated one too. It is about scheduled occurrences only: one firing of a
routine that is on and runs by the clock. Runs a person, a start-up, a webhook
or a connected-app event started are not in it, and neither are routines with
checks, which make no run when nothing is new. Times are this home's clock in
epoch milliseconds; counters run from 0 to 1e9.

| Field | Meaning |
| --- | --- |
| `v` | `1` |
| `seq` | Goes up by at least 1 with every change to this section other than the day's window moving: a row made, started, finished or closed, a routine added, changed, turned on or off or deleted, `unreadable` changing. It is saved with the ledger, so a restart never lowers it; a lower value means the schedule was restored from a backup. Renewing a run's lease does not raise it |
| `unreadable` | The saved routines cannot be read, so nothing runs; or the ledger cannot be written, so runs start without it and this section cannot say what is due. The next three fields are then `null` |
| `nextDueAt` | The earliest scheduled-for time among occurrences that have no run row yet, over routines whose bot takes runs now; `null` when nothing is scheduled. It may be past |
| `oldestUnconfirmed` | The due occurrence with the earliest scheduled-for time of which no attempt has started: `{ dueAt, state, since }`, with `state` `due` (no run row yet; `since` is `dueAt`) or `queued` (a row waits to start; `since` is when it was made). `null` when every due occurrence is decided. A routine whose bot is paused counts here too |
| `lastConfirmed` | The decided occurrence with the latest scheduled-for time: `{ dueAt, startedAt, state }`. `state` is `running` (started and not finished: waiting on a person, or for its retry, included), `ran`, `failed`, `missed` or `skipped`; `startedAt` is when its first attempt started, `null` for `missed` and `skipped`. A record that counts several occurrences stands at the last of them |
| `due.boot`, `due.day` | `{ ran, failed, missed, late, retried }` since this process started, and over the last 24 hours from the saved ledger: occurrences that finished well; that finished failed (a run someone stopped after it started counts here); that were closed without starting (`missed` and `skipped` together, each occurrence a record counts); whose first attempt started more than 5 minutes after its time; and starts after the first. Occurrences passed over only because the scheduler was held up starting another run are not counted as missed |
| `slowStops` | Since boot, the times stopping a turn took the scheduler longer than 10 seconds and it went on without waiting |

What a reader may rely on: an occurrence that is due and has not started
shows in `oldestUnconfirmed` at or before its time; a past `nextDueAt` always
comes with it; the report right after an occurrence's first start names it in
`lastConfirmed` (the start is written to the ledger before the turn begins, unless the ledger cannot be written),
unless one due later is already decided; and after a boot an overdue
occurrence shows as `due` or `queued` until the scheduler starts it or closes
it as missed, never moved past in silence. Two gaps are known: a routine that
also runs at start-up and is found more than 12 hours late runs its start-up
run in place of the missed occurrence, which gets no record; and occurrences
that fall while a routine is held (its owner left) are not recorded, because a
held routine is off.

**`storage`** says what fills the volume (`server/perf/disk-usage.ts`), from
the last full pass of a slow walk over HOME (the volume) and the data folder
inside it. It sits beside `perf` with its own budget of 4 KB, and the field is
left out where nothing is measured or its read fails; the health read never
starts a walk.

```json
"storage": { "v": 1, "at": 1790000000000, "ageS": 300, "tookS": 1500, "running": false, "progress": null,
  "volume": { "totalBytes": 84000000000, "freeBytes": 3400000000, "usedBytes": 80600000000 },
  "walkedBytes": 80100000000, "unwalkedBytes": 500000000,
  "categories": [{ "name": "engine_state", "class": "precious", "bytes": 41000000000, "files": 210000 },
    { "name": "bot_files", "class": "work", "bytes": 22000000000, "files": 90000 }],
  "bots": [{ "id": "<uuid>", "bytes": 20000000000, "files": 80000 }], "botsRest": { "bytes": 2000000000, "files": 10000, "count": 3 },
  "other": { "named": [{ "name": "lost+found", "bytes": 16384, "files": 0 }], "unlisted": { "bytes": 1200000, "files": 40, "entries": 2 } },
  "skipped": { "unreadable": 0, "otherDevice": 0, "tooDeep": 0, "vanished": 12, "links": 340 },
  "linksCapped": false, "linksUncheckedBytes": 0, "resumes": 1, "failed": false }
```

- **Categories** are fixed names, each with its class (`server/perf/disk-categories.ts`):
  `precious` (only this home holds it: `conversations`, `settings`,
  `engine_state`, `browser_profiles`), `work` (what bots and people made or
  may still read: `bot_files`, `attachments`, `synced`, `backups`, `trash`,
  `logs`, `other`) or `rebuildable` (made again when missing:
  `browser_cache`, `browser_engines`, `engine_clis`, `packages`, `caches`,
  `temp`). Only a name the code lists is ever rebuildable; anything unknown
  is `other`. A `node_modules` folder inside a bot's or person's folder
  counts as `packages`. Bytes are allocated blocks, so a sparse file counts
  what it takes on disk.
- **Hard links** count once, checked by inode for up to 500,000 linked
  files. Past that, `linksCapped` is true and `linksUncheckedBytes` is the
  most that may be counted twice.
- **`bots`** are the ten bots with the most bytes in `workspaces/`,
  `task-workspaces/` and `bots/`, by id, and only bots the store knows. Every
  other bot folder is summed in `botsRest`.
- **`other`** names a first-level folder only from a fixed list of names our
  code or the filesystem makes (`lost+found` and a few shell history files).
  Anything else is summed in `unlisted` with no name, so a person's folder
  name never leaves the home.
- **`unwalkedBytes`** is the space the volume reports used minus what the
  walk counted. It is positive for what the walk cannot see, such as deleted
  files a process still holds open and filesystem metadata. It is negative
  when the walk counted too much, which only happens past the hard-link check
  or in a pass resumed after a restart (`resumes`).
- **The cost.** A pass reads names and sizes only (lstat): it never opens a
  file, never follows a link and never leaves the volume's filesystem. Each
  tick, every 2 seconds, reads at most 2,000 entries or 25 ms. No tick starts
  while a turn runs, and a tick stops at its next entry once one starts.
  `progress.waitedS` is how long the current pass has waited for turns, so a
  home that is never idle shows as one whose pass does not finish. The first
  pass starts 2 minutes after boot, and the next one 6 hours after each pass
  ends. The last pass is kept in the data folder's
  `cache/storage-report.json`, and the pass under way in
  `cache/storage-progress.json`, saved at most once a minute between two
  folders of the top four levels. Backups leave both out. Neither is read
  back when it is over 1 MB, and every count read back is checked to be
  10 PB at most. A home that sleeps
  by stopping keeps its report and picks the pass up where it left off.
  Node has no per-call I/O priority, and lowering the server's own priority
  would slow everything else, so the budget is the only throttle.

The owner's own session can read the same report at
`GET /api/diagnostics/storage` (admin scope; `{ "storage": null }` on
anything but a Cloud home).

**What it never carries:** a failure's words, a bot's name, a thread's title,
a prompt, a URL, an email address, a token, or an engine's account
(`ProviderSnapshot.account`). Only fixed codes, counts, times, versions, engine
kinds, random ids, connector slugs, booleans and machine numbers. Connected
apps are looked up in the background at most every 30 minutes, so a slow
provider never holds the answer. `connectors.items` lists only apps the
person set up: connected now, or connected once and since expired or failed.
An app never connected is not listed. Cloud computers are not listed: through
the Admin's Boat relay that would count as using an included service and hold back
updates; a cloud computer that fails a turn arrives as its place's code
(`cc-unavailable`, `cc-no-start`, `cc-provider`, …).

A home from before this answers `404`; the Admin then reads `/api/health`
and shows its health as Unknown.

## The home's clock

A home its provider suspended and resumed is meant to get its clock set on
resume; once in a while it isn't, and both its wall clock and its monotonic
clock stopped while it was suspended, so the home can't tell by itself (Nov
2026: one home ran 6 h behind for 8+ hours, another 40 minutes behind for
10.5 hours; the Admin's signed reads were all `stale_request`, and routines
ran late). Measured on the provider's smallest machine (Nov 26 2026): its own
init holds the host's PTP clock and puts the guest's clock right within about
2.5 s of any change, and resumes after 5, 20 and 60 minutes came back right; a
home that stays behind is one whose init stopped keeping its clock, and a
restart fixes it. The Admin also sets such a clock from outside. `server/cloud-clock.ts`:

- **What starts a look.** A signed request from the Admin with a valid
  signature whose timestamp is 30 s or more from the home's clock, any wake
  (`server/cloud-power.ts`: a resume it noticed, a boot from sleep, the clock
  set forward), and the supervisor's own look every 10 minutes at one host. A
  request's timestamp is never taken as the time.
- **What it trusts.** The `Date` header of a fresh `HEAD /` to the home's
  Admin, the account service and a phone relay. An answer slower than 4 s or
  with an `Age` header is dropped. The largest group of two or more answers
  within 3 s of each other gives the time, and it must hold the Admin's own
  answer (one host with a wrong clock is outvoted; two hosts that aren't the
  Admin never move the clock); two such groups, or none, and nothing is
  measured. An error over 14 days (longer than any suspend) is not believed:
  nothing is set or let through on it. At most one look a minute. A clock
  20 to 34 days behind can't measure at all: the hosts' certificates aren't
  valid yet for it.
- **Who sets it.** Only the root supervisor (`server/cloud-clock-keeper.ts`),
  which measures again by itself and then runs `date -u -s`, forward only, for
  an error of 30 s or more. The true time is anchored on the monotonic clock as
  its measurement starts, and it steps only if the wall clock is still 30 s or
  more behind at that moment (the platform may set it right meanwhile). The server writes a payload-free `check` line to
  it on an inherited pipe (`OMB_CLOUD_CLOCK_FD`); whatever is written there
  can make it look at most once a minute, never pick a time. It needs
  CAP_SYS_TIME: a home that runs as its own VM has it; a Docker container
  doesn't (those never suspend), so there it only logs and measures. It logs
  the clock source, a PTP clock and CAP_SYS_TIME at start.
- **The Admin's reads meanwhile.** While a measurement in the last 10 minutes
  says the clock is 30 s or more off, every signed request must fit the
  measured true time (a request signed hours ago that only fits the wrong
  clock is refused), and the health, power and diagnose reads (`GET` only)
  pass on that alone. Pairing, the sleep request and every other signed request still need
  the home's own clock. Nonces expire on the monotonic clock, so a step never
  forgets one early.
- **The home's own calls to the Admin.** Phone notifications, the wake
  notice, Pages, Slack, the team's rules and roster, and bug report status are
  signed with the measured true time while a measurement says the clock is
  30 s or more off (`cloudSignedTimestamp`), so they still pass the Admin's
  check before the clock is set. The wake notice waits for the measurement
  the wake starts.
- **What a step forward does.** Node's timers run on the monotonic clock and
  carry on. The power loop sees a jump and runs its wake handling (the Admin
  hears the home woke). Due routines run within a minute (`server/due-timer.ts`),
  each once: its newest occurrence, the ones before closed on one counted row
  (`server/routine-catch-up.ts`). A running turn's watchdog takes a jump for a
  suspend, and the unattended-turn limit counts on the monotonic clock, so no
  turn is stopped for the hours skipped. What was written while the clock was
  behind keeps its times.

## Sleeping homes: the power read and the sleep handshake

A plan may let its home **sleep when idle**: the Admin suspends the machine
(Fly keeps its memory, and the first request wakes it in under a second;
measured 0.72 s) or, when Fly can't suspend it, stops it (about 20 s to wake).
The home never stops itself. On every plan that doesn't sleep the Admin never
calls these routes, and nothing below changes how a home behaves.

Waking a suspended machine moves the wall clock on, and its pending timers keep
the awake time they had left (measured on Fly: a 120 s timer suspended for 4
minutes at 30 s fired 120 s of awake time after boot, not at resume). So never
judge a pending timer by a wall-clock time stored when it was set.

**What idle means (`server/cloud-power.ts`).** All of:

- no turn running (bots, rooms, delegated work), no routine run queued to start
  now or running (one waiting on a person doesn't count: their answer wakes
  the home), no work one bot handed another still moving on by itself (an
  assignment queued, running or due to resume its requester, or a report to
  send; one parked on a person's answer doesn't count), no look or writing for
  Suggestions from your bots under way, no Live call, no cloud
  computer on or starting (its idle timer
  lives in this process), no maintenance (backup or restore, Move to Cloud, an
  engine or browser install, a provider sign-in until it finishes, fails, is
  cancelled or reaches its own expiry, at most 15 minutes for every engine) and no
  request in progress;
- nobody used the home for 10 minutes (the Admin may ask for another window).
  A use is an authenticated request, except the event stream, `/api/health`,
  `/api/sync/…`, `/api/shared-computers/…` and requests the page marks
  `x-omb-background: 1` (its own polls). A request with no mark counts, so an
  older client can only keep a home awake, never let it sleep under someone;
- work ended 2 minutes ago, the home has been awake 2 minutes, and the next
  scheduled run is at least 5 minutes away.

**`GET /api/cloud/power[?idleMinutes=N]`**, signed like the health read
(`v1\n<timestamp>\n<nonce>\nGET\n<path and query>\n<hash of the empty body>`),
its own nonces. `200`:

```json
{ "v": 1, "at": 1792355000000, "bootedAt": 1792350000000, "wokeAt": 1792354000000,
  "idle": false, "busy": ["recent-activity"], "lastActivityAt": 1792354900000, "lastWorkAt": null,
  "nextDueAt": 1792358600000, "sleeping": false, "wokeBy": { "by": "events", "background": true } }
```

`busy` holds fixed codes only: `turn`, `run`, `handoff`, `live-call`,
`computer`, `maintenance`, `recent-activity`, `recent-work`, `just-woke`,
`due-soon`. A Team Cloud answers like any other home: its plan decides whether
the Admin ever asks.
`nextDueAt` is the earliest enabled routine's next run or queued run's retry,
or, while a bot waits for something (`wait_until`), 30 minutes on, so its
checks go on that often, or, with Suggestions from your bots on, the next look or
urgent alert, at most once a day: the Admin starts a sleeping home a minute before it
(3 minutes for one stopped to sleep, which boots). `wokeAt` is the boot, or
the last resume (noticed as a jump of the clock, by the tick or by a request).
`wokeBy` (additive) is the first request after that, if one came within 30 s:
its kind as a fixed code by path alone (`events` the page's stream, `version`
the desktop's version check, `sync`, `lending`, `phone`, `presence`, `session`,
`pair`, `admin`, `health`, `webhook`, `sign-in`, `api`, `page`) and whether it
was a background one; `null` otherwise. A health check that reached the edge
by address rather than by the home's name (Fly's own machine check, which the
edge marks for the server and no client can) is never taken for it. The Admin
counts it for a wake by Fly's proxy, to tell which app reaches a sleeping home.

**`POST /api/cloud/machines/woke`** on the Admin (additive, sent by the home,
signed with its machine secret over `{"v":1,"wokeAt":<ms>}`, as
`omb-power-woke-v1\n<machine id>\n<timestamp>\n<nonce>\n<hash of the body>`;
sent at each wake (a resume, or a boot from a sleep it was stopped for), never
retried; an Admin without it answers `404` and nothing changes). It says the
home is awake now, so the Admin can move `cloud.power` on at the desktops' next
session read instead of at its next power read. The lent computers also get a
grace window: for about 90 s after a wake, a bot's `shared_computer` call and
`list_shared_computers` wait for a computer lent to this home instead of
failing at once (`server/shared-computers.ts`).

**`POST /api/cloud/power/sleep`**, signed over its JSON body
`{"v":1,"idleMinutes":10}`. `409 {"ok":false,"busy":[…]}` while not idle;
`200 {"ok":true,"nextDueAt":…}` once the home agreed. From then on, until a
resume, someone's use, or 120 s (a sleep the Admin never carried out):

- the event stream gets `{"kind":"power","state":"sleeping"}`. The page closes
  its stream, stops its polls, shows "My Cloud is asleep" and stays quiet until
  the person clicks, types or focuses it, which wakes the home
  (`src/lib/cloud-power.ts`): Fly wakes a machine for **any** inbound request,
  so a page that kept polling would keep it awake. The frame is live only: a
  stream that resumes from before it never gets it again. The wake is one
  ordinary request (`GET /api/auth/session`), so it also ends a sleep the
  Admin has not carried out yet. A page that is hidden (a background tab, a
  minimized window) sends no background request at all, frame or not: each
  waits until the page shows again, one per path (`src/state/api.ts`), so a
  hidden tab whose stream dropped (the laptop slept) can't wake a sleeping home
  every minute;
- held `GET /api/sync/changes` and `POST /api/shared-computers/<id>/poll`
  answer `503 {"error":"asleep"}` with `x-omb-cloud-power: asleep`, and new
  ones get the same, so the desktop's Files sync and lending pause instead of
  waking it;
- `cloud-sleep.json` in the data folder marks the sleep. A boot that finds it
  (the machine was stopped, not suspended) is a wake, not a startup: "run on
  startup" routines don't fire. Any other boot removes nothing and runs them as
  before.

**The edge on a cold wake.** `OMB_CLOUD_EDGE_HOLD` (whole seconds, at most
120, such as `30s`; unset: `0s`, today's edge) makes Caddy hold a request while
the server starts instead of answering 502, so a webhook or the app's first
request after a stop is answered late rather than refused; Caddy dials the
server again every 50 ms, so a held request reaches it within 50 ms of its
listening. The Admin sets it only for a plan that sleeps.

## Routines wait while the owner has left

A Cloud home pauses its routines by itself when its owner has left
(`server/host/routine-holds-host.ts`, `server/routine-holds.ts`), so nothing
runs on an AI or a plan nobody uses any more, fails, and messages a person who
left:

- **No AI of theirs.** The person had an AI of their own signed in here, and
  none of theirs can run now (signed out in Settings, a key removed, a sign-in
  that lapsed). An engine whose sign-in can't be read yet counts as one that
  might.
- **Every connection removed.** The owner removed their last MCP server or
  connected app and none is left. An app list that can't be read changes
  nothing. Adding or connecting one, or one found connected again (read at
  most every 15 minutes while none was), ends it.
- **The plan was cancelled**, as the Admin says with the signed request below.

A cause that begins turns every routine that is on off, stamped with it
(`heldFor`, shown under the routine as "Paused because …"), cancels their
queued runs, and writes one quiet line in the owner's Chief's chat; nothing
else is sent. Once no cause holds a routine it turns back on from now, without
the runs it skipped (a one-time run whose time passed stays over). Turning a
routine on or off by hand clears its stamp, so the person's choice wins. What
was last read is kept in `routine-holds.json` and the causes holding routines
in `routines.json` (`holds`), so a restart neither pauses nor frees anything
before the engines are read again.

**`POST /api/cloud/plan`**, signed over its JSON body like the sleep request:
`{"v":1,"cancelled":true}` when the customer cancels, `{"v":1,"cancelled":false}`
when renewal is back on, and `{"v":1,"tier":"starter"}` for which plan this Cloud
is on now (either or both). Beside a `tier`, `"trial":true|false` says whether its free trial runs; left out, the home
doesn't know, and one that is not a boolean is passed over. `200 {"ok":true}`; `400 {"error":"invalid_plan"}`
without one of them, or with a malformed one. The tier is kept across restarts
(`server/host/cloud-plan-tier.ts`) and counts at once; a home that was never told
is not Starter. Bot API uses it, and so does the browser's upgrade card. The Admin sends `tier` and `trial`; it does not send
`cancelled` yet.
The same message may carry `limits`, alone or with the others: the limit on
turns at once for this Cloud. Its shape, its answer and what an older home does
with it are in [cloud-turn-cap.md](cloud-turn-cap.md).

## What the desktop reads from the Admin

The desktop polls `GET /api/cloud/desktop/session` with its personal device
token (`Authorization: Bearer omc_…`). Contract version 1 adds:

```json
"cloud": { "state": "ready", "origin": "https://omb-u-1a2b3c4d5e6f.fly.dev", "pairingAvailable": true }
```

- `null` or absent when the account has no machine; the app then shows nothing new.
- `state` is `setting_up`, `ready`, `stopped`, `payment_problem` or `failed`.
  `origin` is required for `ready`. Any other state (including the retired
  `allowance_used`) is treated as no machine. Other fields, such as a retired
  `allowance`, are ignored.

Optional, additive fields the app reads when the Admin sends them (an Admin
without them works as before; a malformed one is dropped, never the machine):

- `cloud.formerOrigins: string[]`, and the same beside each `clouds[].origin`
  and each `teams[].machine.origin`: the addresses that Cloud answered at
  before it moved to another provider (`electron/cloud-home.mjs`
  `parseFormerOrigins`; each a valid `https://` origin, never its `origin`
  now; anything else is left out). The desktop knows My Cloud again by them
  and by its id in `clouds[]`, so a computer whose bots moved to it follows it
  to its new address instead of reading the move as My Cloud ending; see
  [This computer's bots move to your Cloud](#this-computers-bots-move-to-your-cloud).
- `cloud.setup: {step, slow}` while `setting_up` (`step` is `reserving`,
  `storage`, `starting` or `checking`): the app shows the same four steps as
  the Cloud page, and says when setup is slow.
- `cloud.retryAt` (ms) when `failed`: the time of the next automatic try.
- `cloud.unreachable: {cause, since}` while `ready`: the Admin's health checks
  can't reach the Cloud. `cause` is `host` (the server it runs on is being
  restarted by the hosting provider; it comes back by itself) or `no_answer`
  (it missed three checks in a row); `since` (ms) is its first missed check.
  While it is there, Settings says why in place of "My Cloud is ready" and
  hides Open My Cloud, the Cloud link opens nothing, and a connection that fails
  says the same sentence (read from the session again just after the failure)
  instead of "Cloud request failed".
- `cloud.disk: {gb, maxGb}`: the volume now and the most the plan lets it grow
  to. Only with it does a copy to the Cloud count on a larger disk (and ask the
  Admin to grow it, below). Without it the app assumes nothing: a copy is measured
  against the Cloud's free space today, and one larger than the Cloud's whole
  disk says "tell us and we'll make room", never "remove files" or "try again".
  The Admin should send it together with `POST /api/cloud/desktop/disk`.
- `cloud.purchase: {state: "confirming" | "held", plan, paidAt}`: a payment
  received but not yet linked to this account. While it is there, the app shows
  "payment received" and offers nothing to buy. It never activates anything.
- `cloud.trial: {state, tier, endsAt, amount, chargeAt, holdUntil, deleteAt, keep, switchTo?, personalAmount?}`:
  a free trial on this account's Cloud (`electron/cloud-home.mjs`
  `parseCloudTrial`). `state` is `active`, `ending` (renewal off, or cancelled),
  `processing` (the first charge is being taken), `late` or `ended`; `endsAt`
  is when the first charge is due, `amount` that charge before tax in US cents,
  `deleteAt` when the Cloud's files are deleted if nobody subscribes, and
  `keep` what keeps the Cloud on the Cloud page: `portal` (turn renewal back
  on; for `ending`, renewal is off), `checkout` (subscribe again once ended),
  or `none` (nothing: renewing, or, for `ending`, cancelled outright).
  `switchTo: {tier, amount}` is the plan this trial can switch to from its
  Plan page and that plan's price before tax in US cents, sent only while a
  switch is the way down (`{tier: "starter", amount: 1500}` for a Pro or Max
  trial), so the way down reads the same on every page of the app. `tier` is
  one the app knows by name (`starter`, `personal`, `pro`, `max`) and `amount`
  a whole, positive number of cents; anything else drops `switchTo`.
  `personalAmount` is Personal's price in US cents, the only way down an older
  Admin names: with no `switchTo`, the app reads it as `switchTo: {tier:
  "personal", amount}`. An Admin that still sells Personal sends both. With
  neither, the trial says nothing about switching. An unknown state is no
  trial; a malformed date or amount is left out. It is display only: the
  entitlement still decides everything.
- `cloud.credit: {grantedUsd, remainingUsd, state}`: the trial's Claude
  credit (`active` or `used_up`), shown in Settings here and on the Cloud.
- `clouds[]` (top level): every Cloud the person can open. The app reads the
  plan's renewal from it (`electron/cloud-home.mjs`
  `parseCloudRenewal`): the account's own primary Cloud's `renewal: {trial,
  endsAt, keptDays}`, which the Admin sends only to the account that pays for
  it while its plan runs. The state carries `renewal: {trial, cancelled,
  renewsAt, endsAt, keptDays, team?}` without the Cloud's id, which stays in
  main. See [Cancel trial / Cancel plan](#cancel-trial--cancel-plan). And each
  Ready Cloud's `power` (additive, as `cloud.power`, for a plan that sleeps):
  lending to another Cloud of the person's own, the window's version check
  and the quiet updater never reach a Cloud the Admin says is asleep, and go on
  at the next session read that says it is awake (`electron/cloud-account.mjs`
  `powerOf`).
- `offer` (top level, beside `cloud`): what this account may buy now, only
  while it can (no plan, no Cloud, no payment being linked). See
  [Add a Cloud](#add-a-cloud) for its fields.

#### The free trial's notice

`lib/cloud-plan.ts` `cloudTrialView` is the one place that words a trial, for
the notice and for Settings (here and on My Cloud), with the same facts as the
Cloud page. Each state has one message and at most one next step, which opens
the Cloud page (`openDashboard`): **Manage subscription** (active, with the
date, the price after it and how to cancel; in its last two days, while the
Admin names a cheaper plan to switch to, also how to step down to it, with
its price, and nothing about switching when it names none), **Subscribe to keep it** (ending with renewal off, `keep`
`portal`, or ended: when My Cloud stops and when its files are deleted),
**Check payment status** (late), or nothing to do (processing; a trial
cancelled outright, `ending` with any other `keep`, which offers nothing to
buy until it has ended, because a new checkout would stop the running
Cloud).

Main decides when a notice is due and remembers it was shown
(`electron/cloud-trial-notice.mjs`, a small file in the app's data folder
holding only today's hashed keys), so it shows at most once a day per state,
on whichever page shows it first: an active trial only in its last two days,
a processing payment only after an hour (most cards settle at once), and
ending, late or ended whenever the Admin says. The page says it showed one
with `cloud-plan:notice-seen`, which names nothing. It is an entry in the
notice queue (below), on this computer's page and on My Cloud's own page.

#### Cancel trial / Cancel plan

Customers couldn't find how to cancel: the plan card only said **Manage in
your browser**. Now, while the session's `renewal` says this account pays for a
plan that runs, the plan card in Settings (Usage & billing → Plan in Simple
mode, MausBot Cloud in Advanced) and on the Cloud's own page in home mode
(`CloudPlanOnCloud`) shows **Cancel trial** during a free trial and **Cancel
plan** otherwise (`src/components/CloudCancelPlan.tsx`). Someone in a team's
Cloud never sees it: the Admin sends no `renewal` for a Cloud they don't pay
for.

Its sheet asks "Before you go: what's the main reason?" with one-tap chips
(Missing a feature, Too expensive, Hard to set up, Didn't work as I expected,
Not using it right now, Something else; tap again to let one go), two optional
boxes ("What did you expect MausBot to do?", "What could we have done
better?"), "Rather talk it through? Book 30 minutes with Milind", and **Keep my
plan** and **Cancel my trial** / **Cancel my plan**. Cancelling never needs an
answer. The page sends only the survey's words: `cloudAccount.cancelPlan` on
this computer's page, `cloudPlan.cancel` on the Cloud's page (only from the
person's click there). Main checks them (`cancelSurvey`: one of the reasons,
words without one kept as `other`, each box at most 2,000 characters), sends
`POST /api/cloud/desktop/feedback` first when anything was said, given 8 s and
let go when it fails or is refused, then `POST
/api/cloud/desktop/clouds/<id>/cancel` for the Cloud the verified session
names, never one a page names. After: "Cancelled. Your trial ends on {date},
and nothing is charged." (a paid plan: "Your plan ends on {date}. You won't be
charged again."), "The Cloud stops then. Its files are kept {N} days, then
deleted." (a Team Cloud: it stops for everyone in the team), and "Changed your
mind? **Keep my plan**" (`keepPlan` / `cloudPlan.keep`, `…/keep`). A plan
already cancelled shows when it ends and **Keep my plan** in place of Cancel,
and the trial's own button then reads as the plain manage button.

An Admin from before these routes sends no `renewal`, so the card stays as it
was (**Manage in your browser**). If the routes are missing anyway (its own
404, 405 or 501, never its `not_found` for the Cloud), main opens the Cloud
page's billing (`/cloud/personal/billing`) in the browser and the sheet says
so. Deploy the Admin before the app release that uses it.

`cancel-plan-preview.html` (dev only, `pnpm dev`) shows the real cards with a
fake bridge: `?view=settings|cloud&plan=trial|paid|team&cancelled=1&admin=old&skin=midnight|daylight&lang=de`.

#### One card at a time: the notice queue

`components/AppNotices.tsx` is the one place for the What's new popup and the
cards at the bottom left. `lib/notices.ts` keeps them in one ordered list,
`NOTICES`, and the queue asks it in that order. **One notice a launch:** the
first one due shows, and it takes the launch (`launchNotice`, kept for the
window's session, so a reload is the same launch). After it, only the
product-updates question may follow in that launch; every other notice waits for
a later launch, in the list's order. A new notice is one entry in `NOTICES` and
its fact in AppNotices. So What's new and a later card never share a
launch: What's new comes first, and the card waits for a later one.

1. **What's new** (`whats-new/WhatsNewPopup`, campaign id `whats-new-2026-12`):
   one centered popup with its slides, **Next** and **Back**, its dots
   and the arrow keys, each slide with a short loop of the app itself (its
   still where motion is reduced) or a picture drawn from the app's own
   labels, once per person: a close is kept in the
   workspace record (on a Team Cloud, the person's own), in the page's storage
   and in this desktop's own record (`electron/desktop-prefs.mjs`), so every
   port the app's page is served on agrees. A close also counts as seeing the
   earlier What's new (`whats-new-2026-11c`, `whats-new-2026-11b`, `whats-new-2026-11`), the Teams
   popup and ModelGo's first sponsor card (never its card of
   `modelgo-offer-2026-12`), so nobody sees those again; a new campaign
   id shows it once more to everyone who closed them. It is the launch's notice,
   centred, on every page but a branded build's and another place's page in
   the desktop's window (a close there would count for the whole desktop,
   whose own page has slides that page lacks); a page with no slide for it
   shows nothing and keeps nothing. Never during setup (the
   welcome, the tour), before a new install's first reply, a call, a move,
   another dialog, busy work or an update being offered, and never in the
   launch MausBot's first-launch card took. In the launch a new install's
   welcome finished, it comes once the first chat has had its first reply.
   `lib/whats-new.ts` decides the slides (`whatsNewCarousel`), in this order:
   - **Your own server, no terminal needed**, on this computer's page of the
     desktop app, the only page that can set one up over SSH: what it is and
     where it lives (Settings → Devices → Add a device → Your own server, in
     the app's own labels), with a loop of the setup in either look, and
     **Add your own server**, which opens Settings → Devices at that step.
   - **ModelGo**, the sponsor's slide, for whom its corner card
     (`modelgo-offer-2026-12`) is, by the card's own rules: **Get a ModelGo
     key**, and **Add key** where this person may save one. Once the slide has
     been on screen, closing What's new counts the card seen; closed before
     it, the card still comes on a later launch.
   - **Meet the new MausBot Cloud**: on this computer's page of a desktop that
     sells the Cloud and no organization runs, for someone with no Cloud plan
     (signed out, or signed in with none).
   - **Team**: for anyone who can start a team (on the website, or in the
     app's Add a Cloud for a plan of one's own on this desktop) and a Team
     Cloud's Owner and Admins (**Invite your team**, the team's People page).
     Someone already in a team, or a Team Cloud's member, gets no Team slide.
   - **Your bots are in one list now**, last: the notice of This computer and
     My Cloud together, with its switches, where its corner notice would show
     and main calls it due and it was never drawn. Main hears that it was
     shown, which turns the default on, only once that slide is on screen;
     someone who closes What's new before it gets the corner notice on a
     later launch.

   A slide that only tells has no **Not now**; the last slide, when it only
   tells, ends with **Got it**.

   A plan slide shows only while the Admin's offer sells its plan, with that
   plan's price from the offer (the Team plan's free trial when it has one);
   where the offer isn't read, Team's listed price. Every
   button carries the slide's tag on the Cloud's funnel (`app_whats_new_pro`,
   `app_whats_new_team`): **Get Pro** opens the Add a Cloud dialog with
   `source: app_whats_new_pro`, which its checkout sends; **See the new Cloud**
   opens `https://cloud.openmausbot.com/cloud?src=app_whats_new_pro` (the plans,
   for someone without one); **Start a Team** opens
   `https://cloud.openmausbot.com/pro/buy?plan=team&src=app_whats_new_team`, the
   website's Get Team with this slide's tag (the staging Admin's site for an app
   on staging), and for someone with a plan of their own, whom that page would
   only tell to write in, the Add a Cloud dialog with `source:
   app_whats_new_team`, which opens at the Team plan while the offer sells it. The account menu's **Create a
   team** starts the same with its own tag, `app_team_menu`. A browser that won't open
   keeps the popup up and says so. Every
   button, Not now, its X, Escape (while focus is inside) and a click outside
   end it for good; until then it comes back on a later launch. It takes focus
   at the slide's title, keeps Tab inside, and gives focus back when it closes
   unless focus has moved on. `whats_new` ([docs/analytics.md](analytics.md))
   counts each slide seen and each step.
2. **The card after the update** (`CloudTrialIntro`, id `cloud-trial-intro-v1`):
   MausBot Cloud's free trial for someone signed out or with no plan who
   has used the app before this launch, only while the Admin offers a trial
   (it waits for one), and never on a desktop whose first-run welcome
   showed its MausBot Cloud step. Its numbers are the Admin's: the trial's
   days, the lowest monthly price, the Claude credit and money-back. At most
   once a calendar day, on at most three days (one for someone who closed the
   earlier Pro card), kept in browser storage and the workspace's hint record;
   any button, its X or Escape end it for good. **Start free trial** opens the
   Add a Cloud dialog, **Show me how** lights the server menu (below), **Sign
   in to your Cloud plan** (signed out) only hides it for now. Never on a
   branded build or a desktop signed in with an organization.
3. **The free trial's notice** (above), on this computer's page and on My
   Cloud's own page (its only entry there, after its engine sign-in and setup
   checklist).
4. **This computer's My Cloud card** (`CloudNotice`): a ready My Cloud for
   someone with a plan, or **Sign in again** where the sign-in ended (Not now
   kept per card).
5. **AdPlug, a partner** (`AdplugOfferCard`, id `adplug-offer-2026-12`): once
   per person, after What's new and every notice to act on, ahead of ModelGo's
   card, never in a launch another notice took. **Visit AdPlug** opens its
   tracked page, **Set up in Apps** (where this person may save) opens Apps,
   where AdPlug leads Suggested; either, Not now, its X or Escape end it for
   good. Not on a branded build or with promotional messages off.
6. **ModelGo, a sponsor** (`ModelgoOfferCard`, id `modelgo-offer-2026-12`):
   once per person, after What's new and every notice to act on, never in a
   launch another notice took. **Get a ModelGo key** opens its site, **Add
   key** (where this person may save one) opens Settings at its key; either,
   Not now, its X or Escape end it for good. Not for someone with ModelGo set
   up, a Team Cloud's members, a branded build, an organization that refuses
   ModelGo or with promotional messages off. What's new never counts it seen.
7. **Star us on GitHub**, asked once.

None of them shows over setup (the welcome flow, the tour, and on My Cloud its
engine sign-in and its setup checklist until that is done or hidden), a dialog,
Settings, the Add a Cloud dialog or its tip, busy work, or an update being
offered; no card in the corner takes focus, and each is announced once to a
screen reader.

How the app holds the answer (`electron/cloud-account.mjs`): it asks every
minute (every 15 seconds while the Cloud is set up or a payment is linked),
and an answer counts for 15 minutes, never past the plan's own `expiresAt` or
the device token's. A failed check keeps the last verified answer, so the plan,
the Cloud card and Connect never blink; after two failures in a row the
snapshot says `checking`. Only a longer outage makes it `unavailable`, and even
then the plan last verified is named (`lastPlan`, display only, kept beside the
encrypted credential as `planHint`; it activates nothing). When the device
token reaches its `expiresAt`, or the Admin itself answers `401`/`403` with
its JSON `{error: "invalid_token"}`, the app asks the person to **Sign in
again** (one step, the plan unaffected) instead of offering a plan. A `401` or
`403` page from anything in between (Cloudflare's bot check, a proxy), or any
other refusal, is a failed check like a dropped connection: it never ends the
sign-in. Nobody signed in with a paid plan, in payment trouble, with a payment
being linked, or whose state is unknown is offered a plan anywhere in the app.
What's new offers no plan to any of them; it waits while the sign-in is still
restoring or connecting.

In the Server menu, **My Cloud** goes through the same connection as
**Open My Cloud** (no pairing code to type); when it cannot, the app
opens **Settings → Plan & billing**, which says the next step. In the desktop app a
`/pair#code=` link connects without a second click; a browser still asks. On a
Cloud home the pairing page says where its connection starts (the environment
descriptor's `capabilities.cloudHome`).

On the person's own Cloud, open in the app's window, **Settings → Plan & billing**
shows the plan read only (`cloud-plan:*`: its name and whether it is active,
**Manage in your browser** and **Switch to this computer**). It is listed only
on an OMB Cloud home (`config.cloudHome`), never on another server open in the
window. Main answers it for the Cloud this account verified, or last verified
while a check is failing or the sign-in has ended (`myCloudOrigin`, the rule
the Cloud's microphone uses too), so that page says
"checking" or "sign in again on your computer" rather than an error; where the
app cannot vouch for the Cloud it only says the plan is managed in the app on
the computer.

**Open My Cloud** first asks the machine whether this app is already
signed in there (`GET <origin>/api/auth/session` with its cookie). If not, it
calls `POST /api/cloud/desktop/pairing` (same device token) and expects
`{"cloudContractVersion":1,"origin":…,"code":…,"expiresAt":…}` for the same
origin, with `expiresAt` at most ten minutes away. It then adds or selects the
**My Cloud** server entry and opens `<origin>/pair#code=<code>`, the same
pairing-link flow as Connect to another computer. The code stays in main-process
memory for that one navigation: never on disk, never in a renderer. A
malformed session summary or grant is treated as none.

### A Cloud that sleeps: what the desktop does

A plan may let My Cloud sleep when idle (the Admin suspends its machine; Fly starts it again for **any** request through
its proxy). The session's `cloud.power` (additive, only for such a plan) says `{state: "awake"|"asleep"|"waking", since,
sleeps: true}`; `cloud.state` stays `ready`. Without `cloud.power`, nothing below happens (`electron/cloud-power.mjs`).

- **Files sync and lending pause** while the session says `asleep`, and also at once when My Cloud answers a held poll
  `503` with `x-omb-cloud-power: asleep` (it does just before it sleeps). They make no request to My Cloud then, not even
  a retry, and the session is read every 15 s instead of 60 s while they wait. They resume when it says awake. Files and
  lending show "My Cloud is asleep" meanwhile.
- **Opening My Cloud while it sleeps** asks the Admin to wake it first (`POST /api/cloud/desktop/wake`), shows "Waking
  your Cloud…" after 1.5 s, and gives its sign-in check 30 s instead of 5 (a stopped machine takes about 20 s), so a slow
  wake never causes a needless new pairing.
- **Copy:** the menu and the server switcher say "Sleeps when idle" instead of "Always on" for such a Cloud; the buy sheet
  shows the line for a plan whose allowances say `sleeps`.
- **App events:** the connected-apps broker asks the Admin to wake a Cloud when it queues an event for one that isn't
  polling (`cloudflare/composio-broker`, off until `CLOUD_ADMIN_URL` and `CLOUD_GRANT_SECRET` are set).

### Usage meter: how close the plan is to its limits, and Upgrade

The session's `cloud.usage` (additive; the Admin's `server/cloud-usage.ts`) says, for an active plan whose Cloud is
ready: the plan (`tier`), when the monthly allowances start over (`resetsAt`, the first of next month UTC; `trialEndsAt`
during a free trial), each included allowance as `{kind, used, max, usedUp?}` (`computerHours` in hours, `voice` in
characters, `decisions`, `x` in calls, `research` in dollars, `storage` in GB of the most the disk grows to), and the bigger
plans the app can move to itself (`upgrades: [{tier, amount}]`, US cents a month; empty on Max, a team's plan, or while
the Admin's `OMB_CLOUD_APP_UPGRADES` is off). `electron/cloud-home.mjs` `parseCloudUsage` drops anything malformed (an
unknown kind, an allowance of nothing, a plan it doesn't know); it is display only and never grants or limits anything.
Main keeps it on the account's state, and `cloudPlanSnapshot` hands it to this computer's page and the person's own Cloud
page alike (`ogb.cloudPlan`), so the meter reads the same on both (`src/components/CloudUsageMeter.tsx`,
`src/lib/usage-meter.ts`).

- **The sidebar card**, above the person's name (not in the icon rail), only while an allowance is at 80% or more: the
  one or two fullest, used of included with a bar (amber from 80%, red at 100%), when they start over, **Upgrade to
  <next plan>**, and **See all usage** (Settings → General). **Hide for now** keeps it hidden on this computer for this
  month at this level: it comes back when one reaches 100%, and next month. Never shown in a browser, without a paid plan,
  or on a Team Cloud unless the plan whose usage it is is that team's (only the person who pays for a team sees its usage;
  its members never do).
- **Settings → General → MausBot Cloud usage**, while there is a paid plan: every allowance with its meter, when they
  start over, and Upgrade to the next plan (the others as links), "You're on the top plan" on Max, or "To change your
  team's plan, write to us" on a team's plan.
- **Upgrade, one tap and a confirm.** Upgrade asks main for a preview (`ogb.cloudPlan.upgradePreview(plan, source)`,
  only from a click, only for a plan the verified session lists), which asks the Admin
  (`POST /api/cloud/desktop/upgrade/preview`): Dodo's own numbers for this change, nothing changed. The confirm says them
  in plain words: "Max is $99 a month and starts right away. Today you pay $23.40, the difference for the rest of this
  billing month. From Nov 18 it's $99 a month, plus any tax." (a free trial: nothing today, the new price at its first
  payment). The preview's confirmation stays in main, never in a page. Only the confirm's own **Upgrade to Max**
  (`ogb.cloudPlan.upgrade(plan, source)`, which needs a click) sends `POST /api/cloud/desktop/upgrade` with it; without a
  preview of that very plan, still good (ten minutes), main sends nothing. The Admin changes the plan in Dodo (the prorated
  difference now, the billing date kept; `on_payment_failure: prevent_change`), refuses if Dodo would now charge more than
  the confirm said, and reads the plan back, so the session (read again at once) shows the new plan and allowances. Plain
  lines for what happened: on the new plan; still going through; the card was declined, nothing changed; the price
  changed, nothing charged; couldn't, nothing charged. Where the Admin can't change plans from the app (off, or an older
  Admin), Upgrade opens the Cloud page instead. Funnel source `app_usage` (the card) or `app_settings`.

### Room card: short on memory or disk, and the plan that fixes it

The session's `cloud.room` (additive, only beside `cloud.usage`; the Admin's `server/cloud-room.ts`, behind its
`OMB_CLOUD_ROOM_OFFERS`) says this Cloud is short on room, from its health report's `room` and disk: `cause` is
`{kind: "memory", waits, waitMinutes, stopped}` (the last day) or `{kind: "disk", usedGb, capGb}`, then either `plan`
(the next plan up that fixes it: `tier`, `amount` in US cents a month, `memoryMb`/`fromMemoryMb`, `diskGb`/`fromDiskGb`)
or `tip: true` on the top plan, and `id`. `electron/cloud-home.mjs` `parseCloudRoom` drops anything malformed; it is display
only.

- **Where:** the card sits where the usage meter's card is (the sidebar's foot and the phone bar, `src/components/CloudRoomCard.tsx`,
  `src/lib/room-card.ts`), never while any bot is working (never mid-turn), never beside the usage meter's card, and on a
  Team Cloud only for the team's own plan (its payer).
- **What it says:** the cause ("3 tasks waited 6 minutes for memory today."), what the plan gives and costs ("Pro has twice
  the memory. $49 a month. Today you pay only for the rest of this month."), **Upgrade** and **Not now**; on the top plan
  a tip ("run fewer bots at once and close browsers you're not using") and **Got it**.
- **Upgrade** is the usual one: the preview, then the person's confirm, with source `app_room`. After it the card offers
  **Restart now** (`ogb.cloudPlan.restartNow()`, `POST /api/cloud/desktop/resize-now`, "Takes about a minute, and stops anything
  running now"); otherwise the Cloud gets its new size the next time it's not busy.
- **Not now** (`ogb.cloudPlan.roomNotNow(id)`, `POST /api/cloud/desktop/room`) hides it here at once and the Admin offers
  nothing for two weeks. A new offer comes at most once a week. Both channels act only on the session's own Cloud, only from
  a click.

### Upgrade prompts: the card in a chat, and the popup that comes back

Two prompts say the same thing as the room card and the one-time MausBot Cloud popup, at the moment it matters and
more than once. Both are display only: every button opens a flow that already exists (the Add a Cloud dialog, or the
upgrade's preview and the person's confirmation). Their numbers are the Admin's: the next plan and its price from the
session's `usage.upgrades`, and what each plan includes from the public catalog (`GET /api/public/config`, which main
hands a page as `ogb.cloudPlan.plans()`: tier, price and allowances only; `electron/cloud-plan-ipc.mjs` `planSizes`),
falling back to the memory and disk a room offer names. An allowance with no number, or one the next plan doesn't raise,
is never worded.

**The card in a chat** (`src/components/UpgradeCard.tsx`, `src/lib/upgrade-card.ts`; rules in `UPGRADE_CARD_RULES`) sits
over the message box, never as a dialog, when the chat's latest turn met a limit:

| Kind | What the app reads | Funnel source |
| --- | --- | --- |
| `wait` | the person's own message still waiting for memory after 60 s: the wait's row, which the server marks with `tool.nameCode` `server.memory.wait` (`shared/room-wait.ts`; a plan's turns at once, `server.planTurns.wait`, has its own line and the bot limit popup), last in the chat, the thread busy and `waitingForRoom` | `upgrade_card_wait` |
| `memory` | a failed row coded `chat.notice.memoryReclaimed*` | `upgrade_card_memory` |
| `cpu` | a failed row coded `chat.notice.cloudBusyStart` or `chat.notice.cloudOutOfCpu` | `upgrade_card_cpu` |
| `hours` | a failed row whose place is `cc-no-hours`, never during a free trial (its hours come with the first payment, on any plan) | `upgrade_card_hours` |
| `credit` | a failed row marked `tool.trialCredit` `used_up`: the Claude credit included with the plan, used up (`server/cloud-credit-provider.ts`); never a person's own Claude or ChatGPT limit, and only where the next plan includes more of it every month | `app_usage` |
| `voice` | the usage meter's `voice` at 90% or more (a reply that would pass the month's end is refused, so the meter stops short of 100%) | `app_usage` |
| `disk` | the usage meter's `storage` at 90% or more of the most the plan grows it to | `upgrade_card_disk` |

It says what happened in one line, what the next plan has for it and its price in a second (the room card's own price
words), **Upgrade to <plan>** and a small ✕. `credit` and `voice` came later: an installed app's main refuses a source it
doesn't know, so they use the included use's own. Only on the person's own Cloud's page in the desktop app, with its plan read
from main (which answers only for the account that pays): never on a team's Cloud, a server, this computer's own chats or
the phone app (a browser: below); never in a free trial that is running (the snapshot's trial not ended, or the usage's trial end
still ahead; an old end date on a paying account's record is no trial); never on a desktop an organization runs (main
hands it no catalog: `plans()` answers null once the organization's saved connection has been restored, and also when
that connection can't be read or needs signing in again) or from an
app older than the catalog (whose main lets none of these upgrades through); never on the top plan or where the app
can't move plans (no upgrade button without a plan to name); never over a live call, the welcome or the tour; never
while the sidebar's room card says the same thing. Nothing shows until the catalog has been read.

**In a browser** on the person's own Cloud there is no app to read the plan's numbers or change it. The card then says what
happened and "Consider upgrading your plan: a bigger one has more.", and **Upgrade** opens the Plan page with its upgrade
sheet (`CLOUD_UPGRADE_URL`, `/cloud?upgrade=1`: the plans to choose from, then the price; nothing changes until it is confirmed there). Only for its
owner (`viewer.canSave`), for `wait`, `memory`, `cpu` and `hours` (each bigger plan raises them), on Starter, Personal or Pro
as the server last heard from the Admin (`cloudPlan` in `GET /api/config`, from `cloud-plan-tier.ts`), and only once it has also heard that no free trial runs
(`cloudTrial` false): an Admin that doesn't say keeps the card away. The same switches and rests apply.
There, Settings → Plan & billing has **Upgrade** beside **Open billing**, and Starter's bot limit opens the same page.

**In the account menu**, Plan & billing says **Upgrade** while a bigger plan is there to move to.

At most once in 24 hours per kind on that Cloud, and ✕ hides that kind for seven days, both in elapsed time. The disk
and voice cards' causes are standing states, so each shows once per billing period, ✕ hides it for that period, until the disk is wholly full it never shows while
the sidebar has storage on screen (its usage card with the storage meter, or its room card about the disk; folded into
the icon rail or at a phone's width it shows nothing) or after the person hid the usage card for the period, and two
chats on screen show it once. A mark dated after now (a clock that was ahead) is read as made now and saved so. The marks are
kept in the Cloud's workspace record (`onboarding.hintsSeen`: `upc-<kind>-s<epoch ms>` and `upc-<kind>-x<epoch ms>`, one
of each per kind, replaced, any older than 35 days dropped with the next save, so fourteen entries at most), so they follow
the person to every device that opens that Cloud, and beside it in the page's own storage, so a save the server refuses
still rests the card there. Cloud browser minutes never reach a page (the Cloud opens its own browser instead and tells
only the Admin), so they have no card.

**Desktop suggestions** use the same Cloud eligibility rules as the missed runs line. A personal chat can show
**Compare plans** under its newest result when a scheduled, recurring automation finished successfully in the
last 24 hours and its bot can run away from this computer. A separate suggestion can appear after pairing a
phone with this computer. Each appears once per local app profile, with at least 14 days between them.
Turning off **Promotional messages** hides both. Neither sends a message, calls a model or starts a checkout.

If you open plans from chat and keep the dialog open until your Cloud is ready, you can review moving that
bot and its routines to My Cloud. Nothing moves until you confirm. If you close the dialog, use the bot’s
**Move to My Cloud** menu item when ready.

**Missed runs**, under the Automations list beside the keep-awake switch (`src/components/automations/MissedRunsLine.tsx`,
counted by `src/lib/missed-runs.ts`): one small line, shown only where the popup's own gates would offer a Cloud
(`cloudOfferFor`: this computer's page in a packaged, unbranded app with no organization or team, Promotional messages on,
no Cloud plan). It says how many scheduled runs were missed in the last 7 days because this computer was asleep or the app
was not running: the runs' missed rows closed in that window for that reason, each counting only its occurrences inside
the window (pro-rated, rounded down, when its downtime began before it), only when the computer was down at least an hour, and leaving out automations kept on this computer or the Local VM (or
whose bot works on one). **Add a Cloud** opens the Add a Cloud dialog with source `app_missed_runs`; **Not now** hides it for
good (`missed-runs-cloud` in the workspace record). Nothing shows at zero, and someone who already has a Cloud sees nothing.

**The popup** is the notice queue's `cloud-offer-2026-12` entry (`src/lib/cloud-popup.ts`; rules in
`CLOUD_POPUP_RULES`). Where the server's switch allows it, its rest replaces "once per desktop":

- **No plan**, on this computer's page: the same popup, with **Don't show again**. First no sooner than the third day
  of use (from the welcome's end or the oldest conversation), then at most once in 14 full days (elapsed time). Someone
  who saw the one-time popup of an earlier release waits the full 14 days from the first launch of this one. **Get MausBot Cloud**
  opens the Add a Cloud dialog with source `cloud_popup`.
- **A paid plan below the top one**, on the person's own Cloud's page: what the next plan raises (memory and CPUs,
  cloud desktops at once, cloud desktop hours, storage), its price, **Upgrade to <plan>** (the usual preview and
  confirmation, source `upgrade_popup`), **Not now** and **Don't show again**. First after a limit was met (a chat's
  card shown at least a day ago, never one only hidden; the session's `room`; or cloud desktop hours or storage at 80%
  where the next plan raises them) or seven days after the Cloud's first turn, then at most once in 14 full days. Never
  on the day of a chat's card (one shown or hidden within 24 hours, or on screen now). Never in a free trial, on a
  team's Cloud, a branded build, a desktop an organization runs, an app older than the catalog, or the top plan.

It keeps every rule the one-time popup has (never over setup, a first chat, a working or waiting bot, another dialog,
Settings, a call, a move; only after the window has been quiet for four seconds, a key or a click starting the count
again; one notice a launch). When it showed and **Don't show again** are kept in the page's workspace record
(`cloud-popup-s<epoch ms>`, `cloud-popup-off`) and beside it in the page's own storage, so a save the server refuses never
brings it back at every launch. For someone with no plan that record is this computer's: there is no account to follow.

**Switches.** `announcements/prompts.json` on main (`server/announcements/prompts.ts`, read like the announcement
cards) names the prompts that are off: `{"off": ["upgrade-cards", "cloud-popup"]}`. The
server tells its pages through `GET /api/announcements` (`prompts: {upgradeCards, cloudPopup}`); a page shows nothing
until it has that answer. A page asks at launch and hourly, and an ask that finds the server's copy past its hour
waits up to three seconds for a new one, so a prompt switched off on main stops at each page's next ask: at once on a
page just opened, within the hour on one left open. It fails open: a server that can't fetch the file keeps the copy it
has, and the copy a release ships with has both prompts on. `scripts/check-announcements.mjs` refuses a name no install
knows and an `updatedAt` in the future. The desktop app's own server has no environment to set: there the file and the
setting below are the switches. `OMB_UPGRADE_PROMPTS=off` in a server's environment turns both off there, as does
`OMB_DISABLE_ANNOUNCEMENTS=1`, and Settings → Features → Promotional messages turns them off for a place. With
`cloud-popup` off the one-time popup stays as it was.

**A declined card.** An upgrade the payment provider declines says "Your payment didn't go through, so your plan hasn't
changed", and now carries **Open the Plan page** under those words wherever an upgrade is offered (the usage meter, the
room card, these prompts), which opens the Cloud page's billing as Manage does.

## Add a Cloud

The one way to buy MausBot Cloud in the app, the same for every way in:
What's new, the card after the update, **Show me how**, **Add a
Cloud…** in the server menu (the sidebar's and the menu bar's Server menu),
Settings (the Cloud card in General, and MausBot Cloud), and the routine
screen's note.

- **The menu item.** Main adds **Add a Cloud…** under the saved servers only
  for the installed app on this computer (never a dev build, companion mode or
  a branded build, read once from the local `/api/brand`), and decides on a
  click with nothing from the page: someone with a Cloud (paying or in a
  trial) gets a native "You already have My Cloud" box (**Email me when it's
  ready** registers interest once per account, `POST /api/cloud/desktop/interest`);
  anyone else gets the dialog on this computer's page, which the window
  switches to first. My Cloud's line in both menus (`electron/cloud-account.mjs`
  `cloudMenuSublabel`) says **Free trial until <date>** while a trial's end is
  ahead, **Always on** while it is paid for (a first charge processing
  included), **Stopped** when it isn't (a trial that ended, a payment problem,
  a subscription that ended), and nothing while this computer can't say
  (signed out, its sign-in ended).
- **Show me how.** One spotlight on the sidebar's server menu
  (`data-tour="server-switcher"`); the menu opened from it counts as reached
  from the tip, and the tip ends when the menu closes, or on Skip or Escape.
  With the menu off screen, the dialog opens instead with a line saying where
  the menu is.
- **The dialog** (`components/CloudAddDialog.tsx`, one state→view function,
  `lib/cloud-plan` `cloudAddView`) covers the buying journey only: the offer
  (the night card: MausBot Cloud's name and one line over a linocut night sky
  where the three bots ride a cloud while this computer's laptop sleeps, with
  Compare plans in the card; then one card
  per plan the Admin sells, side by side on a wide sheet and stacked in a
  narrow window, from `lib/cloud-plan` `planCards`: its name, "Most popular"
  as a quiet tag on the Admin's recommended plan only, the price per month,
  its promise, and only what sets the plans apart (`cardRows`): the month's
  cloud desktop hours, storage and what it grows to, voice, and sleeping
  when the plans differ there; then its own button (Start free trial, or
  Get {plan} without a trial; the recommended plan's is the one primary
  pill) with its terms in one line under it. **Compare plans** opens the
  rest of every card's rows, in the website's words (with the app's "cloud
  desktop" for the website's "cloud computer"), every number from the
  Admin's `allowances`: always on (or sleeping), cloud desktops as many as
  the bots need (how many at once only as small print), CPUs and memory
  (swap as small print), and daily backups' days. The card of the plan the
  account already has says **Your plan** instead of a button (`current`,
  from the verified entitlement's tier); a plan no longer on sale, such as a
  Personal subscriber's, shows only for that subscriber when the screen is
  given it (`own`). Under the cards, when every plan has the same trial, the
  trial's timeline with the reminder line only while the Admin sends one,
  and the Claude credit; money-back; what every plan includes, once; prices
  plus tax. No launch or struck-through
  price: the Admin's `regularAmount` is not read), the sign-in (its last step
  names the checkout only when the sign-in is on the way to one), the next
  step in the browser (the checkout open there, or, signed in on the way to
  one, the Admin's page after approval, which leads to it), the payment
  received, My Cloud starting, and My Cloud ready (**Open My Cloud**; never
  for someone who already had My Cloud before this sign-in). When a step
  ended without going on (the sign-in code expired or the sign-in ended, a
  checkout already being prepared), the offer says why. A screen reader
  hears each card's button with its plan's name, and each new step takes
  focus at its heading. A payment problem, an ended sign-in or a Cloud that can't
  be reached go to Settings → Plan & billing instead.
- **Checkout runs in the default browser, never the app.** Signed in, main
  asks the Admin for this account's checkout (`POST /api/cloud/desktop/checkout`
  with the plan and where it was opened) and opens the address only when it is
  Dodo Payments' own checkout page (`https://checkout.dodopayments.com`, no
  credentials, no fragment; its test origin only for a fixture Admin). An
  Admin before that route gets its Cloud page's
  `/cloud?checkout=start&plan=<plan>&src=<source>` instead. Signed out, the
  browser signs in first: main opens the Admin's own verified sign-in link
  with `&next=checkout&plan=<plan>&src=<source>` added (older Admins ignore it).
  The app follows its own session, never the return page: every 15 seconds
  for 30 minutes after it opened a checkout, and at once when the window comes
  back or `openmausbot://cloud` arrives (which then opens the dialog).
- **Ready.** When My Cloud is ready after a checkout this app opened and the
  window is elsewhere, one system notification says so.

### What the app reads (contract v1, additive)

- **Desktop session** `GET /api/cloud/desktop/session`, beside `cloud`:
  `offer: {plans, recommended?, trialDays?, creditUsd?, reminderDays?, refundDays?, checkout?}`,
  only while this account can buy. `plans[]` are the catalog entries on sale
  (`{tier, label, price: {currency: "USD", amount, interval: "month"}, allowances?, trialDays?}`;
  a `personal` entry, which an older Admin may still list, is left out here, so it is never listed, marked Most popular or
  checked out, a `recommended: "personal"` falls back to Pro (else the first plan left), and a `checkout` of it is not
  watched; Personal subscribers keep their plan and see it named Personal;
  `allowances` may carry `cpuKind`, `swapMb` and `snapshotDays`, each said only when present and valid):
  a plan's own `trialDays` is its trial; with none on any plan, a top-level
  `trialDays` is every plan's. `creditUsd` and `reminderDays` (days before the
  end that the reminder email goes out, sent only while it does) count only
  with a trial; `refundDays` only while this person can still have a
  money-back refund; `checkout: {plan, openUntil}` a checkout of theirs still
  open. A malformed offer is no offer; an Admin without `offer` gets the
  public plans with no trial (this account's own trial isn't known).
- **Public config** `GET /api/public/config` (signed out, no sign-in or
  cookie, at most every 10 minutes): `plans` as above, `trial: {days, holdDays,
  creditUsd?, reminderDays?}` and `refundDays`.
- **Device checkout** `POST /api/cloud/desktop/checkout`
  `{plan, source}` → `{cloudContractVersion: 1, url}`; `409` reads the session
  again, `429` says to use the open checkout or wait, anything else says
  nothing was charged; `404`/`405`/`501` is an Admin before the route.
  `source` is one of `app_card`, `app_howto`, `app_menu`, `app_settings`,
  `app_routines`, `app_pages`, `app_whats_new_pro`, `app_whats_new_team`,
  `app_onboarding`, `update_popup`, `cloud_popup`, `app_missed_runs`, `app_team_menu` (main refuses any other, and any plan the
  offer doesn't sell).
- **Interest** `POST /api/cloud/desktop/interest` `{kind: "another_cloud"}` → `{ok: true}`.
- Every signed-in request carries this app's version in `x-openmausbot-version`.

Nothing in the app is a price: with the Admin's trial switch off, no card is
shown, and the dialog offers today's plans at the Admin's prices, charged
today. Analytics (the app's existing, optional PostHog) register `app_version`
and `surface` (`local` or `server`) on every event, and count the card, its
actions, the tip, the dialog's views and checkouts opened, with no content.
[docs/analytics.md](analytics.md) lists every event and property.

### Measuring free-to-Cloud conversion by entry point

Use ordered PostHog funnels with unique users. Break down by the first step's
`source` and hold `source` constant across steps. Start with a 24-hour window
and restrict the cohort to app versions that send `cloud_funnel`. Each step
below uses that event with the indicated `step` filter unless specified.

| Question | Ordered steps | Filters |
| --- | --- | --- |
| Did people follow the offer? | `cloud_entry_shown` event → `entered` | Start with in-page offers. Exclude `app_menu` and `app_team_menu`, which start at entry. |
| Where did desktop buyers stop? | `entered` → `screen` with `stage=offer` → `plan_selected` → `checkout_requested` → `activated` → `ready` | `via=desktop`, `intent=buy`. Split the offer step by `signed_in`. |
| Did email verification work? | `screen` with `stage=email` → `code_requested` → `code_sent` → `screen` with `stage=code` → `code_submitted` → `signed_in` | `intent=buy`. Inspect `browser_requested` separately for people who switch to browser verification. |
| Did checkout finish? | `checkout_requested` → `checkout_opened` → `activated` | Split by `plan` and `trial`. Browser sign-in may continue on the website without reporting a checkout page to the desktop. |
| Did the Cloud open? | `ready` → `open_requested` → `opened` | Check `open_failed` and users who left setup before the Cloud was ready. |
| Did a web-only route hand off? | `entered` → `web_handoff` | Separate `via=web` and `via=cloud_page`. Account links can lead to sign-in or management. |

Inspect `screen` by `stage` and `reason`, plus `blocked`, `change_plan` and
`retry` at the steepest drop. A close can follow a successful open, and a
checkout can activate after dismissal. Use missing later steps to measure
drop-off. Repeated attempts by one person from the same source can overlap
within the chosen window.

Only the running desktop page can attribute a matching active entitlement
and ready machine to an observed checkout. Restarts, a purchase completed
on another device, and opt-outs can leave gaps. Use the Cloud Admin's
checkout source and settled payments for revenue and trial-to-paid reporting.
The legacy `cloud_checkout_opened` event also counts browser sign-in launches
and account links. Keep it separate from the new funnel.

Someone who already has a Cloud buys the next one in another flow. From a
dialog entry (`app_whats_new_team` or `app_team_menu` for a plan holder)
`cloud_funnel` records `entered`, `screen` with `stage=has-cloud` and
`closed`; the rail's ＋ → Buy a Cloud (`app_menu`) records no `cloud_funnel`
step. Their plan, checkout and ready steps are `cloud_add_another`, which
carries the same `source`. Links that open the Team checkout on the Cloud
website directly (What's new's Start a Team, the account menu's Create a
team) carry `src` in the address only.

## This computer's bots move to your Cloud

Once the Cloud is ready (and the Admin's `moves` switch lets this account
move), the desktop app moves everything from this computer to it, once, by
itself when this computer has one bot (with more, it first asks which go:
**Move everything**, or a choice that leaves the rest working here, as a bot's
own **Move to My Cloud** does), and after a whole move opens the Cloud as its only home
(`electron/one-home.mjs`, `electron/home-window.mjs`). The move carries each
thing by id over one owner session (`electron/cloud-send.mjs`), checks that it
all arrived, and freezes this computer's copy so nothing runs in two places
(`server/move-freeze.ts`). An older desktop's Copy this computer here gets
`410` with "Update OpenMausBot to bring your bots here by itself."
(`server/cloud-move-http.ts`); a backup file still restores from Settings →
Import & export. [docs/verification/cloud-send.md](verification/cloud-send.md) has the
tests.

Single bots have a permission of their own, the session's `cloud.botMoves`: with
it, or with `moves`, **Move to**, the chooser and a bot asked in its chat may take
a bot from this computer to My Cloud (`electron/one-home-main.mjs`
`cloudTakesBots`). With `botMoves` alone the move of everything never asks, starts
or freezes anything. With neither, My Cloud isn't offered for a bot that lives on
this computer, and one that already lives on My Cloud can still come back.

A bot that lived on My Cloud before and came back left its line there. The move
holds that line as coming back, brings it up to date, and makes the bot live
there again once this computer is frozen (`electron/one-home-lines.mjs`); a move
that stops before that leaves the line as it was. It holds the line of a stopped
move the same way. A line an older app's move left is made live at a newer app's
first start: what changed on My Cloud since that move stays, the rest goes there
from the frozen copy, and what doesn't arrive after three tries is named on the
done line. A try whose sending or check breaks counts too; one in which My Cloud
can't be reached doesn't, nor one a slow My Cloud cut short after it got further,
up to ten of those. The wait after each that failed grows from an hour to
twelve; a longer one (this computer's clock was set back) is over. Once this
computer's bots are home again, such a bot is shown here, looked at once per app
version. The bot's project code isn't carried by **Move everything**, so a bot
that had a checkout of its own on My Cloud works in that one again, as it was
left, and the done line names the project here. A setting My Cloud refused is
named there too. **Copy my bots** lifts such a bot's line first
(`electron/cloud-send-halfway.mjs`), so its copy shows on My Cloud.
When all of this computer's bots come home, My Cloud's checkouts come with them.
A checkout here with a commit (one that only a tag or a linked worktree names
counts too), a stash or an edit My Cloud's never had is kept beside it under a
free name (`server/move-code/home.ts`), and so is one that can't be read in full.
The line that says the bots are home names both. Files Git ignores and `.env`
files aren't compared: they stay in the restore's safety copy. A move never
carries a `.env`, so each is also copied into My Cloud's checkout of the same
project at the same path, if nothing is there and Git ignores it there
(`server/move-code/env-back.ts`).
The files of a bot that comes back, to this computer or to My Cloud, take the
place of what it kept there only when that is known to be older: it is still the
file a move put there, or the one the bot left with, by the hashes each server
writes down (`move-files/<bot>.ndjson`, `server/move-files-came.ts`). What it
left with is written down once the check has passed, and only for files that
stand under their own name in the other place: one kept beside another there is
not among them. No time or
date is ever asked. The original stays in `move-back-kept/`. Later passes keep edited
copies under the next number and discard unchanged intermediate copies. A file changed in the place the bot was
away from, or one from before this was written down, keeps its name, and the one
that arrives lies beside it as "notes (My Cloud).md". Where one of the two disks
takes "Notes.md" and "notes.md" for one name, or the two ways to write an
accent, a file renamed in only that is the same file and keeps the name it has
there. On a disk that tells the two apart, a bot coming back first gives its files
there the new spelling, so a folder renamed on a Mac from "button" to "Button" is
not split in two; that needs the record to know the file by its old name. The
record goes when its bot is deleted.

A bot lives in one place. Before a chosen bot moves, the confirm (and the
chooser, for the bots ticked) says what changes for it, read from its own setup
(`server/move-changes.ts`, `shared/move-changes.ts`): teammates it handed work to
that stay here, its working folder, a model engine on this computer or its
network (the Cloud can't reach one; it gets the Cloud's model), command MCP
servers that need this computer and commands, and skills that read places no
lent folder reaches, such as `~/.claude` (`electron/personal-secrets.mjs`).
A working folder not yet lent with editing (one outside the home folder, say) gets
a switch, on by default as moves always lent it; turned off, the move doesn't lend
it. Only when the person turns it on and confirms in main's own dialog may their
Clouds run commands here; a grant that fails is said on the move's line.

The Git project in a bot's working folder goes along (`server/move-code/`,
`server/routes/bot-move-code.ts`, `electron/move-code.mjs`), to My Cloud, to a
server of the person's own and back: the commit and branch it stands on, commits
no remote has, staged and other edits, and new files. Files Git ignores, `.env`
files (with their copies and variants, `.envrc`, `.flaskenv` and `.dev.vars`; a
template such as `.env.example` goes), sign-ins in a remote's address, hooks and
the rest of the Git config stay behind. Older commits go as they are: when one
holds a `.env` file, the confirm says so in a line of its own. The bot works in a checkout of its own there
(`workspaces/<bot>/moved-projects/<name>`), and the folder it leaves is not
changed. Back on this computer, its old folder is brought up to date only when it
is clean, on the same branch, only behind and used by no other bot; otherwise the
code comes in a checkout of its own and the move's line says where. A bringing up
to date that fails half-way, or that the app stopped in, is undone; if it can't
be, the line says some files may have changed. The confirm says whether the
code goes, or why it stays: no Git project with a commit, a folder other bots
use, submodules, files that go through a Git filter, a commit with a `.env` file,
names one kind of computer can't hold, or more than a move carries (500 MB, 20,000
files). Where the code goes, lending the folder is off unless turned on. Code that
fails twice to be carried stops the move, and the next confirm says it stays, so
the bot can go without it. A copy the stopped move had already made on My Cloud
becomes the line that says the bot lives on this computer
(`electron/cloud-send-halfway.mjs`), as soon as My Cloud answers; a bot that was
there before, or that the person copied there, stays as it is. No other move
takes the bot to My Cloud before that copy is that line: without an answer the
move says My Cloud can't be reached and tries again, and when My Cloud won't take
it for that, the move ends and says there is a copy to remove. A yes on the card a
bot puts up carries the lines the card showed of the project; when the project
says something else as the move starts (another folder, a `.env` in older commits),
nothing is sent and the card asks again with it. The routes answer only the owner's session, and on a
computer only its own app: no paired phone can read a project there.
**Move everything** leaves the code where it is.

The move's journal names the Cloud by its address and, once the session lists
it, by its id (the person's own Cloud in `clouds[]` at My Cloud's address).
When My Cloud moves to another provider, the verified session gives it a new
`origin` and lists the old one in `formerOrigins`: the same id, or the
journal's address among those, is the same Cloud, so the journal follows it
to the new address and the move goes on, or stays done, there. The window
opens it there, and its saved place moves with it. A Cloud with another id
whose former addresses don't include the journal's is another Cloud, and
ends the move as before.

## Security summary

- The server never listens on the network; only Caddy does, and nothing it
  forwards is the loopback owner.
- Pairing windows are opened only for a request signed with the machine's
  secret, fresh and never replayed; each window is single use and short lived.
  A browser sign-in window lives at most two minutes, shows whose Cloud it is
  and is redeemed only on **Continue**, and travels only in a URL fragment the
  web UI removes from the address bar before it renders. Its session is
  cookie-only and makes changes only from requests its browser marks as
  same-origin: defence in depth, not the protection itself.
- The web UI's pages cannot be framed and send no `Referer`.
- Device names are stored without control or bidirectional-formatting
  characters.
- The signing secret is removed from the server's environment at startup and
  is never passed to engines or to Caddy.
- There is no platform model gateway: stray `OMB_HOSTED_*` settings are
  ignored with one warning and never reach the server's environment or an
  engine. Every model call uses the person's own sign-in or key.
- A volume binds to one machine and is never adopted by another.
- Each customer's app lives in its own Fly private network.
- A lent Mac is reached only through its own outbound connection, within what
  it lends by itself, which the Mac itself enforces (see "This computer works
  for your Clouds").

## Published image

Every push to `main` and every release tag publishes the home machine image as
`ghcr.io/milind-soni/openmausbot-cloud-home`, tagged `latest` (main only), `sha-<commit>` and the release tag.
It is the `Dockerfile`'s `cloud-home` target for the same commit, with the current Claude Code and
Codex installed. The Docker workflow's summary prints the digest. Set it in the Admin as
`OMB_CLOUD_HOME_IMAGE=ghcr.io/milind-soni/openmausbot-cloud-home@sha256:…`; changing it rolls the new image
out to existing machines one at a time, reverting automatically on a failed health check.
