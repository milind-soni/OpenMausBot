# Self-improving loop: bots learn your routines and your usual asks

Status: approved 2026-12-11. Base: origin/main 8c52e7b820. Branch `feat/self-improving-loop`.

## Intent

After two weeks with a bot, the person should feel it knows them. Two behaviours make that concrete:

1. **Routines.** The person describes a recurring job once ("I'll give you a link; go through every slide and rebuild
   it in my design system, then we iterate"). From then on, giving the bare input is enough: the bot runs the whole
   routine without being told again. When the person corrects it mid-job ("make the headline smaller"), the routine
   keeps the fix.
2. **Openers.** A bot the person keeps asking for the same things ("MRR, ARR") offers them when the person opens a
   new chat: "Want today's MRR and ARR, or something else?"

The carousel bot and the to-do bot are examples. The behaviour is general: any bot, any recurring job, any repeated
ask. This is the Hermes "self-improving loop" (procedural memory from experience), adapted to MausBot.

## What exists on main (verified 2026-12-11)

MausBot already has all three Hermes memory kinds; the gaps are in what starts them and where their output goes.

| Piece | Where | Gap for this design |
|---|---|---|
| In-turn skill rule (`TASK_RULES_PROMPT`) | `server/system-prompt.ts:355-361`, loaded when skill authoring is on | Already tells the bot: when the person corrects its output or gives a lasting rule ("from now on…", steps), patch the task's learned skill in the same turn, or create one with `person_rules true`. Capture deliberately leaves such rules out of memory (`memory-capture.ts:101`). **So decision (a) is already the instruction; how often bots follow it is unmeasured.** |
| Background skill review, ported from Hermes | `server/skill-review.ts`, wired in `server/index.ts` ~5266-5320 | **Off by default** (`features.skillReview === true`). Starts only after `skillReviewSteps` (default 10) tool steps, on a tool that failed twice then worked (`review-signals.ts`), or `/refine`. The person's corrections and routine descriptions never start it; `review-signals.ts` says words never do, on purpose. |
| `/learn` and "save run as skill" | `server/skill-learn.ts` | On demand only. |
| Skill change receipts with Undo | skill_manage results, `skill-batch` host | Already shows the person each change. Reuse as is. |
| Capture: one model call per quiet 1:1 chat batch | `server/memory-capture.ts`, `memory-upkeep.ts` | Reads exactly the turns where corrections and routine descriptions happen, but files only facts (`kind: preference|fact|decision|outcome`). |
| Dream: one call over up to 20 recent chats; finds "recurring tasks and requests" and up to 3 `ideas` | `server/memory-dream.ts`, `memory-upkeep.ts` ~783-870 | Runs for **one bot only** (`proactive.dreamer()`: the owner bot, and only while its brief is on). Ideas go to the morning brief and expire after 24 h. Nothing reaches the bot's own greeting. |
| Auto-recall, placed in front of the turn's message | `server/recall.ts`, `server/index.ts` ~1176 | The right place to put an opener (keeps the cached prompt half stable). |

## Goals

- G1. A routine the person described or corrected once is followed the next time, from a bare input, with no
  re-instruction.
- G2. Corrections follow Omkar's decision **(a)**: the bot decides whether a fix is lasting, keeps it in the routine,
  and says so in one line with Undo ("Added to your carousel routine: smaller headlines").
- G3. Opening a new 1:1 chat with a bot that has clear usual asks gets one offer line naming them.
- G4. Works for every bot whose engine can run memory upkeep and skill review today (own quick text call, or the
  helper model).
- G5. Measured: evals prove G1-G3 before and after.

## Non-goals

- A separate "routines" object with exact triggers (approach B below).
- New time-based automations. The dream's existing `ideas` already suggest scheduling a repeated request.
- Changes to the memory pipeline itself (M0-M9 local branches, N1-N7). This design only adds signals and outputs.
- Sharing routines between bots or across a Team.
- New phone UI. Receipts and the opener are existing chat content; phone parity is a check, and any phone half goes to
  SupaMaus/mausbot-mobile.

## Anti-goals (a failure even if it technically works)

- Running a routine on input that was not meant for it. A wrong confident run is worse than asking.
- Keeping a fix silently, with no line in chat and no Undo.
- An opener that nags: on every message, on a chat that already asks for something, or again after "no".
- Learning from anyone but the person: teammates, webhooks, other bots, routine runs. Keep every existing trust rule
  (owner's own words, room rules, `keptSkills` for skills holding the person's own rules).
- Measurable growth of what loads every turn. Openers load only on a new chat's first turn; routines load as skills
  already do.

## Approaches

- **A. Build on the existing loop (chosen).** Turn the skill review on, give it two new reasons to run (a correction,
  a described routine), make skills name their input, and give every active bot a dream whose result feeds a greeting.
  Small diffs on parts that already work; reuses Undo receipts and trust rules. Risk: picking a skill from a bare
  input relies on the model; the eval measures it.
- **B. A new routines feature with exact triggers.** The app matches "an Instagram link" before the model sees the
  message. Reliable on bare inputs, but a second system beside skills, invisible to engines with native skills
  (Claude Code), with its own Undo and editor to build. Also link-specific, which Omkar ruled out ("the Instagram link
  was just an example").
- **C. Notes only.** Routines and usual asks as `MEMORY.md` lines. Smallest, but squeezes steps into one line inside a
  200-line budget, has no per-routine Undo, and is the weakest instruction a bot gets.

Omkar picked A (2026-12-11), and decision (a) for corrections.

On 2026-12-11 Omkar approved the design ("build it") and both of the recommended cost choices: skill review on by
default, and every active bot dreams nightly.

## Design

### Part 1: routines learn from what the person says

0. **Measure the in-turn rule first.** Part 3's cases run against main before anything below changes. Steps 2-3
   below are a fallback for turns where the bot did not follow `TASK_RULES_PROMPT`; if the baseline shows it follows
   reliably, they shrink to what the eval shows missing.
1. **Skill review on by default.** `skillReviewEnabled` becomes on unless `features.skillReview === false`, still
   behind `skillAuthoringEnabled`. Settings and `app_settings` (`bots.skillReview`) read the new default. Existing
   step threshold, failure backoff and caps stay.
2. **Two new review signals, found by capture, not by keywords.** Capture already reads each quiet 1:1 batch with a
   model call. Its answer gains two item kinds beside `preference|fact|decision|outcome`:
   - `routine`: the person described steps to follow for a kind of request in future;
   - `correction`: the person corrected how the bot did a recurring task, and did not tie the fix to this one item
     ("just for this one", "only here").
   Each carries `evidence` (the person's exact words), checked against the chat the way capture already checks
   quotes. These items are not filed as notes (capture's "leave task rules out of memory" line stays). Only from the
   person's own 1:1 turns: capture also reads room turns when Learn from group chats is on, and room batches never
   yield these kinds (my call: other people's and bots' lines are mixed in there).
   An item counts only when that turn has **no** skill receipt already, i.e. the bot did not follow the in-turn rule.
3. **The fallback goes through the bot, not the background review (decision a).** The background review may not
   rewrite a skill holding the person's own rules (`keptSkills`, `server/skill-review.ts:68-77`; a trust rule this
   design keeps), and a routine the person described is exactly such a skill. So a missed correction or routine is
   queued for that bot and placed, in the recall slot, in front of the bot's next 1:1 turn: one line quoting the
   person's words and telling it to record them per its skill rules before it answers. The bot is already allowed to
   patch person-rules skills from the person's own words, and its change shows the existing receipt with Undo. The
   queue holds at most 3 items per bot, drops an item after 7 days, and drops it once a skill receipt names that
   task. (My call: this keeps every trust rule and needs no second writer.) The background review keeps its existing
   triggers for learning from long tool-heavy work.
4. **Skills name their input.** `AUTHORING_STANDARDS` gains: the description and "When to Use" name what the
   person's message looks like when they want this, including a bare input (just a link from a named site, a file of a
   named type, a number). The 60-character description soft cap may need raising for this; the builder measures the
   skill index budget.
5. **A bare input runs the routine.** No new matcher. The eval decides whether the skill index alone is enough; if
   it misses, a follow-up adds a lookup that puts the matching skill's name in front of the message, in the recall
   slot.

### Part 2: openers from usual asks

1. **Every active bot dreams.** The dream runs for each bot with memory upkeep on and model steps available, at most
   once a night, only when it has at least `DREAM_MIN_CONVERSATIONS` new 1:1 chats since its last dream. The owner
   bot's ideas still feed the brief as today. Team Cloud stays out: its dream source is empty on purpose
   (`server/index.ts:5077`) and opening it is a separate privacy decision (my call).
2. **The dream returns usual asks.** Its JSON gains `usual`: at most 3 short asks the person made in at least three
   separate conversations with this bot (days of any of its 1:1 chats, see 4), each with `from` (the chats) and `evidence` quotes, checked by
   `memory-fact-checks.ts` like `learned`. An ask the person turned down when offered is dropped.
3. **Stored where the person can see and edit it, merged across dreams.** The bot's topic file
   `memory/usual-asks.md`, journaled and undoable like every upkeep write, not loaded every turn. A dream window holds
   only the chats since the last dream, so each dream merges into the file instead of rewriting it: each ask keeps
   its chat count and last-seen date; an ask reaches the opener at 3 chats; it drops after 30 days unseen or when the
   person turned it down when offered (the dream reports declines as it reports `outdated`). (My call on numbers.)
4. **Offered when the person comes back.** Omkar's words: "whenever I say hi, next time". So the trigger is coming
   back, not a new chat: the person's first message in any 1:1 chat with this bot, main chat included, after at least
   6 hours without a message from them to this bot (my call on the number). Not rooms, routine runs, hand-offs,
   webhooks or another bot's turns. The usual asks go in front of the message in the recall slot, opened by a line
   telling the bot: if the message does not already ask for something, offer these in one line; never run them
   unasked. Usual asks are learned from every 1:1 chat with the bot (Omkar, 2026-12-12: "should happen on any
   thread"). Facts keep the per-chat boundary: a chat other than the main one keeps its own notes
   (`thread-notes.ts` `createThreadScope`), so the dream reads it marked `scoped`, and a `learned` or `outdated` item
   citing a scoped chat is dropped in code (`memory-fact-checks.ts`), in `runDream` and in the eval scorer alike.
   `usual` and `declined` may cite any chat. Rooms, routine runs and automated lines stay out.

### Part 3: proof

- `evals/runners/run-learned-skill-bench.ts` gains cases: a setup chat describing a routine, then a new chat with
  only the input; a correction mid-job, then a second job that must apply it; a "just for this one" correction that
  must not stick; an input of the wrong kind that must not run the routine.
- `evals/dream/cases.json` gains usual-ask cases, including asks in only two chats (no output) and a declined ask.
- One opener case: seeded chats, a dream, then "hi" must get an offer naming the asks, and "hi, draft an email" must
  not.
- Run before and after; report scores to Omkar.

## Constraints

- Nothing is pushed without Omkar's go. Phone halves go to SupaMaus/mausbot-mobile.
- Engines without a quick text call (Pi, Muse Code) get this only with the helper model, as today.
- Helper model data rules unchanged: per-bot `helperModel: false` still keeps a bot's jobs off it.
- Prompt budgets measured by existing budget tests must stay within their caps.
- Main moves hourly: small PRs, merge main before pushing.

## Suggested PR order

1. Evals first (Part 3 cases, scoring today's behaviour as the baseline).
2. Skill review default on + skills name their input (Part 1.1, 1.4).
3. Capture signals → next-turn reminder, only where the baseline shows the in-turn rule missed (Part 1.2, 1.3).
4. Every bot dreams + usual asks + opener (Part 2).

## Left to the builder

Exact JSON field names and prompt wording; the description length cap; the usual-asks file name; whether phones need any change to
show the opener and receipts (check, then mausbot-mobile if so).
