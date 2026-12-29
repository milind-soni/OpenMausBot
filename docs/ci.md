# CI job selection

Every PR still runs the workflow, its `static` job and the `CI` gate: locale
validation, lint, the announcements file's check
(`scripts/check-announcements.mjs`, which installs download from main within
the hour, so it fails on any invalid edit), the CI-selection tests, the
verification-documentation checks and the source guards always run. Selection never skips the entire
workflow. The source guards are the tests that only read the source (the
vocabulary and locale checks, the size and route ratchets, and the like): they
take seconds, and they run in `static` only, so a change that breaks one fails
before the run asks for its runners. The vitest shards and subsets leave out
exactly those files and the CI-selection tests (`SOURCE_GUARDS` and `CI_TESTS`
in `scripts/ci-scope.mjs`, given to `vite.config.ts`'s exclude as
`OMB_VITEST_SKIP`); `scripts/ci-workflow.test.ts` holds the static steps' lists
equal to them.

`scripts/ci-scope.mjs` sorts a pull request's changed files (a local
merge-base diff, rename detection off, so a moved file selects its old path
too) into areas, and runs only the jobs some area can affect:

| Area | Paths | What runs |
| --- | --- | --- |
| docs | `*.md` at the root, everything under `docs/` and `apps/docs/`, `.github/FUNDING.yml` | lint, the docs tests (the four vitest files that read the docs) on Linux |
| locales | `src/locales/*.json` except `en.json`, `src/locales/*.test.ts` | the build, the locale tests: every `src/` test and `scripts/generate-locale.test.mjs` in two Linux shards, with the Electron node tests |
| web | the rest of `src/`, `public/`, the root `*-preview.html` pages | the build, the renderer tests (every `src/`, `scripts/` and `electron/` test, the `*.ui.e2e` journeys, and the tests elsewhere that load or read a renderer file, `RENDERER_TESTS_ELSEWHERE`) in two Linux shards with the Electron node tests, the renderer smoke, the performance counters |
| web shared | `src/locales/en.json`, `src/locales/index.ts`, `src/testing/all-locales.ts` | the build, the eight Linux shards, the renderer smoke, the performance counters |
| script tests | `scripts/**/*.test.*` | the Linux tests (and Windows', see Windows), and a job that runs the changed test itself (`JOB_TESTS`: the renderer smoke, browser identity) |
| performance gate | `scripts/perf-gate/`, `scripts/bench-desktop.ts`, `scripts/testing/bench-*` | the Linux tests, the performance counters |
| CI selection | `scripts/ci-scope.mjs`, `scripts/ci-import-graph.mjs`, `scripts/ci-version-bump.mjs` | the Linux tests, and Windows only for a changed line of `ci-scope.mjs`'s code (Windows below); `static` runs their own tests |
| server | `server/`, `shared/`, `enterprise/`, `companion/`, `evals/`, `skills/`, `deploy/`, the composio broker, the Dockerfile, and the renderer files the server or a smoke loads | the performance counters, the build, the Linux tests the change reaches (Affected tests below; Windows', see Windows), packaged server, open-source edition, the macOS smokes; browser identity and the browser driver only when the change touches a file their tests load (below) |
| Windows computer control | the `electron/` modules that start computer control and lend a PC's screen: `cua`, `cua-failure`, `cua-connection`, `capabilities`, `screen-status`, `shared-cua-connection`, `shared-computer-access`, `lent-screen-tools`, `lent-screen-failures`, `paced-typing` | the same as desktop, and Windows CUA |
| desktop | the rest of `electron/`, `build/`, `electron-builder.yml`, `index.html` | the same as server, and the Linux package and the renderer smoke |
| control plane | `cloudflare/control-plane/` | the control-plane job |
| announcements | `announcements/`: the cards file, its JSON Schema and pictures | nothing beyond `static`, which validates them |
| GitHub | `.github/` workflows other than `ci.yml`, `CODEOWNERS`, the issue and pull request templates, `.github/release.yml` | nothing beyond `static`: no CI job runs them, the other workflows run on their own paths, and `static`'s tests read the ones CI depends on |
| everything | anything else: `.github/workflows/ci.yml`, `package.json`, the lockfile and workspace, tsconfig, vite and vitest config, `third_party/`, other `scripts/` code, unknown paths | every job |

`static` also validates `server/model-manifest/model-manifest.json` with `scripts/check-model-manifest.mjs`: installs
download that file from main within hours of a change, so it is checked on every event and fails on any invalid edit.

The build is the `build` job: typecheck, Electron syntax check and UI build,
about three minutes, beside the shards rather than ahead of them. Several areas
run the union of their jobs. Why the mapping is what it is:

- The server imports a few renderer files (`SRC_OUTSIDE_RENDERER`), and the
  renderer imports Electron modules, so a server or desktop change can affect
  the renderer smoke, and those renderer files count as server.
  `scripts/ci-scope.test.ts` holds the list equal to the import graph.
- The advisory performance job compares streaming work and rendered output
  with the merge base. Run `pnpm perf:gate --looks` locally to reproduce
  it. The [benchmark guide](../scripts/perf-gate/README.md) explains the
  reports and the separate Electron measurements.
- The macOS smokes run the packaged server inside Electron (approval modes,
  app frames, phone relay, login handoff), so a server change runs them.
- A renderer change runs no Windows or macOS shard: the renderer's tests read
  the platform from the desktop bridge, never the host. Neither do the behavior
  evals and the mascots' shapes, so the Windows shards of a pull request and of
  main leave all three out (`WINDOWS_FULL_LANE_TESTS`), which was a fifth of
  their time. In the 30 days before December 25 2026 those tests failed 47
  times on Windows alone, and found nothing the server's tests there did not
  find in the same run. The full lane (nightly, and before every release) runs
  them on Windows and macOS.
- Browser identity and the browser driver run on a server change only when it
  touches a file their tests load. They count only what their tests load
  themselves: the closure stops at `server/index.ts`, so a change that reaches
  them only through the server a fixture starts leaves them to main and the full
  lane. `jobReach` in `scripts/ci-scope.mjs` follows the import graph from each
  job's test files (and every test's setup) at the PR's commit, with the paths
  code names beside it (`new URL("./x", import.meta.url)`, `join(ROOT, ...)`): a
  change runs the job when it touches a file they load, a file other than code
  beside one (something read by its path), or the Dockerfile for the driver's
  container leg. The browser driver loads about a fifth of the server and
  browser identity the launcher and its harness. `scripts/ci-scope.test.ts`
  fails when the driver's code starts a new Node process the graph has not been
  checked to follow. A test file a job runs selects that job whatever its area.
  The macOS smokes, the packaged server and the open-source edition start the
  whole server, so every server change runs them. The packaged Linux app and the
  renderer smoke run on a pull request for a desktop or renderer change (or a
  change to the renderer smoke's own tests); a server change leaves them to
  main's push run (the renderer smoke) and the nightly run and release lane
  (both).
- A renderer change runs the renderer's tests on two shards instead of the
  whole suite on eight. Every test loads `src/testing/all-locales.ts` and
  `src/locales/index.ts` (vite.config.ts's setup), and tests across the server
  read English, so those three files run the eight shards.
  `scripts/ci-scope.test.ts` fails when a test outside `src/`, `scripts/` and
  `electron/` loads or reads a renderer file without being listed. A change to
  both the renderer and another catalog runs the eight shards, since both
  subsets would run every `src/` test.
- English (`en.json`) is the text every test reads, so it is web shared. Other
  catalogs are read only by `src/` tests, the locale generator's test and an
  Electron node test; `scripts/ci-scope.test.ts` fails if another test starts
  reading them, or the docs, without being listed.
- Windows CUA starts computer control the way the installed app does and
  takes a Cloud's first look at the PC through the lend path, so a change to
  those Electron modules runs it, as do `scripts/` and dependency changes. The
  Linux ARM64 cloudflared installer tests only its own script and pinned
  download.

## Lanes: pull requests, main and the full lane

Only pull requests use the areas. Every other event runs one of two fixed
sets (`laneOf` in `scripts/ci-scope.mjs`):

| Event | Lane | What runs |
| --- | --- | --- |
| `pull_request` | its areas | the table above, with the Linux tests its change reaches (Affected tests below), and Windows jobs only for a change that can break Windows (Windows below) |
| `push` to main, `merge_group` | main | static (lint and the CI checks), the build, the eight Linux and four Windows shards with the Electron node tests (every test file on Linux; Windows leaves out the renderer's, the evals' and the mascots'), the macOS smokes job, the Linux and Windows packaged server smokes, the open-source edition, the renderer smoke and Linux and Windows browser identity; the control plane and the broker deploy when the push changes what they read (below) |
| `schedule` (nightly, 21:17 UTC), `workflow_dispatch` (manual runs, the release branch's CI that `prepare-release.yml` starts, and the release lane) | full | every job on every platform: also the Windows and macOS shards, the Windows packaged server and Windows CUA smokes, Windows and macOS browser identity, the browser driver on all three, the Linux package and the Linux ARM64 installer |

The main lane runs Linux, Windows and one macOS job. The macOS shards, the
Windows CUA smoke and every smoke that needs a second macOS runner wait for
the night or a release. A change that breaks only Windows shows up in its own
PR when it can (Windows below), and otherwise in main's run after it merges; a
change that breaks only macOS shows up in the nightly run or in the release
lane, which only an emergency `ship_without_ci` release skips.

- A push to main is scoped by its own commits (`before..after`): docs only
  (root Markdown, Markdown under `docs/`, `.github/FUNDING.yml`), or a
  `package.json` change that only bumps `"version"` (the release bump), skips
  the runtime jobs. A push that changes only the renderer, translations, docs,
  announcements, the relay or another workflow (`NARROW_ON_MAIN`) runs what a
  pull request runs for those areas, with every one of its Linux tests and no
  Windows job: none of the jobs it leaves out can see the change. From December
  12 to 24 2026 that was 132 of 743 merges. Both happen only when the commit
  before the push has a CI run of its own that was not cancelled; that run
  answers for its changes, whether it is red, green or still waiting. Every
  other push runs the main lane, and the nightly run tests the result on every
  platform.
- A push to main runs the control-plane job, and so the composio broker deploy
  after it, only when its own commits change what they read (`deployReach`):
  a file under `cloudflare/`, a file the broker or the control plane loads
  (typecheck included: `shared/grok-link.ts`, the E2E vectors and the like), any
  file but code beside one, or `package.json`, the lockfile or the workspace.
  About one main commit in fifteen did in December 2026. Every other push leaves
  them to the nightly run, which checks and deploys the broker whatever changed,
  so the Worker is at most a day behind a change the graph missed, as it already
  was for a main run cancelled before the deploy.
- A push whose commit already passed the `CI` gate in a merge group runs only
  the control-plane job (the broker deploy needs it). The merge queue lands
  its group's own commit, so the merge group's run tested exactly what the push
  brings; `ci-scope.mjs` reads that run's gate job, which can pass before the
  run's last job has finished.
- Merge groups always run the main lane, whatever they change. Empty or
  unreadable push diffs, and a commit whose CI cannot be read, fall back to the
  main lane; a pull request whose diff cannot be read falls back to every job
  on every platform.

The single `CI` gate keeps the existing required dependencies, and adds
`build`. `static` outputs the selected job ids; the gate wants each required job to have passed
when it was selected and to have been skipped when it was not. Failures,
cancellations, a missing or malformed selection and unexpected runs or skips
fail the gate. Advisory jobs remain advisory. A new push to a PR cancels that
PR's older run (see Main and releases for every other group).

The separate shared-terminal smoke workflow is manual-only: its tests already
run in the Windows Vitest/Electron jobs.

## Vitest shards

Linux runs eight shards, Windows four and macOS five (the full lane only);
`scripts/ci-scope.mjs` builds the matrix. GitHub runs 40 of this account's
jobs at once, and that queue, not the slowest shard, is most of what a run
waits for: in December 2026 a push to main waited up to 90 minutes (median)
for a runner, for shards of at most 18. So the number to keep down is a run's
runner minutes. Every job also spends 40 seconds (Linux) to 90 (Windows)
setting up, which more, shorter shards only add to.

**Files at once.** A Linux or Windows shard runs four files at a time
(`VITEST_WORKERS`, `OMB_VITEST_WORKERS` in `vite.config.ts`), one for each of
the runner's vCPUs. macOS shards run two files at a time. Local runs default to one.
So that files side by side never share a port, each worker picks from its own
(`server/testing/worker-port.ts`); a test that picks a port some other way can
meet another file's. Files share the runner's CPU, so test and hook
timeouts double there, as on Windows (`server/testing/host-timeout.ts`).
The static job's CI checks and source guards also run four files at a time,
because every other job waits for that job.

**One server bundle.** More than 500 test files start a real server, and
loading its thousand source files was half the processor time of each start, on
runners whose processor is the limit. The shards set
`OMB_TEST_SERVER_BUNDLE=1`: `server/testing/build-server-bundle.ts` bundles the
server once per run, as the app's is bundled, and
`server/testing/server-bundle.ts` starts that bundle wherever a test starts
`server/index.ts`. The bundle lives in a folder nothing packages, and where the
server asks whether it runs from its sources
(`import.meta.url.endsWith(".ts")`, the one way to ask),
`scripts/bundle-server.mjs` answers yes in it: a built server counts itself as
an install and registers with live services.
`server/testing/test-server-contacts.e2e.test.ts` fails when a test's server
asks for anything but two public files. A server started with a hook that
rewrites one of its modules, or with a prelude that imports one, runs from the
sources. So does every server of a run without the variable, which is what a
local run wants: its stack traces name the source files.

**Temp folder on Windows.** Tests write many small files and flush databases.
A flush takes about 3 ms on a Windows runner's `C:`, where its temp folder is,
and 0.2 ms on `D:`, so the job moves the temp folder there and keeps the short
(8.3) form of its path, which product code has to cope with.

**Which files run where.** Linux runs every file. Most e2e files drive
OMB's own logic through a real server and fake engines, which is the same on
every OS, and they were 70% of a Windows shard's time, so only Linux runs
them: the Windows and macOS shards set `OMB_VITEST_E2E=host`, and
`vite.config.ts` then leaves out every e2e file not listed in
`scripts/testing/host-e2e.ts`. The list keeps an e2e file on every host when
it has a test that never runs on Linux (Auto on the person's own desktop, the
built-in Mac voices) or depends on the OS (PowerShell and Windows process
trees, junctions, a running process's folder, Windows paths, Chrome behind the
egress gate). A new e2e file with a test Linux skips fails
`scripts/testing/host-e2e.test.ts` until it is listed. Every unit and API test
file runs on every host too, but for the renderer's, the evals' and the
mascots' (`WINDOWS_FULL_LANE_TESTS`), which Windows runs in the full lane
only. The packaged-server, Windows CUA host, browser identity and browser
driver jobs are separate and unchanged.

**Balance.** Vitest's own `--shard` deals out equal numbers of files, and in
October 2026 that put three of the four slowest e2e files in one shard.
`scripts/testing/duration-sequencer.ts` deals the files out by recorded time
instead, slowest first, each to the shard with the least time so far. The
times are `scripts/testing/vitest-shard-weights.json`: for each platform
(`linux`, `win32`, `darwin`), each file's median seconds on that platform's
runners, for every file over five seconds and every e2e file. A file not in it
counts one second, or the median e2e time if it is an e2e file. In a full run,
shard 1 also runs the `node --test` suites after vitest. The sequencer reserves
their measured time (`NODE_TESTS_SECONDS`, just under two minutes on Linux and
two minutes on macOS and Windows) once for each file the shard runs at a time,
since all of them wait while it runs, and gives that shard less vitest work.
Within a Linux or macOS shard the slowest files start first, so none is left
running alone at the end. A Windows shard keeps Vitest's own order: its slowest
files start servers and write databases, and several at once ran past their
timeouts.
Every file still runs exactly once, and each shard job logs a
`duration-sequencer:` line with its share.

Refresh the times when shards drift apart, from about three recent nightly or
manual runs. They run every file on all three platforms; a push to main leaves
some out on Windows, and a PR on Linux too, and a file no given run has loses
its time:

```sh
node scripts/testing/update-shard-weights.mjs --run <run id> --run <run id> --run <run id>
```

To reproduce a failing Vitest job locally:

1. Use the checkout revision shown in that job's log and install its locked
   dependencies with `pnpm install --frozen-lockfile`. A PR's CI checkout may
   be a merge commit rather than the branch tip.
2. Use the same OS. Shard weights are platform-specific, so Windows shard 3
   and Linux shard 3 do not contain the same files.
3. Copy the expanded command from **Run tests**, including any file filters
   and the complete `--shard=n/count` fraction. Copy its `OMB_VITEST_E2E`,
   `OMB_VITEST_SUBSET`, `OMB_VITEST_WORKERS` and `OMB_TEST_SERVER_BUNDLE`
   environment values too.

For example, a full Windows shard 3/4 uses PowerShell syntax:

```powershell
$env:OMB_VITEST_E2E = "host"
$env:OMB_VITEST_SUBSET = ""
$env:OMB_VITEST_WORKERS = "4"
$env:OMB_TEST_SERVER_BUNDLE = "1"
pnpm exec vitest run --shard=3/4
```

The full Linux shard 3/8 uses a POSIX shell:

```sh
OMB_VITEST_E2E=all OMB_VITEST_SUBSET= OMB_VITEST_WORKERS=4 OMB_TEST_SERVER_BUNDLE=1 pnpm exec vitest run --shard=3/8
```

Docs and locale jobs select smaller file lists and have their own shard
counts. Keep their file filters: removing them changes the set the sequencer
divides, even with the same `--shard`. `OMB_VITEST_SUBSET` suppresses the CI
warning about missing weighted files; the command's file filters select the
tests. Copy the current job's list rather than assuming it is the full suite.

Deleting or renaming a test file in the weights fails
`scripts/testing/duration-sequencer.test.ts` until its entry is removed or
refreshed. A refresh moves some files to other shards; a failure that appears
only after one is a real ordering dependency between test files.

## macOS runners

The account runs at most five macOS jobs at a time, and a PR used to queue
seven (four Vitest shards, two smokes, the iOS job with its hour-long
simulator suite). With 25 open PRs the macOS jobs waited a median of six and a
half hours. Now:

- A PR runs the Vitest shards on Ubuntu (and Windows where its change can
  break Windows), a push to main or a merge group on Ubuntu and Windows; the
  full lane adds five macOS shards, which run the host e2e files only. Only a
  couple of test blocks are macOS-only.
- Every PR's, push's and merge group's macOS checks are one job: the
  packaged-server smoke and the Electron smokes. The job ends with the Pointer
  helper's Swift tests and universal build, about six of its ten minutes in
  December 2026 even on a cache hit. A PR runs them only when it changes
  `native/pointer/` or `electron/build-pointer-helper.mjs`, selects every
  check, or carries the `full-ci` label (`skipsPointerHelper` in
  `scripts/ci-scope.mjs`); main, merge groups and the full lane always do.
- `ci-stop-closed.yml` cancels a PR's CI run when the PR is merged or closed. PR runs share a group named by the PR number (`ci-pr-<n>`), never by `github.ref`: a merged PR's closed event reports the base branch as `github.ref`, which made every merge cancel main's CI (fixed Oct 3 2026).

## Windows

Windows runners are slow to get and a Windows shard takes as long as a Linux
one, so a pull request runs the Windows jobs (four shards, the packaged
server smoke, browser identity, the browser driver and, for a change that can
affect anything or to the Electron modules it starts, the CUA smoke) only when
its change can break Windows first
(`windowsReason` in `scripts/ci-scope.mjs`):

- the PR carries the `windows` label;
- a path names Windows (`win`, `win32`, `windows`, `nsis`, `powershell` as a
  word of the path, outside `.github/`, whose other workflows the Windows jobs
  never run; `.ps1`, `.cmd`, `.bat`, `.exe`), or is the installer (`build/`,
  `electron-builder.yml`), the dependencies (the lockfile and workspace,
  `.npmrc`, `third_party/`), `.gitattributes`, `vite.config.ts`, a script that
  builds, bundles, packages or stages the app, the packaged server smoke the
  Windows jobs run, or what decides how the Windows shards run (`ci.yml`, the
  host e2e list, the shard weights, the retry list and runner,
  `server/testing/host-timeout.ts`). The rest of the desktop app
  (`electron/`, except the computer-control modules the Windows CUA smoke
  starts, the Windows computer control area above), a `package.json` change
  without a lockfile change and the macOS-only smokes no longer count by path:
  a changed line of Windows code in them still does (below);
- it changes one of the e2e files the Windows shards also run
  (`scripts/testing/host-e2e.ts`);
- an added or removed line of its code (not docs or translations), its
  comments left out (`codeOfLine`), uses Windows: `win32`, `windows-latest`,
  `powershell`, `pwsh`, `cmd.exe`, `.exe`, `path.win32`, `USERPROFILE`,
  `APPDATA`, `LOCALAPPDATA`, `PATHEXT`, `ComSpec`, `windowsHide` or
  `windowsVerbatimArguments`. The word "Windows" or "PowerShell" in a comment
  or in a message a person reads does not count;
- a changed line of `scripts/ci-scope.mjs`'s code, unless it only adds or
  removes quoted file names in one of its lists (a new e2e file in the locale
  tests, say). Seventeen of December 1-8's merges changed `ci-scope.mjs`,
  nearly all of them a list, and each ran Windows for it.

The static job's log says which one (`CI scope: Windows runs for …`). Every
other PR leaves Windows to main's push run after it merges, the nightly run and
the release lane. Over October 2026's last 300 merges this ran Windows on 37%
of PRs instead of 81%. Of 61 PR runs on December 5-6 2026 it ran Windows on 14;
the narrower paths and lines of December 2026 leave four of those to main (a
desktop module and a `.d.mts` with no Windows code, a macOS-only smoke, and
`package-win.yml`, a workflow the Windows jobs never run).

To run Windows on any PR, add the `windows` label, then re-run the CI workflow
(or push): the static job reads the PR's labels when it runs. Adding the label
alone starts nothing, because a run for every label change would cancel the
PR's running checks.

## Affected tests on a pull request

A pull request whose areas select the Linux tests runs only the test files its
change reaches, plus a short core set, instead of every file (`prAffectedTests`
in `scripts/ci-scope.mjs`). A test file runs when the change touches its own
code: the test file; what it loads (`scripts/ci-import-graph.mjs`), without
following the server its fixture starts (`server/index.ts` loads nearly all of
it); any file but code beside those; or a file named for it (`limit-resets.ts`
for `limit-reset.e2e.test.ts`, the name eight letters or more unless it is the
whole name). The core set (`PR_CORE_TESTS`) always runs: fast e2e files over a
turn, a thread, a failed turn, Cloud send and a Team, and the slow files that
caught a real break on a pull request in December 2026 (`delta-context.e2e`
#8713, `direct-coordination.e2e` #8708, `context-compaction.e2e` #8696,
`cloud-team.e2e` #8780). The behavior evals (`EVAL_TESTS`) check what a whole
server does, so they also run for any file that server loads and for what they
read by path: their scenarios in `evals/` and the bundled skills in `skills/`.
The files run as one "affected tests" entry of the vitest matrix, in as many
shards as their recorded seconds need at about six minutes each (one, for most
pull requests), with the Electron node tests on the first, and each test subset
the scope also selects (docs, renderer, locale) beside it.

Every Linux file runs (eight shards, less the slow files below) when the change
touches what every e2e fixture and every test's setup load (`E2E_HARNESS`:
`scripts/control-omb.ts`, the Cloud-send and own-home fixtures, what bundles
the tests' server, `server/testing/setup.ts`, `src/testing/all-locales.ts` and
what they load, `server/index.ts` itself among them), when it touches a test
helper that fixtures name in a string, which the import graph cannot see
(`TEST_HELPER`: the preludes, `server/testing/*.mjs`, and any that no test
imports), when more than `PR_AFFECTED_MAX_FILES` (400) would run, for the
`full-ci` label, when the change selects every check, or when the import graph
cannot be read. A language pack, which every test's setup loads, instead adds
the locale tests, and for English the renderer's tests too
(`prAffectedChecks`). Over the 336 merges of December 1-8 2026 that ran Linux
tests, 125 would have run one shard of about 74 files and 211 every file.

What stops running on a pull request: a test whose own code the change does not
touch, though it may exercise the changed code through the server it starts.
Main's push run (every main commit gets its own), the nightly run and the
release lane run every file, so such a break shows up on main, in the commit
that caused it, rather than in the pull request. To run every file on a pull
request, add the `full-ci` label and re-run. The static job's log says which it
did (`CI scope: Linux runs the N test file(s) this change reaches …`).

## Slow e2e files on a pull request

On a pull request that runs every Linux file (above), these still wait for main
unless the change reaches them.

Nine e2e files still took more than about two minutes each on a Linux shard
once the slow tests were made faster (December 7 2026), together about 12% of
the suite (`PR_DEFERRED_E2E` in `scripts/ci-scope.mjs`). A pull request runs one of them
only when its change reaches that file's own code (`prDeferredE2e`): the test
file itself; any file whose name starts with the test's (`electron/own-home-main.mjs`
for `own-home.e2e`, `server/incidents.ts` for `incidents.e2e`); the paths
listed with it, for the code it reaches only through the server it starts or
its fixture (`server/routine-recovery.ts` for the retries an incident reports,
`server/container-` for the Local VM files); and what it loads (`scripts/ci-import-graph.mjs`) without
following the server it starts (`server/index.ts` loads nearly all of the
server) and less what every e2e fixture loads (`scripts/control-omb.ts`,
`scripts/testing/cloud-send-fixture.ts`, `scripts/testing/own-home-fixture.ts`
and the tests' setup), with any file but code beside those. A change to
`server/move-freeze.ts` runs `server/own-home.e2e.test.ts`; a change to
`server/index.ts` alone does not. The rest wait for main's push run, the
nightly run and the release lane, which run every file; so a break only they
catch shows up there instead of in the PR. The static job's log lists the
files it left out (`CI scope: … slow e2e file(s) …`), and the shards get them
as `OMB_VITEST_SKIP`, which `vite.config.ts` leaves out. A PR labelled
`full-ci`, or whose change selects every check, runs them all.
The slow files that caught a real break on a pull request in December 2026
stay on every one (`delta-context.e2e` caught #8713, `direct-coordination.e2e`
#8708, `context-compaction.e2e` #8696), as do `server/cloud-team.e2e.test.ts`
(#8780) and every other e2e file.

## Drafts and the `full-ci` label

A draft pull request runs only `static` (lint, the selection tests, the source
guards and the other quick checks); its `CI` gate then fails on purpose with
"Draft pull request". A green gate would stay on the commit after the draft is
marked ready for review, and the pull request could merge on it before the new
run's gate reports. Marking it ready (`ready_for_review`) starts CI with the
checks its change selects. The static job reads the draft state and labels
from GitHub when it runs, so a re-run after marking it ready sees it.

To run every check a pull request can run (every job, the eight Linux and
four Windows shards) whatever it changes, a draft or not, add the `full-ci`
label and re-run the CI workflow (or push). As with `windows`, adding the label
alone starts nothing.

## Browser driver (S4)

`browser driver S4 (<os>)` runs the omb-cdp conformance suites
(`server/browser/cdp/s4-*.e2e.test.ts`) against real Chrome: snapshots across
out-of-process frames and closed shadow roots, every action, dialogs,
downloads, popups and tabs, both evaluation worlds, waiting, the calibrated
identity against the headed browser and across page, worker, service worker,
frame and request headers, Chrome exiting after its controller is killed, and
the latency targets. Each suite records every CDP command its browsers were
sent and fails on `Runtime.enable`, `Runtime.addBinding`, `Console.*`,
`Debugger.*`, `Profiler.*` or an evaluation in the page's own world that the
test did not ask for. The unit tests in the vitest shards hold the same rule
without a browser: the method guard refuses those methods and no driver
source names them.

The same job runs the new browser's suites on that Chrome:
`server/browser/checklist.e2e.test.ts` (the design's checklist items the
browser service owns: tools and refs, sign-ins kept across a restart of the
browser, erase and temporary profiles, uploads, downloads, dialogs, popups,
HTTP sign-in, a person's hold, restart and idle close) and
`server/browser/viewers/viewers.e2e.test.ts` (the page filling the viewer
at the screen's device scale, resizes, presets, acknowledged frames, a
scroll ending on a sharp frame, and the phone's v1 live view against its
golden from agent-browser), `server/browser/passkey-wall.e2e.test.ts` (a
sign-in shaped like Google's that stops at a passkey or a security key: the
bot's notice, the request ending at once as unavailable, Try another way, the
options and a code, and no passkey registered) and
`server/browser/viewers/stream-v2.e2e.test.ts`
(the panel's WebSocket stream through its routes: a 1600x1000 panel getting a
1600x1000 page and 3200x2000 frames on a 2x screen, the page's file picker
answered by an upload, a dropdown list drawn by the viewer, a download served
to it, the page's cursor and copied text).

- The job uses the runner's installed Google Chrome (`OMB_CDP_E2E=1`) on the
  same platforms as the vitest shards: Linux, and Windows where a PR runs it,
  on PRs, all three in the full lane. Pushes to main and merge groups leave it
  out. Linux runs
  under Xvfb so the headed-identity case has a display.
- On Linux it then builds the server image's `runtime` stage and runs the
  suites inside it as a non-root user against the image's Chrome for
  Testing, with `OMB_BROWSER_SANDBOX=0` because the image has no setuid
  sandbox helper yet.
- It is advisory, outside the `CI` gate, until it has run green for a while.
- The latency targets hold wherever Chrome itself can meet them. The suite
  also times Chrome alone in the same run (the same binary started bare and
  showing a page; a frame and the same mouse events with none of the driver's
  checks), and where Chrome alone is slower, as on GitHub's macOS VM (0.7-1.5
  s to start, 60-75 ms to click, against 0.3 s and 33 ms on a Mac), the driver
  may add only its budget to that.
- On macOS the job locks the runner's Google Chrome app before the suites and
  fails if its version changed: the image's Chrome is older than Google's
  release, and the GoogleUpdater it starts swaps the new version into the app
  about a minute and a half after Chrome first runs, in the middle of the
  suites.
- Locally: `OMB_CDP_CHROME=<chrome executable> pnpm exec vitest run
  server/browser/cdp/s4- server/browser/checklist.e2e server/browser/passkey-wall.e2e
  server/browser/viewers/viewers.e2e server/browser/viewers/stream-v2.e2e` (or
  `OMB_CDP_E2E=1` for the installed Google Chrome). Without either the suites
  skip. `OMB_CDP_TEST_TMP` moves the throwaway profiles.
- `pnpm bench:browser-stream` measures the panel's stream on the installed
  Google Chrome with this computer's display: frame and page sizes, input to
  photon, frame rate, bytes and CPU. It is not part of CI.

## Main and releases

Every push to main gets its own whole CI run: a push's concurrency group is its
commit, so no merge cancels or replaces another merge's run, and a red main
names the merge that broke it. A burst of merges queues runs rather than
skipping them, so it costs a run per merge; Boat (`BOAT_CI`) keeps that queue
short. Every other run has a group no push can join, so nothing a merge does
cancels it: a merge group is named by its own ref, and the nightly run and each
manual run (the release branch's CI and the release lane among them) by their
event and branch.

`release.yml` ships only a commit whose code passed CI
(`scripts/release-ci.mjs`, overlapping the platform builds). A run counts only
when its `CI` gate passed and every platform's every vitest shard ran and
passed. A scoped run (docs- or version-only, vitest skipped) is never proof,
and neither is a partial one: a push to main or a merge group runs Linux's and
Windows' shards only. The script accepts, in order:

1. a finished full run on the release commit itself;
2. a finished full run on any commit with the same git tree: the all-OS manual
   run `prepare-release.yml` starts on the `release/v<version>` branch,
   whenever main did not move before the merge, or a nightly run;
3. when the release commit's only change from its parent is `package.json`'s
   `"version"` (all the bump touches), the parent's proof by 1 or 2. A parent's
   nightly or manual run still going is waited for; a red parent, or one that
   skipped its tests or ran only some platforms, never counts.

Otherwise the script starts CI on the commit in its own lane: a
`release-ci/v<version>` branch that no merge can touch, run as a manual run of
every job on every platform, and deleted afterwards. It does not wait for the
commit's push or merge-group run first, which could only come back partial,
but a red one that has finished stops the release. A red verdict stops the
release; re-run the failed CI jobs (`gh run rerun <id> --failed`), and the
waiting release picks up the new attempt. A red where every failed job never started a step (a macOS runner
"failed to be acquired") is not a verdict. On the release lane's own run the
script re-runs the failed jobs once itself
(`POST /actions/runs/<id>/rerun-failed-jobs`, which the job's
`actions: write` allows) and keeps waiting. Main's run is never re-run that
way: a re-run would repeat main-only deploys from an older tree.
The script starts CI in the lane instead. A manual release can skip the
wait with `ship_without_ci`, for emergencies only.

## Other workflows on a pull request and on main

Every job takes one of the roughly 35 runners GitHub gives this repository at
once, so the other workflows keep to what their change needs:

- **Docker image** (`docker.yml`) runs on a pull request that touches the
  bots' sandbox or what runs in it, and on every main push that touches the
  server, the renderer or the image. A new push to a pull request cancels that
  pull request's older run. Main's pushes keep one run going and one waiting, so
  a burst of merges builds, smokes and publishes the newest commit (`latest` and
  its `sha-` tag) rather than each in turn; the running one always finishes,
  since cancelling it could stop a publish halfway. Each tag and each manual
  run (the release's publish among them) has a group of its own.
- **Server installer** (`server-installer.yml`) installs on Ubuntu 24.04 for a
  pull request, and on 24.04 and 22.04 every night on main and when run by hand.
  A break only 22.04 shows reaches the nightly run instead of the pull request.
- Neither runs for a change to only test files, which `.dockerignore` keeps out
  of the image. The installer still runs for its own test.
- **contributors** (`contributors.yml`, the CLA for outside changes to
  `enterprise/`) takes no runner: its `pull_request_target` runs have ended in
  `startup_failure` with no job since December 2 2026, though the file has not
  changed since September, and its comment runs skip their job. The cause is
  outside the file, so the CLA check has not run since then.
- Vercel and CodeRabbit report from their own apps and take no Actions runner.

## Flaky tests and Windows timeouts

In CI only (`CI=true`), every test that fails runs once more (`retry: 1` in
`vite.config.ts`); local runs never retry. Known flaky tests are listed in
`scripts/testing/ci-retry-list.json`: file, full test name (describe blocks
and test joined with ` > `), owner, the evidence, and the date it was listed.
The repo's vitest runner (`scripts/testing/ci-retry-runner.ts`) gives each
listed test two retries instead of one. Retries are bounded per file: once a
test fails every attempt, that is a real failure, and the file's later tests
get no retry. Otherwise a regression that breaks a whole fixture (six listed
tests share `server/delta-context.e2e.test.ts`) would multiply their wall
time and push the Linux shard past its 25-minute cap, and a timed-out job
loses the failing tests' annotations and this summary. The cost: a real flake
after a broken test in the same file is not retried in that run. Every test
that needed a retry, listed or not, is written to the vitest job's summary
and raised as a warning annotation (`scripts/testing/ci-retry-summary.mjs`),
so a flake that passed is still seen; an unlisted one is named as a new
flake. Fix the test, then delete its entry if it has one;
`scripts/testing/ci-retry-list.test.ts` fails on an entry whose test no longer
exists.

Windows runners run the suite about 1.45x slower than Linux. Every test and
hook timeout doubles there (`server/testing/host-timeout.ts`): the defaults in
`vite.config.ts`, and a test's own timeout written as `hostTimeout(ms)`. Linux
and macOS keep the strict numbers, such as the 120 s budget for the
3,000-file checkpoints test.

The packaged-server smoke asks the OS for free ports (listen on port 0)
instead of picking them at random: a random pick inside a range Windows
reserves failed with `listen EACCES 127.0.0.1:497xx`.

## Linux on Boat

GitHub runs at most 40 jobs at once for the whole account, so with twenty
agents opening PRs a run waits hours for runners. While the repository variable
**`BOAT_CI`** is `on`, a run's required Linux jobs go to
[Boat](https://docs.boat.dev/ci) VMs instead (Settings → Secrets and variables
→ Actions → Variables; anything but `on` switches it off, and CI runs on
GitHub's runners).

- **Which runs.** A push to main, a merge group, and a PR whose branch is in
  this repository, when the repository owner authored the PR and both pushed
  and started the run (`github.actor`, `github.triggering_actor`). Boat runs a
  public repository's job only for the users on its allow-list
  (`boat ci public milind-soni on --users "milind-soni"`) and fails any
  other job at once, so every other run stays on GitHub: forks, teammates,
  bots, re-runs by anyone else, the nightly run and manual runs (the release
  lane among them). To give a teammate Boat too, add them to Boat's list and to
  the conditions in `ci.yml`.
- **Which jobs.** The static job, the build, every Linux vitest shard, the
  Linux packaged server smoke, the open-source edition, the control plane and
  the `CI` gate: the same jobs with the same names and commands, each
  on a `boat` VM of its own (4 vCPU, 8 GB), and the build on a `boat-large` one
  (8 vCPU, 16 GB), since Node's default heap on 8 GB is too small for it. The
  Windows and macOS jobs, and the Linux jobs that need GitHub's image (renderer
  smoke, browser identity and driver, Linux package, ARM installer), stay on
  GitHub's runners, which they no longer share with the shards.
- **The VM made like a GitHub runner.** Boat's runner gives its processes
  `cap_dac_read_search`, and its image has a desktop (`DISPLAY`), the coding
  agents (Claude, Codex, Hermes, …), a working `bwrap` and `ffmpeg`. The test
  jobs' steps run under `setpriv` without the capability, with `DISPLAY` unset,
  `C.UTF-8` and UTC (static's `linux_shell`), and `scripts/ci-boat-vm.sh`
  deletes the programs. Otherwise permission tests read files set to mode 000,
  the server starts Boat's Hermes in every test home, Team Cloud turns run in
  boxes they never get on GitHub, and the tests that skip without `ffmpeg` on
  GitHub run against Boat's older one.
- **Cost.** $0.0035 a minute for a `boat` VM and $0.007 for `boat-large`, from the plan's included VM
  time first. Boat counts a CI job against the plan's concurrent VMs, and not
  against the start limits that customers' Cloud computers share.
- **Where to look.** `boat ci` (setup, problems, the last jobs), `boat ci job
  <job id>` and `boat ci logs <job id> --follow`, or the CI on Boat VMs tab
  of the Boat dashboard. The job id is the GitHub job's id.
- **If Boat is down.** Set `BOAT_CI` to `off`: new runs go back to GitHub's
  runners. A queued Boat job does not move; cancel the run and re-run it.

## Required check

The `main-ci-gate` ruleset requires the single `CI` check (it replaced the
three legacy `typecheck + test (<os>)` names in September 2026). Renaming the
`gate` job needs the ruleset updated first, or every PR waits forever.

## Merge queue

Two PRs that were each green have broken main together. A merge queue tests
each PR on top of what lands before it: GitHub builds a merge group (the PR
squashed onto main and the groups ahead of it), CI runs the main lane on it as
a `merge_group` event, and the group's commit lands only when its `CI` check
passes. The workflow is ready: the `merge_group` trigger, a concurrency group
per merge group, the main lane, and the same `CI` check name.

GitHub offers the queue only to repositories an organization owns ("Pull
request merge queues are available in any public repository owned by an
organization", GitHub's docs, October 2026). `milind-soni/OpenMausBot` is
owned by a user account, so the rule below appears only after the repository
moves to an organization (such as `SupaMaus`). The move changes the URL the
desktop updater reads (see Updater migration invariant in `releasing.md`), so
it is the owner's decision. Then:

**Settings → Rules → Rulesets → `main-ci-gate` → Edit** (it targets the
default branch):

1. Keep **Require status checks to pass** with the one check `CI` (source:
   GitHub Actions). The same rule applies to the PR before it can join the
   queue and to the merge group in it. **Require branches to be up to date
   before merging** stays off: the queue brings each PR up to date itself.
2. Add **Require merge queue** with:
   - **Merge method:** Squash.
   - **Build concurrency:** 3. Each group's run is 17 jobs, one of them on
     macOS; an organization on the Team plan runs 60 jobs and 5 macOS jobs at
     once, shared with every PR's run.
   - **Minimum group size:** 1, **maximum group size:** 5, **wait time to meet
     the minimum group size:** 0 minutes, so a PR alone starts at once.
   - **Require all queue entries to pass required checks** (Only merge
     non-failing pull requests): on. Every PR's own group must pass, not only
     the last of the PRs merged together, so every commit the queue lands on
     main was tested.
   - **Status check timeout:** 60 minutes (a main-lane run takes about 25).
3. Save. PRs then show **Merge when ready** instead of the merge button;
   `gh pr merge --squash` adds a PR to the queue, or turns on auto-merge when
   its checks have not passed yet.

The same rule through the API, keeping the ruleset's existing check:

```sh
gh api -X PUT repos/<org>/OpenMausBot/rulesets/<main-ci-gate id> --input - <<'JSON'
{"rules": [
  {"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "CI", "integration_id": 15368}],
    "strict_required_status_checks_policy": false, "do_not_enforce_on_create": false}},
  {"type": "merge_queue", "parameters": {"merge_method": "SQUASH", "max_entries_to_build": 3, "min_entries_to_merge": 1,
    "max_entries_to_merge": 5, "min_entries_to_merge_wait_minutes": 0, "grouping_strategy": "ALLGREEN",
    "check_response_timeout_minutes": 60}}
]}
JSON
```

`ci-stop-closed.yml` only cancels a closed PR's own group (`ci-pr-<n>`), so it
never touches a merge group's run. The push that lands a group's commit runs
only the control-plane job and the broker deploy, because the merge group
already tested that exact commit. To turn the queue off, remove the **Require
merge queue** rule; nothing in the workflow needs to change.

While the repository stays user-owned, the one setting that stops two green PRs
from landing red together is **Require branches to be up to date before
merging** on the same ruleset: a PR merges only after CI passed on it with
main's newest commit in it. Every merge then makes the other open PRs update
their branch and run CI again before they can merge, so it trades merge
throughput for that guarantee.
