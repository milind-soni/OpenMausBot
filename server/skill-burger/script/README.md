# Experiment: Skill Burgers as psychoscript programs

Not wired into anything. Nothing outside this folder imports it, and `run_workflow` still uses `runner.ts`.

[psychoscript](https://github.com/anomalyco/psychoscript) (MIT) is a confined JavaScript interpreter from the OpenCode team. A program in it can reach only the functions the host gives it. A run can be saved to bytes while it waits and resumed later, in the same process or another.

This prototype runs a saved Skill Burger as such a program.

## How it works

- **`compile.ts`** turns a saved burger into plain JavaScript, one line per step.
  - Conditions and cases become `if`.
  - Piped values become `pick(out.step, "path")`.
  - Values are never spliced into the source: every literal goes through `JSON.stringify`.
  - A burger written by hand can also loop, catch a failed step, or ask the bot about several things at once.
- **`run.ts`** runs a program against the same `StepExecutors` as `runner.ts`. There are two kinds of call:
  - **`step.*`** (app, shell, browser, file): ordinary host calls, never marked idempotent. psychoscript refuses to save a run while one is under way, so a save never cuts a step in half and a resume never repeats one.
  - **`ask.*`** (ai, decide, team): durable calls. The run saves itself and the host gets what the bot must answer, by key. `resumeScript` goes on once the answers are in.

## What the tests show (`script.test.ts`, 14 tests)

- **A real burger works end to end.** The support-triage burger compiles, runs, pauses at its decide step and again at its AI step, and finishes. Each side effect ran exactly once.
- **Rules decide without the bot.** A decide step whose rule holds never pauses.
- **Resuming works across processes.** One run went through three processes: started here, then resumed twice in child processes. Each side effect ran once across all three, counted through a shared call log.
- **It can do things a step list can't:**
  - loop over messages;
  - ask about all of them in one pause (`Promise.all`);
  - file one ticket each;
  - catch a failed step and fall back.
- **A save waits for a side effect to finish.** A save requested while an app call is under way waits for the call, and the resume doesn't repeat it.
- **It is confined.** `fetch`, `require("fs")`, `process`, `eval` and `new Function` all fail. `while (true) {}` stops at the run's time limit, which counts active time only, across resumes.
- **The upgrade fallback works.** After an update, the program is re-run from the journal and reaches the same pause without repeating a step. Loop calls are counted apart (`note#1`, `note#2`).
- **Every step kind except computer** compiles and runs. Saved default args apply, as `runner.ts` fills them.

## What the experiments found

1. **A saved run's data can be edited, so it must be sealed.** The bytes are plain JSON. psychoscript checks the program's own code against a hash: an edited literal was refused with "Source main does not match its hash". But a value that came from a step was not protected: an edited email subject was used and sent on resume. `run.ts` therefore seals saved runs with HMAC-SHA256 under a server-only key and refuses any other seal. The bot must only ever get a run id, never the bytes.
2. **Every version bump strands paused runs.** A run saved with 0.12.0 is refused by 0.11.0 ("saved by another psychoscript build"), even though the opcode hash was identical; the version alone decides. psychoscript shipped 0.5 to 0.12 in four days, and MausBot ships often too. The step journal (`deps.journal`) is the way back: keep it beside the saved bytes, and when the bytes can't be resumed, re-run from the top answering every journaled step.
3. **A run resumes on another machine.** A run saved on macOS (arm64, Node 26) resumed with the same result in Linux containers: arm64 and x64, both Node 24.
4. **Boat VMs can sleep while a run waits.** The run's state lives on the MausBot server, not in a process on the VM. A burger waiting hours on a teammate doesn't need its cloud computer awake. Boat keeps the disk across sleep but not processes, so this matters.
5. **Cost.** For a 38-step run:

   | Step outputs | First pause | Saved size | Resume |
   |---|---|---|---|
   | 1 KB each | 37 ms (includes the runtime's warm-up) | 55 KB | 3 ms |
   | 50 KB each | 6 ms | 1.9 MB | 6 ms |
   | 500 KB each | — | 19 MB, over the 4 MB cap | — |

   A saved run holds every step's output. The 500 KB case now fails at once with `SaveFailed`; it used to hang, which a test caught.

## Before bringing it in

- **Wire it in.** Store sealed bytes plus the journal where `RunState` lives today, and wire `run_workflow` resume tokens to run ids.
- **Make a resume one action.** Fall back to journal replay on `SnapshotError`, and pin the psychoscript version so a bump happens on purpose.
- **Finish computer steps.** They don't compile yet, and they need `ComputerStepDeps`.
- **Restore the card's detail.** Card events (`started`/`ended`) exist, but the run card's per-step detail (check verdicts, teammate replies) isn't wired.
- **Handle words-only checks.** A check with a rule is enforced in the program. A check with words only isn't, because the bot judges those today.
- **Keep saved runs small.** Keep only the outputs later steps read, for example by dropping big outputs the program no longer needs.
- **Credit the licences.** Add psychoscript and acorn (both MIT) to `third_party/` per `LICENSING.md`.
- **Watch what's still missing upstream.** There's no memory or step limit (only time), and one slow regular expression can't be interrupted.
