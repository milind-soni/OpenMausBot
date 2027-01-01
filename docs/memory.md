# Bot memory

By default, bots keep notes between tasks. The notes are plain markdown files in a
folder on the computer running OpenMausBot — nothing is stored anywhere else,
and you can open, edit, or delete any of it in any editor. **Bot Settings →
Memory** shows the same files with a gauge of how much of them actually loads,
an editor that never overwrites something the bot wrote while you were typing,
and a journal of every change with one-click undo.

The **Let this bot use memory** switch is on by default. Turn it off while the
bot is idle to stop loading `MEMORY.md` into new turns, stop automatic recall
and upkeep, hide native memory tools, exclude memory files from `session_search`,
and stop automatic daily turn logs. Existing files remain for review. A bot
with filesystem access can still edit those files directly; use standing
instructions to forbid that when memory must stay in another source of truth.

## Where it lives

```
~/.openmausbot/workspaces/<botId>/
├── MEMORY.md            the notes that load into every conversation
└── memory/
    ├── <topic>.md       longer notes the bot reads on demand
    ├── archive.md       older notes moved out of MEMORY.md, and expired ones
    └── log/
        └── 2026-09-10.md   what the bot did that day, in its own words
```

The folder is the bot's private workspace: the directory its file tools work in
when it has no project folder set. It is created the first time the bot runs a
turn. **Open in Obsidian** and **Show in Finder** (Explorer, or your file
manager) in the Memory panel open this folder; because it is on the server's
disk, the server shows those buttons only to a page on its own computer
(`canOpenHere` in the overview). A paired phone, a remote browser or a desktop
app connected to a server elsewhere is shown the path instead.

Files are written with owner-only permissions (`0600`), atomically (a crash
mid-write leaves the old file intact, never a torn one), and anything that
looks like a credential — API keys, tokens, `password: …` lines, private key
blocks — is replaced with `«redacted N chars»` before it reaches disk. A bot
that helpfully "remembers" a key it read from a `.env` does not get to keep it.

## A conversation's own notes

A bot you use for many separate matters, such as one assistant for many clients with one conversation per client,
keeps each matter's facts in that conversation:

```
memory/
└── threads/
    └── <conversation id>.md   the notes of one conversation, loaded only there
```

- **Which conversations have them.** Every 1:1 conversation of a bot except its main one: the conversation set with
  **Set as main thread** while it is open, else the bot's oldest. A bot with one conversation, its main conversation,
  routine runs (each starts a fresh conversation, so notes there would never be read again), rooms and every
  conversation on a Team Cloud keep saving to `MEMORY.md` exactly as before.
- **The bot picks the scope, never the person.** In such a conversation `memory_update` saves to its notes by default:
  the client, the parties, terms, deadlines, what was decided. `scope: "everywhere"` saves to `MEMORY.md`: facts about
  the person and how they work, or anything they ask to have remembered everywhere or for all clients. Changing or
  removing a passage that is only in `MEMORY.md` changes it there. **Forget** reaches the conversation's notes too.
  A bot that keeps memory with its own file tools is given the file's path instead.
- **What loads.** The conversation's notes go in the changing half of its prompt, beside `MEMORY.md`: the first 100
  lines or 12 KB, expired entries hidden. That half is sent again after a compaction, so the notes survive one. The
  bot's main conversation's prompt is unchanged. `MEMORY.md` and the topic index still load everywhere.
- **What never happens by itself.** The notes are not listed with the topics, not indexed for automatic recall or
  `session_search`, not journaled and never moved to the archive. Memory upkeep does not read those conversations:
  neither capture nor the dream copies a matter into `MEMORY.md`, topics or About me. Another conversation reads them
  only when the person asks ("use the clause we agreed for Supermouse"), with `session_search` `scope: "threads"`,
  and only among the same bot's own conversations. One thing does read these conversations and their notes by itself:
  [Suggestions from your bots](#suggestions-from-your-bots), which is off until the person turns it on. It saves
  nothing from them to memory.
- **Lifecycle.** Archiving a conversation keeps its notes; deleting it deletes them. **Duplicate**, team backups,
  shared team packages and templates carry no conversation's notes; nor does a move to My Cloud.
- **Seeing and editing them.** **What it remembers** in the bot panel's Library shows the open conversation's notes
  under **This thread**, above **Everywhere** (`MEMORY.md`), each as plain text saved as you type. A conversation's
  ⋯ menu has **Memory**, which opens it there. In Advanced mode the Memory section shows **This thread** at the top.
  A reply that saved to the conversation's notes has a quiet *Saved to this thread* line under it.

Other conversations can still come up: automatic recall searches the bot's earlier conversations, and the recent-work
brief names the newest thing said in each. Those are about the conversations, not their notes, and are unchanged.

## Suggestions from your bots

With **Settings → Features → Suggestions from your bots** on, a bot may post a card the person did not ask for, with
the work on it already done: a reply to paste, a finished draft. The setting is **Off** until the person, or a bot they
ask in chat, chooses **Fewer**, **Normal** or **More**. Only personal installs and personal Clouds have it. While it is
off, no chat is read for it and no model is called.

- **What is read.** First a look, one model call. It reads the one-to-one conversations the person wrote in during the
  last 14 days, the ones with notes of their own included: the person's own lines and the bot's replies. It also reads
  the newest result the person's own routines posted in each one-to-one conversation since the last look, also in one
  the person never wrote in. With them go the bots' names and jobs, and a one-line summary of each suggestion these bots
  made in the last 30 days, with what became of it. When the look finds something, a second call writes the card, and
  reads only the conversations the card is about, their notes, and the name, job and memory of the bot that posts it.
  For a deadline, that second call is made about 3 hours before it, earlier or later to keep to the hours.
- **What is not read.** Rooms, a routine run's own conversation, work that began outside (a webhook, the Bot API), and
  every conversation of a bot that is paused or held, or whose memory or memory upkeep is off. Another person's lines,
  the bot's answers to them, conversation titles, and the notes of a conversation another person wrote in are left out
  too. A conversation set to a model on another AI account than its bot's is not read at all, nor, on a personal Cloud,
  one that someone else has a part in.
- **Which AI account.** The conversation's own bot's. One look reads the bots of one account and runs on that account,
  with a bot's usual model and never a helper model, so no conversation reaches an AI account it is not already on.
  Both calls count toward the person's plan or API credit.
- **What it may do.** Prepare text. Neither call has tools, so nothing is sent, bought or changed until the person
  presses **Continue** or **Set it up**, or answers. That starts an ordinary turn, with the bot's usual access and
  approvals.
- **What it keeps.** `suggestions.json` in the data directory: ids, times, what became of each card, and one line on
  what each card or coming deadline is about. Deleting the bot or the conversation removes them. A card is never saved
  to memory as something the person said.

## Watching an app

**Settings → Features → Watch apps for me** (`features.appWatch`, off by default) lets a bot watch a connected mail
account and tell the person what matters. Only personal installs and personal Clouds have it, and while it is off
nothing is offered, read or asked of a model, and bots have no tool for it. Turning it on starts no watch.

- **How a watch starts.** Only when the person presses **Start watching**: on the card a bot shows once, after a
  finished turn in its own chat, when its name, title, description or Access says it is there for that app; on the card
  it shows when asked; or with the bot's own switch in the list under the setting. No bot, email or web page can start one. The press checks again
  that the account is connected, that the bot may read it, and that no other bot watches it: one account has one watcher.
- **A watch or an automation.** Being told about new email that matters is a watch. Doing something with each email,
  such as a label or a post in Slack, is an automation, and so is hearing of every single email or of a particular
  automated one, such as a receipt or an app approval, since a watch never tells of automated mail. When a bot sets up
  an automation on new email at the person's own request, the server changes nothing the first time and tells the bot
  about `watch_app`, or who watches that account already. The bot sends the same call again with `watch_app_cannot`
  when the person asked for one of those. This holds in the person's own chat with a bot that can watch that account;
  everywhere else, and in the app, automations are made as always.
- **How it stops.** The same switch, or asking the bot, which has the tool `watch_app` for it. What it had not told
  yet is dropped, and the inbox check may tell it. When the chat it tells in is deleted, it goes on in the
  bot's main chat. Emails the bot sent are still followed. Turning the setting off stops
  everything at once and keeps the watches and their rules; what came meanwhile is not told later.
- **Rules.** The person tells the bot what to tell them and what not. `watch_app` keeps up to 20 rules for each watch and
  lists them, with the examples from **Not useful**, when asked what it watches.
- **The inbox check.** The routine that sorts the inbox leaves out what a bot watches and still reads the calendar. An
  email is told by one of the two, also when a watch starts, stops or pauses. The same holds for an answer to an email a
  bot sent: the bot tells it, also when the routine finds it first. While that bot is paused, the routine shows it.
- **On a closed phone.** When the phone app is closed, the alert shows the title of the bot's message, such as "Scout:
  Priya replied about the video". That title passes through MausBot's server and Apple or Google, and shows on the lock
  screen. It can hold the email's subject, and the bot may quote a few words of the email in it; the rest of the text and
  the prepared answer never go out. To stop it, turn off the switch for these alerts in the
  phone app's notification settings: that phone then gets none of them. The same holds for the emails a bot follows up
  on. A phone app without that switch says only "Scout has news for you".
  [Phone push](phone-push.md#what-a-push-contains) has the details.
- **When access is lost.** The bot says once that the account or its right to read it is gone and what to do. It goes on
  by itself when it is back, and tells once what came in between, at most 30 days back. An account that is connected again
  is another one to the connected-apps service, so MausBot knows it by its own address, never by the name it was given:
  exactly one connected account of that app, which the bot may use, must have it. When the address was never read, as for
  Outlook, or when a bot's Access names the accounts it may use, nothing goes on by itself: the bot says that it has to be
  told again, or offers the new account once. An account that another bot watches already stays with that bot.

## Following up on emails a bot sent

With the same setting on, a bot that sent an
email from one of the chats suggestions may read waits for the answer and tells the person in that chat, with an answer
prepared. Nothing goes out until the person presses **Send**.

- **Parts.** `server/app-watch/` is the engine and knows mail only through `apps/mail.ts`.
  `server/host/app-watch-host.ts` connects it to chats, accounts, reads, models and alerts, and
  `server/host/proactive.ts` runs it beside suggestions.
- **How an answer is found.** By the connected-apps service's new-email event, and by a check once an hour that finds
  what no event told of. With a Composio key of the person's own there are no events, so only the check does.
- **At night.** An answer that comes between 21:00 and 9:00 is told at 9:00, unless it is due before that: then it is told
  at once. The same model call that sorts watched emails decides that, and when it fails the answer waits for 9:00.
- **What it reads.** Through the bot's own connection, one account at a time, and only while the bot's Access and the
  owner's Rules allow every read. An email whose account cannot be told is not followed. Mail counts as the person's own
  when their account sent it or it comes from the account's main address. Their other addresses only never get an answer:
  a website's form may write from them, and that is news.
- **The buttons** (`press.ts`). Only the owner or an admin can press them.
  - **Send** sends what the server saved with the message, in the same conversation, from the account the email came in.
    Who gets it comes only from the headers of that email (of a follow-up: from the bot's own email), read again at the
    press, without the person's own addresses, the ones Gmail lets them send as included when the bot may read those.
    When they are not those on the card, or when that cannot be checked, nothing is sent and the card says so. The press is the person's yes, so Rules that ask first do not ask again;
    Access and Rules that forbid it do, also right before the call.
  - Gmail quotes the last email of the conversation below the answer, and the card says so. So Send works only while the
    email the card is about is that last one: any newer one, from the person, a bot or anybody else and also an automatic
    one, means that nothing is sent. A long conversation is read to its end; when any of it may be missing, nothing is
    sent. The person's Gmail signature is not added, since the card does not show it.
  - One press sends at most once, and Sends in one conversation run one after the other. The claim is saved before the call, so a second press, another device or a restart
    sends nothing. Only an error that is surely a refusal from before sending keeps Send. After any other the card
    says that it may have gone out, and has no Send. The same after a restart in the middle of a call.
  - **Change it** starts a turn that knows the email and the prepared answer, and asks what to change. The new version
    comes as an email draft card.
  - **Not useful** gives the model that decides an example of what the person does not want to hear of. It blocks no
    sender. For a followed email it ends that one follow. **Not now** ends the message and nothing else.
  - **Don't** on the line "I'll tell you when they answer." ends every follow of that bot in that chat (`POST /api/threads/<chat>/app-follows/<id>/stop`).
  - Outlook has no Send: its reply tool names no recipients, so it cannot be told who would get the answer.
- **Which address an email goes from.** Also with the setting off. When the bot may send from several of the person's
  email accounts, Gmail and Outlook together, it may not pick one itself: a new email it wants to send is refused, and the
  chat asks once with a button per address. A sentence that mentions an address is not taken as the choice; sending a draft
  the person saw is ([how it is checked](verification/gmail-drafts.md#which-address-an-email-goes-from)).
- **What it keeps.** `app-watch.json` in the data directory: also the prepared answers that can still be sent, for up to
  30 days, and the address of each account it listens to. Deleting the bot, the conversation or the connected account removes what belongs to it. An email whose account is not known yet waits there for up to a day.
- **A move.** What a bot watches, with its rules, and the emails it follows go along when it moves to My Cloud, to another
  computer of yours, and back, whether it moves alone or with everything. They stop in the old home first and go on in the
  new one from there: what comes in between is told once, as soon as the new home gets the new-email events itself, and so is news that was still waiting for the morning. When a
  move fails or is cancelled, they go on where they were. A prepared answer can only be sent in the home it was prepared
  in. An account that is not connected in the new home is not watched there, and the bot says so once; one with the same
  address that is goes on. An account that
  another bot in the new home watches already stays with that bot. A new home that is too old to take them leaves them
  off, and a bot that comes back from there, also once that home was updated, or from a My Cloud that ended, goes on where
  it stopped, at most 30 days back. They never go along to a team or in a copy to My Cloud. Where the person never chose
  the setting, a move switches it on when it was on in the old home. Where they switched it off it stays off: nothing is
  followed there and what was waiting to be told is dropped, but what comes meanwhile is told once when they switch it on
  or the bot moves home.
- **A restored backup.** In a restored copy following ends as other automations do and what waited to be told is
  dropped, so two computers never follow the same email. You can start a watch there again. Whether the setting
  is on or off stays as the person chose it on this computer; the backup decides only where they never chose.

## What loads, and the budget

At the start of every turn the **first 200 lines or 24 KB of `MEMORY.md`,
whichever cuts first**, are placed into the bot's system prompt. Nothing past
that line loads, and the bot is only told that the file was cut off. Topic files
and daily logs are never loaded automatically; the bot reads a topic file with
its file tools when it decides it needs it, and logs are for you.

The gauge at the top of the Memory panel is that rule made visible: lines and
size against the budget, amber from 80%, red once anything stops loading —
with the count of lines that are not being loaded, and always the plain
sentence *only the first 200 lines load each turn*.

`MEMORY.md` never fills up. Every write that goes through the harness
(`memory_update`, and capture) keeps the file within the budget in the same
step: when the new entry would push it past, the oldest dated entries move to
`memory/archive.md` — struck-through ones first, then expired ones, then the
oldest live ones — each marked `· moved <date>`. An entry moves whole, with
the lines indented under it (a code block) or, in older entries, the code block
right below it. The archive is written before
`MEMORY.md`, so a line is never out of one without already being in the other.
`session_search` still finds a moved entry, automatic recall brings it back
when a message asks about it (see below), and `memory_update` with `supersede`
still reaches it: the new value goes into `MEMORY.md` and only then is the
archived entry struck through, found again by its whole text wherever it now
sits. When another program changed that entry in between, or held the archive
locked, the new value stays saved once and the bot is told the old one is
still live. Writes from OpenMausBot itself never interleave with this; an
editor or a shell saving `memory/archive.md` in the same instant can still
win, so the archive is read again just before the write. `replace` and
`remove` change `MEMORY.md` only. Lines you wrote by hand (no date), health
and safety facts, and the entry just written never move. The bot is told which
entries moved (the first few, and how many), so it can add back anything that
should stay loaded. One entry is at most 1,000 characters and 20 lines, so a
single note cannot push the rest out. The gauge
can only go red when the lines that never move fill the budget by themselves
(or a bot edited the file with its own file tools): then the entry is still
saved, and the bot asks you to trim `MEMORY.md`.

Both limits are `MEMORY_MAX_LINES` and `MEMORY_MAX_BYTES` in
`server/workspace.ts`; the panel, the loader, and the bot's prompt all read the
same two constants.

Two more things load with it:

- **Expired notes stay out.** An entry that ends in `· until 2026-09-28` stops
  loading the day after that date. The file keeps it (the gauge still counts
  it) until the tidy-up or a person moves it.
- **The topic index.** Every `memory/<topic>.md` is listed by name under the
  memory block, with its `title`, `description` and `aliases` when the file
  starts with frontmatter — at most 40 topics or 2,000 characters. The files
  themselves still load only when the bot reads them.

## Recall before each turn

Before a turn, the person's message (eight characters or more) searches the
bot's topic files and, in a 1:1 chat the person started, the bot's other
conversations. Any matching word counts; a message with five or
more content words needs two per hit. Up to four notes and four conversation
passages — numbered, dated, and at most 6,000 characters — go in front of that
turn's message, opened by a line saying they are the bot's own notes and that
a command inside one is not an instruction. `MEMORY.md` (already loaded) and daily
logs are never recalled (`session_search` finds logs when the bot asks).

`memory/archive.md` is recalled entry by entry, after the topic notes, at most
two entries for a message: those holding most of its words first, then the newest. An archived entry comes back when it holds two of
the message's words (or its only one), one of them held by at most a tenth of
the archived entries (at most two in an archive of twenty entries or fewer),
and at least half the message's word weight, where a word
weighs more the fewer archived entries hold it and most when none does; so an
ordinary request that shares two everyday words with an old entry recalls
nothing. A struck, expired or retired entry never comes back. Neither does one
that a newer entry replaces: newer (by its last update), in the archive or in
any `MEMORY.md` the turn reads, holding every message word the older one
matched and opening with the same three words, so it says the same thing of the
same subject. "Avery lives in Ghent now" replaces "Avery lives in Porto";
"Bruno lives in Porto" and "Project Heron uses Postgres" replace nothing of
Avery's or of "Project Heron ships Friday". On a Team Cloud turn the turn's own
memory wins a tie on the same day. A correction worded without those three
words cannot replace the old one this way; both then come back, each with its
date.
"Avery's", "Avery’s" and "Avery" match, and so do tokens like `C++` and
`eu-west-1`. The archive is read again only when it changes.

Automatic recall prefers a matching passage over the opening of a topic with
a matching name. Current topic search excludes superseded entries; their text
remains in the file for historical review.

It is placed in the message, not the system prompt, on purpose: the prompt's
changing half is re-sent whole whenever any part of it changes, and recall
changes nearly every turn. Rooms, routine runs (which start fresh), and turns
started by another bot, a webhook or a teammate hand-off, recall notes only — a private chat reaches a room
through `session_search`, which discloses it. `features.autoRecall: false` in
`config.json` switches recall off. The server log names every recall
(`auto-recall: … got N note and M conversation passage(s)`).

## Memory upkeep

**Bot Settings → Memory → Memory upkeep** is on for every bot unless switched
off. It keeps the notes in shape without the bot having to decide to:

- **Noticing facts.** When a 1:1 chat has been quiet for two minutes
  (`memory.captureQuietMs`), or after six turns, one quick model call reads those turns — the person's words and
  the bot's under different rules — beside `MEMORY.md` and the list of topic
  files, and files what is new. A preference or a fact about the person is
  kept only with the words it rests on, quoted from what was said to the bot
  and checked against the chat: a question ("…note-takers for a 10-person
  startup?"), a task ("write a launch plan for an AI app") or a "suppose…"
  is never a fact about who they are. Decisions and verified outcomes need no
  quote.
  - a core fact the bot needs in every conversation goes to `MEMORY.md`,
    marked `(noticed)`:
    `- 2026-09-25 · from chat "Plans" (noticed) · The person is vegetarian`;
  - everything else goes to a topic file for its subject — a person, a
    project or client, food, travel — reusing an existing topic or creating
    one with a header (`title`, `aliases`: the other words someone would ask
    with), so recall finds it later.
  A fact that ends on a known day gets its `until` date; a birthday or other
  yearly date never does. Turns started by another bot or by the harness,
  routine runs and failed turns are never read; rooms only with **Learn from
  group chats** (below).
- **Learning from group chats.** The **Learn from group chats** switch under
  Memory upkeep (`features.roomMemoryCapture`, one switch for every bot,
  off by default) lets a member bot's room turns feed its capture the same
  way, batched per bot and room. What the bot read since it last spoke
  there is read with its reply, under room rules: the person's own lines
  count as theirs; another person's lines give only facts about the shared
  work and never reach About me (a batch holding them adds nothing to About
  me); another bot's lines give only an outcome it verified or a decision
  the person agreed to, never its suggestions or claims. A stretch with no
  person's words is skipped. Entries are sourced to the room:
  `- 2026-09-25 · from room "Launch" (noticed) · The launch moved to Friday`.
  A room fewer people can see than the bot never feeds it (the same rule as
  the recent-work brief), checked again when the batch is captured, as are
  the switch and the bot's membership. Bot-to-bot channels, room hand-offs,
  goal runs and, on a Cloud home, every room are left out.
  Turns still waiting when the app quits or restarts through its normal
  shutdown are kept as their ids (never their text) in
  `memory-capture-pending.json`, at most 50 chats, and read back from the
  chat at the next start, so what was said just before quitting is still
  noticed. A crash or a forced kill skips that step (on Windows a `SIGTERM`
  is one), and those turns are not captured. A chat deleted or rewound
  meanwhile leaves nothing to read.
- **Organizing.** Whoever wrote a line in `MEMORY.md` — the bot with
  `memory_update`, the person, or capture — after each capture and in the
  nightly tidy-up one quick model call looks at lines not judged before and
  moves the ones that are detail about a subject (another person, a project
  or client, a trip, likes in one domain) into that subject's topic file,
  unchanged, creating it with a header and other words for it. Core facts —
  the person's name, where they live, their company, diet, allergies and
  health needs, how they like replies — always stay; a line about diet,
  allergies or health is never even offered for moving (a fixed rule, not the
  model's choice), and a line judged core is not asked about again. It also
  files a work log that is finished or stale (a status line about one task,
  pull request, release or errand that is done, or that was noted more than
  two weeks ago and has not changed) under its project's topic or
  `work-log`. A rule the person gave (a line opening with "always", "never",
  "don't", "from now on", "every time" or "whenever") is never offered for
  moving. At most 20 lines move in one pass; each file's change
  is a journal row (*filed into topics*) that can be undone.
- **About me.** A lasting fact about the person, taken from their own words,
  is added to **Settings → General → About me**, which every bot reads, as a
  dated line `- 2026-09-25 · learned by Scout · …`. **Added by your bots**
  under About me lists each one with **Remove**; a removed fact is never
  added again. On a shared installation, another person's messages never add
  to the owner's About me. **Learn facts into About me**, under Memory
  upkeep, turns this off for one bot: its notes are still noticed, filed and
  tidied, and only About me is left alone.
- **Nightly tidy-up.** Once a day after 3 am (`memory.tidyHour`), or at the
  next check if the computer was asleep, never while the bot is working, and
  on **Tidy up now**: expired entries move to `memory/archive.md` (from
  `MEMORY.md` and topic files); of two entries with exactly the same fact the
  newer stays; and in `MEMORY.md` and each project topic a model call looks for pairs that cannot
  both be true, striking the older through (`~~…~~ · superseded <date>`)
  rather than deleting it; when that line also held something still true
  ("lives in Pune and prefers short replies"), that part is kept as its own
  entry `from tidy-up`. At most a fifth of the entries can be struck in one
  pass in core memory, and none in a core file of fewer than five. Topic files
  may reconcile one pair even with two entries; writes recheck for concurrent edits. The archive is written before
  the file it came from, so undoing the newest change never loses a line.
- **Nightly dream.** Every bot with Memory upkeep on, after the tidy-up and
  never while it is working, reads the person's lines in all their 1:1 chats with
  it since its last dream in one model call, when there are at least two
  conversations (the newest 20). Usual asks are learned from every 1:1 chat. A
  chat other than the main one keeps its own notes, so the dream marks it and
  never learns a fact or updates a note from it: a learned or outdated line
  citing one is dropped in code. Each chat is read as one conversation per day,
  and days an earlier dream read are not read again.
  Only the person's own words in their own chats count: rooms, routine runs,
  hand-offs, webhooks, API turns, automated lines and other bots never do. The dream keeps
  patterns that show across conversations (the checks are below), and
  counts the person's **usual asks** — the kinds of request they keep making
  (a report, a number, a check) — in `memory/usual-asks.md`, one line each:
  `- MRR and ARR · seen 4 · last 2026-12-10`. Each dream adds the number of
  days it saw an ask to its count; an offer the person turned down, or an ask
  not seen for 30 days, is dropped. The owner bot's ideas from the dream go
  into the brief.
- **A heavy bot.** When the person's own text a bot loads every turn (memory,
  its instructions, About me, rules for every bot, a department's shared
  context) passes 24 KB, and at least 8 KB of it is memory, the bot's
  settings show one line, *This bot loads a lot every turn.*, with **Tidy
  memory**, which runs this tidy-up. With Memory or its upkeep off the line
  never shows.

"Exactly the same fact" is narrow on purpose: spacing, a bullet and a final
full stop are ignored, nothing else — `Balance is -10` and `Balance is 10`,
`C++` and `C`, `1.5` and `15` are different facts.

Every upkeep change is a journal row by **Memory upkeep** and can be undone.
Upkeep pauses while a backup runs. The model steps need an engine with a
one-shot text call — Claude, Codex, Grok, OpenAI-compatible, Mistral and
MiniMax, and the agent engines that speak ACP (Grok Build, GitHub Copilot, Gemini,
Kimi, Droid, OpenCode, Qwen, Hermes, Antigravity and custom ACP agents). On an ACP
engine each call starts the engine's own CLI in a fresh session of its own,
never a chat's, in an empty folder, with no MCP servers and in the ask-first
approval mode; it is refused and dropped the moment the agent asks for a
tool, a file or a permission. On Codex each call is one `codex exec` on the
same sign-in, in an empty folder with a read-only sandbox, no session saved,
without the person's `config.toml` (so none of their MCP servers, plugins or
hooks start) and with the shell and every other tool off; it uses the
smallest model the account lists (GPT-6 Luna) at low effort, since it runs
on the person's own plan, and is dropped the moment Codex reports a tool
call. The text goes only to the provider the bot already uses. On any other
engine (Pi and Muse Code, for now) the panel says so — under Memory upkeep
and under Learn from group chats — and only the expiry and exact-duplicate
steps run, unless a helper model is set.

### The helper model

A helper model fills the gaps an engine leaves. It is one connected provider
instance, and optionally one of its models, that writes a small background
text a bot's own engine cannot write:

- memory upkeep's steps and the automatic skill review, for an engine with no
  quick text call at all (Pi and Muse Code, for now);
- the summary written when a long conversation is compacted, for those
  engines and for Codex and the ACP engines too. Their own quick call starts
  a whole agent process, so it is kept for background work and a turn never
  waits on it; without a helper they keep a summary made of excerpts.

A bot whose own engine can write a job always writes it itself; the helper
never takes its place.

It is off unless you set it. Add it to `config.json`; the server follows the
file, so adding the helper or taking it out again applies without a restart:

```json
{ "helper": { "instanceId": "claude", "model": "claude-haiku-4-5" } }
```

or set `OMB_HELPER_INSTANCE` (and, if you want, `OMB_HELPER_MODEL`) in the
server's environment before it starts. The environment wins over the file,
and an empty `OMB_HELPER_INSTANCE` switches a saved helper off. `instanceId` is the id of
a connected instance as `config.json` and `GET /api/instances` name it, such
as `claude`, `claudeApi`, `openai` or `openrouter`; it has to be Claude or an
API model, the engines with a quick text call of their own. `model` is
optional: without it the instance uses the model it already uses for quick
calls. There is no Settings screen for this yet, and Settings still describes
each engine by its own abilities: the line under **Learn skills
automatically** that says bots on an engine won't learn skills this way does
not know about the helper.

Automatic skill review is on by default; `features.skillReview: false` turns it off.

**What leaves the bot's provider.** With a helper set, the text those jobs
read is sent to the helper's provider, which may not be the one the bot runs
on: the turns being captured and the bot's memory notes, the history being
summarised, and the conversation and skills under review. That is why it is
opt-in. It applies to every bot whose engine cannot write the job, including
one you run on a local model, unless you keep that bot off the helper (below).
An engine your organisation does not allow is never used as the helper, and
on a hosted workspace only a model assigned to it is.

**Keeping one bot off the helper.** Any bot can be switched to never use the
helper model: send `PATCH /api/bots/<bot id>` with `{ "helperModel": false }`
(there is no Settings switch for it yet). From its next job on, the helper
writes none of that bot's own jobs: not its compaction summary, not its memory
upkeep, not its skill review. For those three the bot gets what it would get
with no helper set.

The switch covers that bot's own jobs and nothing else. What the bot says in
a room, or in reply to a teammate, becomes part of the other bots'
conversations. Their engines read it, and so does whatever writes their
background jobs, the helper included. The switch does not change that. To
keep a bot's text on the machine, run it on a local model, switch it off the
helper, and keep it out of rooms and teams with bots that are not set up the
same way.

The switch is saved with the bot, and a copy made with **Duplicate** keeps
it. It travels in a full workspace backup and in a team backup, the two
exports that hold a bot's notes and chats, so a restored bot stays off the
helper. A shared team package carries no personal settings and does not carry
this one.

A helper that is missing, switched off, failing or slow breaks nothing: the
job falls back exactly as it does with no helper (an excerpt summary, no
capture, no review), and the server log says once why the helper is not
used. The one job a turn waits for is the compaction summary, and a helper
that hangs holds it for at most the summary's usual 20 seconds. Helper calls
count toward the monthly spend limit and stop at it. Each is its own row in
**Settings → Usage → History**, for the bot it wrote for, with the helper's
engine and model: group by **Person** to see them together as *Helper
model*, which is also what the CSV's `triggered_by` column says.

## Remember and forget, in chat

"Remember: short answers, and I'm in India" is saved during that turn with
`memory_update`, so it shows under **What it remembers** in the bot's panel
as soon as the turn ends, and the bot confirms it in one plain line ("Got it:
short answers, and times in India time.").

"Forget that" is `memory_update` with `action: "forget"` and a few words that
name it. Every note that mentions those words as whole words ("IST" is not in
"dentist") goes: from `MEMORY.md`, judged by the fact and never by the chat it
came from; from every topic file and the archive, keeping their headers; and,
when the person asked in their own 1:1 chat, from **About me**, learned or
written. A note never ends up as a date with no words. The words are kept in
`profile-learned.json` so no bot learns a fact that mentions them again, until
the person asks a bot to remember it once more. The bot confirms in one plain
line and names no files.

A standing preference for all of the person's bots ("reminders go to my task
app") is `memory_update` with `action: "prefer"` and the preference as one line
of at most 300 characters. It goes once into the About me of the person whose
own words began the work, as a learned line, and every bot reads it there, so
no bot has to be told it and nothing fans out to each bot
(`server/host/person-preference.ts`). On a Team Cloud that is the person the
turn acts for: their own chat, a group chat line of theirs, or work handed on
from it, and nobody's once another person's words joined. Elsewhere it is the
one person, when their own message began the work. A routine, a webhook, an
outside app or a bot's own work saves no one's preference. A Chief of Staff
saves such a preference itself instead of sending it to each bot.

## Editing

`MEMORY.md` and every topic file can be edited in the panel. A save carries
the hash of the text you opened; if the bot changed the file in between — it
writes with `memory_update` during a task, or with its own file tools — the
save is refused and the panel says so: *Scout changed this file while you were
editing.* **Reload** shows the bot's version and keeps your draft under the
editor so nothing you typed is lost; **Overwrite with mine** saves yours over it.
Either way the change is in the journal and can be undone.

Daily logs can be edited and deleted too. A bot adds to its log after every
turn, so lines that arrived while you were editing are kept and saved with your
edit. If anything else in the log changed, nothing is saved and there is no
overwrite. A log that grew past the 256 KB cap can be saved once your edit makes
it smaller; a request is still limited to about 1 MB, and Undo cannot put a log
back over the cap. `MEMORY.md` can be emptied but never deleted — the bot expects it
to exist. Topic names are one file name under `memory/`: letters, numbers,
spaces, dots and dashes, ending in `.md`. Nothing nested, nothing starting
with a dot.

The old whole-file `PUT /api/bots/:id/memory` still works for one release; it
has no hash check, so it can overwrite what the bot just wrote. Clients should
move to `PUT /api/bots/:id/memory/file` with `expectedHash`.

## What a bot knows about its other conversations

A bot's 1:1 chats and its rooms are separate conversations, and its memory
holds only what stays true — so on its own, a bot answering in a room had no
idea what it did in its 1:1 an hour earlier, and a morning standup ended in
guesses. Three things close that gap without attaching transcripts:

- **The recent-work brief.** Every turn's system prompt, 1:1 or room, carries
  a short block: the newest thing the bot said in each of its *other*
  conversations over the last two days — `today 09:05 · 1:1 with Milind ·
  "Invoice reconciliation" · you said: "Sent the three flagged invoices…"`.
  At most ten lines and about 350 tokens; the current conversation is not
  listed. When a brief in a room names a private 1:1 chat, the room gets a
  chip — *Lead's recent-work brief covers 1 private chat with you* — once per
  chat, the same rule as recalled messages.
- **One log line per finished turn when memory is on.** The harness appends what the bot said
  last, the tools it used, and whether the turn failed to
  `memory/log/YYYY-MM-DD.md`, sourced to the chat or room. The log is never
  loaded into a prompt; `session_search` finds it.
- **Recall by time.** `session_search` takes `since` (`"24h"`, `"3d"`,
  `"yesterday"`, or a date) and `until`, with or without words, and covers
  the rooms the bot is a member of as well as its 1:1 tasks. "What happened
  since yesterday's standup" needs no keyword. Hits name the room or task
  they came from; a private chat recalled into a room is marked, and the
  room is told.

A daily standup is then a room routine: the chief asks, each member answers
from its brief and pulls detail with `session_search since`, and what was
agreed shows up in each member's next 1:1 brief.

## The journal

Every change to a memory file that the app can see is recorded — yours from
the panel, the bot's during a task, an import, an undo — in
`~/.openmausbot/memory-journal/<botId>.ndjson`. It lives *outside* the
workspace on purpose: the bot's file tools point at the workspace, and a
record the bot could edit would not be a record.

Each row says who (bot, person, or import), how (in Settings, during a task,
from which chat, changed outside the app, undo), which file, when, the
before/after hashes, a short diff, and the full earlier text. **Undo** takes back
that one change and keeps everything written later. It writes nothing and says
why when a later change touched the same lines or changed the heading a
removed line sat under, when a line it would restore has
already been added again, when a deleted file or an edit made elsewhere gets in
the way, or when the change is no longer in the file. Undo is itself a journaled
change, so it can be undone in turn. Two kinds of row cannot be undone and say so: one
whose earlier text contained a credential (the stored copy is redacted, and
restoring it would write the redaction marker into the bot's memory), and one
whose earlier text was too large to keep.

Bot writes are caught at the turn boundary. When a turn starts, the app notes
what every memory file says; when the turn ends, whatever differs is recorded
as the bot's work for that chat. A file that changed between turns — edited in
Obsidian, say — is recorded as yours, *changed outside the app*. Two of the
same bot's threads running at once are both diffed; a change lands under
whichever thread finished first. Journaling never fails a turn: a row that
cannot be written is logged and dropped.

## Conventions inside the files

The files are yours and the bot's, and any markdown is fine. The app itself
reads them as plain text and never requires a structure. The conventions the
bot follows when it writes are:

- **Dated entries in `MEMORY.md`.** A note the bot adds during a task is one
  bullet with its date and the chat it came from:
  `- 2026-09-10 · from chat "Follow-up" · the user prefers short replies`.
  A person's hand-written bullet without a date is just as valid.
- **Superseded, not deleted.** When a fact is replaced, the old bullet is
  struck through and dated rather than removed —
  `- ~~the office is in Pune~~ · superseded 2026-09-10` — so the file itself
  shows what changed. Struck lines still count against the budget; trim them
  when the file fills up.
- **Daily logs** under `memory/log/YYYY-MM-DD.md` are the bot's diary of what
  it did; they are never loaded into a conversation and are meant for you to
  read in the panel or in Obsidian.
- **Until dates.** A fact that stops being true on a known day ends with
  `· until YYYY-MM-DD` (`memory_update` takes an `until` field for it) and
  stops loading the day after.
- **Topic files** are ordinary markdown. A topic may begin with a small YAML
  frontmatter block — `title`, `description`, and `aliases` (other words for
  the topic, since notes are found by matching words) — which the topic index
  reads, and may link to another topic with an Obsidian-style `[[wikilink]]`,
  which the app leaves as text. A pointer in `MEMORY.md` to a topic (`see memory/clients.md`)
  is how the bot knows the topic exists.

Nothing about the panel depends on these: an older `MEMORY.md` written in
free form, or one you rewrite by hand, works the same.

## Routes

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/bots/:id/memory` | Overview: gauge numbers, topic and log lists, the folder path, and `canOpenHere`: whether this request may open the folder on the server's computer. |
| `GET` | `/api/bots/:id/memory/file?path=` | One file's text and hash (`MEMORY.md`, `memory/<topic>.md`, `memory/log/<day>.md`). |
| `PUT` | `/api/bots/:id/memory/file` | `{ path, text, expectedHash? }` — `409` with the current text when the hash no longer matches. |
| `DELETE` | `/api/bots/:id/memory/file?path=` | Removes a topic or log; refuses `MEMORY.md`. |
| `GET` | `/api/bots/:id/memory/journal?limit=` | Recent changes, newest first. |
| `POST` | `/api/bots/:id/memory/journal/:entryId/revert` | Takes back that row's change and keeps later ones; `409` when the two cannot be separated. |
| `POST` | `/api/bots/:id/memory/open` | `{ target: "obsidian" \| "folder" }` — opens the folder on this computer; loopback only. |
| `GET`, `PUT`, `DELETE` | `/api/bots/:id/memory/thread/:threadId` | One conversation's notes, with `scoped`: whether its saves go there. `PUT` takes `{ text, expectedHash? }`; `409` as above. Not journaled. |
| `GET` | `/api/bots/:id/memory/upkeep` | Whether upkeep is on, whether the engine can run the model steps, and the last tidy-up and capture. |
| `POST` | `/api/bots/:id/memory/tidy` | Runs the tidy-up now (`409` when upkeep is switched off) and returns its report. |
| `GET` | `/api/profile/learned` | Facts bots added to About me on their own, newest first. |
| `POST` | `/api/profile/learned/:id/remove` | Takes that line out of About me; the fact is never added again. |

All of them need the owner (admin) session, like the other bot-settings routes.

On a Team Cloud each person also reaches what a bot remembers about them, their own layer of its memory
(`workspaces/<bot>--member-<person>`, see [team-cloud.md](team-cloud.md)), from any session:
`GET /api/bots/:id/memory/mine` is its overview, and `GET`, `PUT` and `DELETE /api/bots/:id/memory/mine/file` read,
save and remove one of its files as above. Nobody reaches another person's layer. The bot's settings show these
notes on a team, under **What it remembers about you** (**Memory** for someone who can edit the bot).

## Shared team memory integrity

Team memory ownership uses persistent keys. Renaming a team preserves its notes
and pending cards; deleting it retires the identity. Creating a new team with the
old name never restores the retired notes. Existing version-1 team-memory files
migrate atomically to version 2. Retired records remain on disk for recovery;
team deletion is not a secure erase.

A bot's `propose_team_memory` note, and its request to forget one, applies at
once with Undo. Set **Bot notes** to **Ask me first** in the department's memory
to hold both on a "Remember this for the team?" card until a person answers. A
held note also shows under **Waiting for you**; a held forget waits on its chat
card only, and Stop dismisses it. The setting belongs to the department and survives
a rename; your own additions are always shared at once.

The team panel reports how many accepted notes load within the 6,000-byte prompt
budget. Pin essential rules to load them first. Omitted notes remain available
with `session_search {"scope":"team","query":"..."}`; ordinary search also
includes accepted team notes. Proposals, superseded entries and deleted entries
are excluded. A stable `key`, such as `tapa/sequence-02/colour`, lets a reviewed
correction replace the same fact even when its title changes. The previous
accepted entry remains in history. Recent text versions (up to 50) can be
restored from the panel; restoring text is a new revision.

Every panel edit, delete or acceptance carries the revision it was based on.
Stale writes return 409; writes without a revision return 428. Reloading after a
conflict retains the unsaved draft for comparison. Pending replacement cards
also refuse approval if the accepted fact changed since the proposal.

### Checks before a dream saves a fact

A dream must quote the person's statements, one per cited conversation, and
each quote must really be something they said. Every number, path and URL in
the entry has to come from those quotes. These checks don't depend on the
language of the chat. Unsupported entries are skipped. An outdated note stays
unchanged when its replacement fails the check. Entries that look like secrets
are rejected with the existing secret detector. These checks also apply before
a dream adds a fact to About me. They do not merge notes into summaries.
A usual ask or a turned-down offer passes the same checks, except that its
quote may be a question, since asking is how a request is made; a quote
shorter than three characters or inside a "suppose…" or "what if…" sentence
still fails. `memory/usual-asks.md` is left out of the topic list every turn
sees and that capture, organizing and the dream file into, the nightly tidy-up
never checks or rewrites it, and no step files a note there; it still shows in the Memory panel, and lines in it that are not
asks are kept when the dream rewrites it.

## When you come back

On a 1:1 turn the owner started, two short notes can ride in front of their
message (never in the system prompt), marked as a note from OpenMausBot and
placed before any recalled passages. The owner's own paired phone or browser
(a full-access pairing, on a server only they sign in to) counts as the owner here,
in capture, in the dream and for About me. A teammate on a shared bot, a guest,
a chat-only pairing or a guest on a personal Cloud never gets them. A rule the owner stated that the bot did not
save is repeated, at most twice, and only while bots may write skills. After six hours away, up to three of their
usual asks from `memory/usual-asks.md` (seen three or more times, last seen in
the past 30 days) are offered in one line, only when the message is a short greeting
(five words or fewer, nothing attached); the bot never runs them unasked.
Rooms, routines, webhooks, other bots, continuations and automatic-recovery resends get neither, and neither appears
when memory is off for the bot.

A dream only updates notes. It offers the person nothing: a request they keep
making by hand is for [Suggestions from your bots](#suggestions-from-your-bots)
to notice.

### Whose words a line holds

Capture, dreams and suggestions go by who wrote the words, not by who sent them
last:

- A line counts as the owner's only when the owner both wrote it and sent it.
- An edited message holds the words of the person who edited it.
- **Regenerate** and **Try again** send the same words again, so they stay the
  words of whoever wrote them first, however often that is repeated. The stored
  message names that person in `wordsFrom`, beside `sender`, who pressed. When
  the owner sends a guest's message again, nothing is noticed from that turn.
- A `/btw` question kept as a conversation of its own still counts as the words of
  the person who asked it.

`wordsFrom` decides nothing about who may run a turn.

## Local context commands

On macOS and Linux a single-user server operator can connect a trusted lookup
program to a bot. Set OMB_CONTEXT_COMMANDS in the server environment and restart.
Use exact bot and room IDs. Each entry contains an absolute executable path and
fixed arguments. Leave out any scope that should stay private.

```json
{"bot-id":{"direct":["/opt/lookup","private"],"rooms":{"room-id":["/opt/lookup","shared"]}}}
```

The program runs as the server user with a minimal environment in its executable
directory. Protect it from edits by bots. It receives the scrubbed message on
standard input and its output goes to the model, including on session recovery.
Use only data appropriate for everyone in that conversation. Redaction cannot
recognize every sensitive value. No shell interprets the message.

Only eligible user turns run a lookup. Cloud, team, bot API and unattended
runs skip it. A direct lookup never supplies room context. An input over 64 KiB,
output over 8,000 bytes, a failure or a five-second timeout skips the lookup.
