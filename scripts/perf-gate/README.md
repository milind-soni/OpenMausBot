# Performance gate

```bash
pnpm perf:gate
pnpm perf:gate --looks
pnpm perf:gate --desktop
pnpm perf:gate --base v0.1.216
```

The first command compares this checkout with the commit it branched from. `--looks` also compares what both pages look like.
`--desktop` also starts the app itself on both sides. `--base` takes another branch or tag: the gate measures the commit
where this checkout left it.

The gate builds the page of both sides, streams one long reply into a real page three times on each, in turn, and compares
the medians of what was counted. On an M4 Pro it takes three minutes, `--looks` one more. Nothing of yours is opened: each
run has its own server, a temporary data folder and a stand-in engine. Leave the computer alone while it runs, because the
number of React commits depends on when frames are drawn. `--rounds 1` only shows that the command runs: one run a side called
main worse than itself in 5 of 100 comparisons, three did in none. It runs on macOS and Linux. Ubuntu from 23.10 does not let
a downloaded Chrome or Electron build its sandbox until you allow it: `sudo sysctl -w
kernel.apparmor_restrict_unprivileged_userns=0`.

**Counters decide, times never do.** Server events, file writes, disk syncs, database statements, React commits and rendered
components are counts. Times and memory move by 18 to 60 % between identical runs, and a run that takes longer counts more of
the timers that come round. These are printed, and a higher one is a reason to look.

**Work that is done once for each drawn frame is judged by frame.** A slow computer leaves frames out, and a page that costs
less leaves out fewer, so its animation callbacks, style passes and layouts add up to more. `perFrame` decides, the totals
are printed. A slow computer also does more in each frame that it draws, so this work is compared with the other side only:
`budgets/` gives its slack, but no limit.

## What makes it fail

| Word | Meaning |
|---|---|
| `BROKEN RUN` | A run ended early or did not settle, its page did not show the whole answer or showed nothing of it while it came, or a step in the app's window did not happen |
| `BUSY` | The page did more in each frame or rendered more often, but the base's own runs drew very different numbers of frames, so something else used the computer. Close it and run the gate again |
| `WORSE` | A counter rose by more than its slack, or by more than 5 % when it has no budget yet |
| `OVER` | A counter is above its budget, even when it did not rise much against the base |
| `NEW` | Work that the base never does: a timer, a written file, a kind of server event. A timer of the server, or one that comes round, counts from five times in a run, and a server timer that moved to another file is a new one. When a change adds it on purpose, say so in the pull request |
| `GONE` | A counter that has a budget is missing or 0 in every run, and the base still has it. A page that does nothing must not look fast. When a change removes it on purpose, name it with `--gone`. When the base has lost it too, `gone?` is only printed. On main itself it says that the budgets are old |
| `WORSE` in the app's window | `--desktop`: every run of the change is worse than every run of the base, and the median by more than a tenth and by more than a person notices |
| `DIFFERS` | `--looks`: a computed style differs, or more than ten pixels, or one pixel by more than 8 steps of 255: a few single pixels vary between two draws of the same page. When a change does that on purpose, say so in the pull request; `--ignore=will-change` leaves one CSS property out. A CSS variable is not compared, only the properties that read it. Both pages get their data from this checkout's server, so the base's page can break there when a change renames what the server sends |

A counter that never moved in the learning runs has no slack: it fails when all three runs of the change are above every run
of the base, and after a repeat when four of the six are, so one run without the loss does not hide it and three unlucky ones
do not decide. A size in KB must be higher by more than 0.2 KB and 2 %, because ids and dates vary in length, and one that
moved by less than that did not move. For every other counter the slack is three times the spread of the learning runs. When
something looks worse, the gate makes three more runs a side by itself and judges all six. When a run is broken or the
computer was busy, it makes three new ones a side and takes only those. A look that differs is taken once more and has to
differ again: a row of the chat mounts its buttons when it passes under the pointer, and which rows do so varies.

## The app's own window

`--desktop` starts Electron with the app's main process, its own server process and its real window, three times on each side
in turn, on test data in a temporary folder. The window scrolls a chat of 300 messages to its top and back, switches between
two chats and lets a long reply stream twice. What a person waits for or sees decides:

| Number | Least difference that counts |
|---|---:|
| Until the messages show in the window; the longest wait for the server meanwhile | 50 ms |
| From Enter until the bot starts | 100 ms |
| A switch to another chat | 10 ms |
| Scrolling and a long reply: frames over 33 ms; the longest frame | 5 frames; 35 ms |
| Until the long reply has ended; the longest stop of the main process meanwhile | 500 ms; 100 ms |
| Until the app has quit | 100 ms |

These are times, so the rule is another one than for counters: all runs of the change must be worse than all runs of the
base. With three runs a side main came out worse than itself in 3 of 1,000 comparisons, with `--rounds 1` in 28 of 100.
Processor time is only printed, because a Mac with little to do gives a process slower cores, and the same work then takes
longer. The longest wait can belong to a request that nobody waits for, so its address is printed too. Both sides run
in this checkout's Electron, so a change of its version shows nothing here.

It needs a screen, takes six minutes more and writes `dist/` and `dist-server/` of this checkout. On a Mac the window stays
behind the others and never takes the keyboard. On a Linux computer without a screen, give it a virtual one:

```bash
xvfb-run -a -s "-screen 0 1600x1000x24" pnpm perf:gate --desktop
```

No CI job runs it: run it before a change of `src/`, `electron/` or the server's start is merged. For a larger workspace or a
cold start, run `scripts/bench-launch.mjs --session` with `--seed 150,300,2000` or `--cold` by hand and give its reports to
`window-compare.mjs`.

## Budgets

`budgets/` holds one file for each platform, because the same work writes and syncs files differently on each system:
`linux-x64.json` belongs to the CI runner, `darwin-arm64.json` to a Mac. The gate takes the one of the computer it runs on.
The first `linux-x64.json` comes from another computer with 16 cores: learn it again without `--keep`, from the runner's own
runs of main. Learning takes at least six runs, because three often agree by chance: the `perf-gate` artifacts of two nights
on the runner, one `pnpm perf:gate --rounds 6` on main anywhere else. A pull request does not touch these files: if each one
learned them again, every loss would become the new budget. After a gain or a removal is on main, learn both files again in a
commit of their own.

```bash
node scripts/perf-gate/perf-compare.mjs --keep scripts/perf-gate/budgets \
  --learn head-1.json,head-2.json,head-3.json,head-4.json,head-5.json,head-6.json > new.json
```

`--keep` refuses a higher limit for a counter and never makes its slack smaller, so a gain stays and chance does not. A
merged change that does more on purpose is over its budget from then on: raise `today` of that counter by hand, for each
platform, in a commit that gives the reason. Leave `--keep` out only when the runner itself has changed: its numbers may be
higher for the same work. Learn from one version only. On main the gate writes `head-*.json`; next to a change's
`head-*.json` stand the `base-*.json` of main, and the difference between the two would become slack. A `look-*.json` is no
run. On a platform without a file the gate stops with `NO BUDGETS` after its runs: learn from their reports.

## What it does not see

One scenario (`stream` of `scripts/bench-desktop.ts`), one window, one person, a stand-in engine. Work that the server gives
to a worker thread or to another process is not counted, and SQLite's own reads and disk syncs are not either, only the
statements that write. A change to another part of the app needs its own counted-work test beside the code: count rows,
reads, writes or calls at one size and at four times that size. `--looks` compares seven states of a one-to-one chat in five
looks: the light skin, the dark one with less motion, the dark one in advanced mode, the width of a phone, and right to left.
The other fifteen skins are not compared. A change to another screen first adds a state for it to `compare-looks.ts` and
checks that a planted fault there is found.
