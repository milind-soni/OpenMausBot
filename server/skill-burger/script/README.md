# Script Skill Burgers

A script Skill Burger is an ordinary skill whose `references/script.md` holds one ```` ```js ```` block: a program that
does a job step by step. `run_workflow` runs it by the skill's name, on every bot, alongside saved (recorded) Skill
Burgers. When a saved burger and a script skill share a name, the saved burger runs.

Programs run in [psychoscript](https://github.com/anomalyco/psychoscript) (MIT, pinned at an exact version). It is a
confined JavaScript interpreter whose runs can be saved to bytes while they wait, and resumed later in any process.

## Who can write one

- **Bots write scripts with `skill_manage`,** like any skill. The person sees the whole program on the skill approval
  card, which shows every reference file in full, bound to its hash, before it can run. Every later change is approved
  the same way.
- **Under Full access, skill authoring is approved without a second card.** At that level the bot's own commands and
  edits also run without asking, so a script is never allowed more than the same calls made directly.
- **Only skills on for the bot, as reviewed, are read** (`skill.ts`).

The bundled `script-burgers` skill teaches bots the API, and `run_workflow`'s description points to it.

## How a run works (`run.ts`, `burger.ts`)

- **`step.app`, `step.shell`, `step.browser` and `step.file`** go through the same executors as saved burgers
  (`../executors.ts`): the connectors gate, the bot box, the cloud computer's route, the conversation folder. They are
  never marked idempotent, so psychoscript refuses to save a run while one is under way, and a resume never repeats one.
- **`ask.ai` and `ask.decide`** are durable calls. The run saves itself, and the bot is handed the question in the same
  envelope saved burgers use (`requiresInput`, `resumeToken`). A decide answer must be one of its cases; a wrong one
  is refused and the run keeps waiting.
- **Each step shows in the chat as an activity row** marked as this run's, so a finished run is never offered as a new
  burger. The burger card doesn't draw script runs yet.
- **Limits:**
  - 60 s per step;
  - 15 min of active time per run (waiting on the bot doesn't count);
  - 512 KB of output;
  - 4 MB for a paused run (past that, the run ends with `SaveFailed`).
- **Cancelling the turn stops the run.**

## Paused runs (`state.ts`)

- **Sealed:** one file per run, HMAC-SHA256 under a key kept beside the runs. psychoscript checks a saved run's code
  against its hash, but not its data, and a probe showed an edited step output being used on resume. So the whole
  record is sealed: the bytes, the journal, the args, the owner and the program.
- **Taken once, by the bot that started it, within a day,** like saved burgers' runs.

## Updates (`run.ts`)

A run saved by one psychoscript version is refused by any other. Every step outcome and answer also goes in a journal
kept with the run, keyed by step id and call count (`ticket#2`) and the hash of what was asked. When the bytes can't be
resumed, `replayScript` runs the program again from the top and answers each journaled call from the journal. A
program that takes another path on replay (it read the clock, say) is stopped before any step runs again.

## Tests

- **`run.test.ts`** covers:
  - pausing and resuming, including across processes;
  - loops and parallel asks;
  - a save requested while a side effect is under way;
  - caught and uncaught failures;
  - replay, a caught failure on replay, and a replay that takes another path;
  - confinement, the time limit, cancelling, and the size limit.
- **`burger.test.ts`** covers the `run_workflow` routes end to end, reading a script out of a skill, and the sealed
  take-once store.

## Not yet

- Teammate hand-offs (`ask.team`) and computer steps inside scripts.
- Long cloud-computer jobs as durable calls (`vm.job`).
- Burger-card rows for script runs.
