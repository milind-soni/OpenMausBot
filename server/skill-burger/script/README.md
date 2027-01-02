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
- **`vm.job`** runs a long command on the cloud computer in the background (Jobs, below).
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

## Jobs (`vm.job`)

- **Started once.** A job is a durable call: its `start` launches the command through the cloud computer's `exec` with
  `background: true`. psychoscript won't save a run while a start is under way. The start goes in the journal, with
  its process id, before the run can pause, so a replay never launches a second copy. A start that may or may not have
  happened (no process id, a late answer) is journaled as a failure for the same reason.
- **Checked outside the program.** While a run waits only on jobs, each `run_workflow` call checks them for up to
  `JOB_CHECK_SECONDS` (25 s) without resuming the program, so waiting costs the run none of its 15 minutes. A job that
  ends is answered into the program like an ask; a non-zero exit or a lost job throws a `StepFailed` it can catch.
- **The bot checks back.** Nothing wakes the bot when a job ends, so it is handed a `job` step: check again with
  `resume`, or tell the person and stop. When an ask is open too, the bot gets the ask first, and its response answers
  only that ask.
- **One caller checks the jobs.** A resume keeps the same file lease through every check. Cancellation during a check
  releases the pause. After a crash, a restart can recover the latest sealed checkpoint without starting a job again.
  A step interrupted before its result was recorded replays as a failure so the program can handle the uncertainty.
- **How it ended, kept on disk.** The command runs in its own shell under `$HOME/.skill-burger-jobs/<run>-<call>`,
  which keeps its exit code and output. The computer's disk outlives it sleeping and forgetting the process, so when
  `exec_status` says lost or unknown, that folder is read instead. No exit code there means the job really was lost.
- **Cloud computers only.** A VM or VPS desktop runs commands only to their end, so `vm.job` refuses there and points
  to `step.shell` with `where: "vm"`. The computer stays on for a background command for up to two hours, so that is
  a job's practical limit. Cancelling a turn stops the program but not a job it started.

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
- **`job.test.ts`** covers `vm.job`: starting once and checking back; one-call jobs; caught, uncaught and lost
  failures; an ask and a job open together; a replay that never starts a job twice; a cancelled check; a refused start;
  the job's shell wrapper run for real with `sh`; and reading the disk once the computer forgot the process.
- **`burger.test.ts`** covers the `run_workflow` routes end to end, reading a script out of a skill, and the sealed
  take-once store.

## Not yet

- Teammate hand-offs (`ask.team`) and computer steps inside scripts.
- Waking the bot when a job ends, rather than it checking back.
- Burger-card rows for script runs.
