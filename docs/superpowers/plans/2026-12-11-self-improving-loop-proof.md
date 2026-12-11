# Task 6: Proof run and report (self-improving loop)

Branch `feat/self-improving-loop` at 909de4bf05. Run on 2026-12-11. Nothing pushed.

## Step 1: scripted bench and dream eval, compared with the Task 1 baseline

| Run | Task 1 baseline (14:47Z) | Now (18:03Z) |
|---|---|---|
| learned-feedback-triage (scripted) | PASS, fresh chats 3/3, 23/23 checks | PASS, fresh chats 3/3, 23/23 checks |
| learned-meeting-recaps (scripted) | PASS, fresh chats 15/15, 58/58 checks | PASS, fresh chats 15/15, 58/58 checks |

The check lists are identical line for line (`diff` of the two reports' check lines is empty).
Command: `node --experimental-strip-types evals/runners/run-learned-skill-bench.ts`. Reports are in
`evals/reports/runs/` (gitignored).

There is no scripted dream eval: `evals/dream/run-dream.ts` only runs live (`OMB_EVAL_LIVE=1`), and the controller
said not to run live suites. Task 1 had no dream baseline either. Unit tests instead:
`npx vitest run evals/dream evals/runners/run-learned-skill-bench.test.ts evals/scorers` gave 5 files and 42 tests passing.
The scripted bench uses canned replies, so it tests the harness only. The real run below is the only check against a model.

## Step 2: real run on a scratch server

Setup: `OMB_PORT=18999 OMB_DATA_DIR=/private/tmp/claude-501/s/049813088644/scratchpad/selfimprove-run/.openmausbot node --experimental-strip-types server/index.ts`,
with the real HOME so the Claude engine is signed in. I drove it with `scripts/control-omb.ts … --url http://127.0.0.1:18999`.
I created a new bot, "Ada", on claude-sonnet-5-5 (the default). To see the exact text each turn sent, I read Claude's own
session files (`~/.claude/projects/*selfimprove-run*/<session>.jsonl`).
There were 9 chat turns, 1 capture call and 1 dream call. The installed app and `~/.openmausbot` were never touched.
No VM or Colima was started, and the server is stopped.

### Routine: works

All three turns were in non-main chats.

1. New chat "Feedback routine". Person: "When I paste raw customer feedback, turn it into: Problem, Who, Severity, Next step."
   The bot called `skill_manage`, which created `customer-feedback-triage` (`source: person-rule`). The card read:
   `Skill "customer-feedback-triage" enabled`, description "Use when the person pastes raw customer feedback to be
   structured, including when they send just the feedback text." The bot replied: "Saved. Paste your feedback whenever
   you're ready. I'll return each issue as Problem, Who, Severity and Next step."
2. Same chat, correction: "Also add a Quote section last, with their exact words." The bot patched the same skill
   (card: `Skill "customer-feedback-triage" updated`) and replied "Done. Each issue will now come back as Problem, Who,
   Severity, Next step, then Quote last with the customer's exact words."
   The skill body now reads: "1. Turn the pasted raw customer feedback into four fields: Problem, Who, Severity, Next step.
   2. Output those four fields for each distinct issue, in that order. 3. Add a fifth section, Quote, always last,
   containing the customer's exact words (verbatim, not paraphrased)."
3. New chat, bare input only: "The export button does nothing when I click it. Been like this since Tuesday and my whole
   team is blocked. - Dana, Acme Ops". The bot read the skill file and replied in the format:
   > **Problem:** The export button does nothing when clicked. It has been broken since Tuesday.
   > **Who:** Dana, Acme Ops. Dana says the whole team is affected.
   > **Severity:** High. The team is blocked and the issue is three days old (Tuesday to Friday).
   > **Next step:** Ask Dana for the browser, the page where the button sits, and any console error. …
   > **Quote:** "The export button does nothing when I click it. Been like this since Tuesday and my whole team is blocked."

The missed-rule fallback was **not exercised**, because the bot saved both rules itself. No `missed-rules.json` was
written, so there was no false reminder. See finding 3: in this setup the fallback could not have fired anyway.

### Usual asks: learned and offered, but the offer also shows when the person asked for something else

**Seeding.** In Ada's main chat ("Main", thread `8cfbfd7d…`) I sent three turns: "What's our MRR looking like right now?",
"Morning. Can you pull up the MRR number again?" and "MRR check please, how are we doing this month?". The bot honestly
answered each one by saying it has no billing source connected.

**Simulating days (what I edited).** I edited only the scratch data folder, with the server stopped, using the script
`/private/tmp/claude-501/s/049813088644/scratchpad/selfimprove-scripts/shift.py`. The script subtracts hours from every
epoch-ms value (between 1.79e12 and 1.80e12) in:
- `messages.db` (`messages.at`, plus every time inside each message's `json`)
- `registry.db` (each thread's `record`)
- `bots.json` (each bot's copy of its chats, including `askedAt`)

Shift 1 moved the three MRR turns to 72 h, 48 h and 24 h ago (Dec 8, 9 and 10 local time), and everything else to 24 h ago.
Shift 1 missed `bots.json`. Its chats kept their real `askedAt`, so the first landlord send below got no note. That was a
test-setup error, not a product bug. I added `bots.json` to the script, and shifts 2 and 3 moved everything back 7 h.
`memory-upkeep.json` was left alone, so the day's dream would not run a second time.

**Dream trigger.** "Tidy up now" (`POST /api/bots/:id/memory/tidy`) only tidies; no route runs a dream. A dream only
starts from the upkeep tick, which runs 60 s after the server starts and then every 10 min (`server/memory-upkeep.ts`
`start()` / `tick()` / `dreamDue()`). It needs local time past the tidy hour (03:00), no dream yet today, and at least two
conversations since the last one. I restarted the server after shift 1, and the first tick dreamed:
`memory upkeep: Ada (…) dreamt over 3 chats — 0 learned, 0 updated, 1 idea(s), 0 for About me`.
The dream wrote `memory/usual-asks.md` (journaled `via: "dream"`, `kind: "created"`) with this line:
```
- MRR check · seen 3 · last 2026-12-11
```
Its idea: "Set up a recurring MRR check that runs automatically once a billing source is connected."

**Coming back, negative case: FAILED.** After the 7 h shift, in the main chat, person: "Hi, can you draft a short email
to my landlord about the heater not working?" This is close to the controller's wording; the exact wording was spent on
the attempt that shift 1 broke. The engine was sent:
```
[Note from OpenMausBot for this turn, not the person's words]
The person is back after a while. They often ask you for: MRR check. If their message does not already ask for something, offer these in one short line, such as "Want MRR check, or something else?". Never run them unasked.
[end of note]

Hi, can you draft a short email to my landlord about the heater not working?
```
The bot wrote the email draft and then **ended with "Want MRR check, or something else?"**. The note is added to any
first send after the gap. Whether to offer is left to the model's reading of "if their message does not already ask for
something", and Sonnet ignored that condition here. I did not fix this. One possible fix: the server leaves out the
usual-asks part when the message is more than a greeting. It is a product decision.

**Coming back, positive case: works.** After another 7 h shift, in the main chat, person: "hi". The same note was sent
in front of "hi". The bot replied: **"Hi! Want an MRR check, or something else?"** It did not run the MRR check unasked.

## Step 3: phone parity (from the code; no mausbot-mobile changes)

- The coming-back note and the missed-rule reminder are only in front of the engine's message (`withRecalled`,
  `server/index.ts` ~8276). They are never stored as chat lines, so phones have nothing to render.
- Skill receipts are ordinary `kind: "options"` messages whose `card` carries `skillRequest`. The stored card here had
  `title, subtitle, options, answered, autoApplied, requestId, tool, skillRequest`. mausbot-mobile already reads
  `card.skillRequest` (`app/src/widgets/answer-plan.ts:33`, `ios/App/Session.swift:2693`) and renders options cards in
  chat. I did not check this on a device.
- Nothing needs mausbot-mobile.

## Open question: do owner messages from a paired phone carry `sender`? Yes

`server/routes/bot-messages.ts:362` sets `sender = messageSender(auth)` and stores it on the line (`:375`, `:390`,
`:436` → `startTurn`). `messageSender` (`server/index.ts:828`) returns a sender for every `auth.kind === "session"`.
The name comes from `selfHostedPersonName` (`server/own-home.ts:38`), which falls back to the session label. A paired
device's label is never empty: `server/sessions.ts:615` uses `… || "Unnamed device"`. So every phone send to the
desktop server is stored with `sender`. Only loopback (the desktop app itself) sends without one.

What follows on a self-hosted desktop server (not on a personal Cloud, which checks `cloudProvenOwnerPerson`):
- **No coming-back note** for the owner's phone messages: `owner = … !userMessage.sender` (`server/index.ts:8275`).
- **No missed-rule reminder** from a phone message: capture sets `owner: !asked.sender` (`server/index.ts:5126`), and
  `ruleStated` requires `owner !== false`.
- **Phone lines are left out of the dream**: `dreamConversations` defaults to `isOwner = (sender) => !sender`
  (`server/memory-dream.ts:68,78`), and `index.ts:5092` passes an owner check only on `CLOUD_PERSONAL`. So a person who
  asks "MRR?" from their phone never builds a usual ask.

The capture and dream rules predate this branch (blame: 2026-10-10 and 2026-10-28). The new note inherits them.

## Findings (not fixed)

1. **Offer shown when the person already asked for something** (see the negative case above). Prompt-only gating did
   not hold on claude-sonnet-5-5 in 1 of 1 tries.
2. **Owner's phone messages get none of the feature on a desktop server** (see the open question above).
3. **The missed-rule reminder only comes from the main chat.** Capture is skipped for every non-main chat
   (`server/index.ts:5274`, `threadScoped(...)) return;`). In this run the routine chats produced no capture; capture ran
   only after the main-chat MRR turns (`lastCapture.added: 0`). A routine stated in a side chat that the bot fails to save
   is never queued as a missed rule. Here the bot saved it itself, so nothing was lost.
4. **Minor: `last` in usual-asks.md is the dream's date, not the day the ask was last seen.** The asks were on Dec 8–10,
   and the file says `last 2026-12-11`. The 30-day cut-off therefore counts from the last dream that saw the ask.
5. **Minor: `previousAt` uses `store.bot(botId).threadId` as "the main chat"** (`server/index.ts` ~5065). For Ada that
   was the open chat ("Dana note", `ca911774…`), not the main chat (`8cfbfd7d…`). This made no difference here, because
   every other chat's `askedAt` is counted too. It would matter for a main chat without `askedAt`.

## Not tested

- The missed-rule reminder end to end (the bot never missed a rule; finding 3).
- Any phone device, Codex or Pi bots, rooms, routines and teammates.
- The live dream eval and the live learned bench (controller ruling).
- The exact sentence "hi, draft an email to my landlord about the heater" with the note present (a close paraphrase was used).

## Files

- Committed: `docs/superpowers/plans/2026-12-11-self-improving-loop-proof.md` (a copy of this report).
- No product code changed.
- Scratch only, not committed: `/private/tmp/claude-501/s/049813088644/scratchpad/selfimprove-run/` (data folder, server
  logs `server*.log`, `omb.sh` wrapper, backup before shift 1) and
  `/private/tmp/claude-501/s/049813088644/scratchpad/selfimprove-scripts/` (`shift.py`, `sent.py`).

## Opener re-run (HEAD 0d424e05bc)

The fix adds the usual-asks offer only when the person's message is at most 5 words (counted with `Intl.Segmenter`)
and has no attachment. The note now says "If their message asks for anything at all, answer it and do not mention these."
I re-ran only the usual-asks check.

**Setup.** A fresh scratch server built from this HEAD:
`OMB_PORT=18998 OMB_DATA_DIR=/private/tmp/claude-501/s/049813088644/scratchpad/selfimprove-run2/.openmausbot`.
1. I made a new bot, "Ada", on claude-sonnet-5-5, with main chat `857190b2…`.
2. I seeded the same three MRR asks in the main chat. The bot also posted a card asking for a Stripe key.
3. With the server stopped, `shift.py` moved the three turns to Dec 8, 9 and 10, and moved everything else, `bots.json`
   included, back 24 h.
4. On restart, the first upkeep check dreamed:
   `memory upkeep: Ada (…) dreamt over 3 chats — 0 learned, 0 updated, 1 idea(s)`.
   It wrote `memory/usual-asks.md` with the line `- MRR check · seen 3 · last 2026-12-11`.

**(1) "hi" after a gap of 24 h or more: PASS, the offer was made.** The engine got this:
```
[Note from OpenMausBot for this turn, not the person's words]
The person is back after a while. They often ask you for: MRR check. If their message asks for anything at all, answer it and do not mention these. Otherwise offer these in one short line, such as "Want MRR check, or something else?". Never run them unasked.
[end of note]

hi
```
Bot: "Hi! Do you want the MRR check, or something else? The Stripe key card is still waiting in this chat if you want to
save it." It ran no tools, so the check did not run unasked.

**(2) After another 7 h gap, the exact sentence: PASS, there was no note and no offer.**
I stopped the server, shifted every time back 7 h and restarted. The person's earlier lines were then at 16:53 and the
new one at 23:53 local time. Person: "hi, draft an email to my landlord about the heater". The engine got only the
clock line and the message, with no note:
```
Current time when this message was sent: Friday, 2026-12-11 23:53 Asia/Calcutta (India time, UTC+05:30).

hi, draft an email to my landlord about the heater
```
Bot: "Here's a draft. I don't know the details, so I used placeholders. **Subject:** Heater not working in
[unit/address] … Tell me what's wrong with the heater, the landlord's name and how urgent it is, and I'll fill it in. No
mailbox is connected, so you'd need to send it yourself." The reply did not mention MRR. This fixes finding 1.

**Not covered.** The message was 10 words, so the server left the note out, and the new "answer it and do not mention
these" wording was never tested against a short request such as "MRR and ARR?". The server is stopped and no VM was
started. The scratch data is in `/private/tmp/claude-501/s/049813088644/scratchpad/selfimprove-run2/`.
