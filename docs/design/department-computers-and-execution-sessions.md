# Proposal: department computers with independent command sessions

Status: proposed, not implemented. This document changes no runtime behaviour or settings.
Source review: upstream `main` at `fff1e7d07f02657c02e88be9b81b677405b77fb9`,
2026-12-13. These observations describe that checkout, not a verified deployment.

Related requests:

- [#4949: let departments share a computer](https://github.com/milind-soni/OpenMausBot/issues/4949).
  This proposal addresses department sharing, not the request to raise the eight-computer limit.
- [#430: one Local VM per room](https://github.com/milind-soni/OpenMausBot/issues/430).
  A department and a room are different scopes; one department computer may serve several rooms
  and direct conversations without making every room its owner.

## Problem and intended experience

A bot often needs a place to run a command, not a screen. An SSH check, source search or build
should not wait for another bot to finish using a desktop. Conversely, several bots driving the
same keyboard and screen would corrupt each other's work. Computer ownership, command capacity
and screen control need separate answers.

The user should be able to assign one persistent computer to a department, keep other bots on
their own computers, and run independent command jobs on the department computer concurrently.
Only work requiring the desktop session should wait for its exclusive screen lease.

For example, on a department computer named `Operations`, bot A can run a server health check
while bot B searches a separate checkout. Bot C can use the screen while these jobs run, provided
the command worker enforces the isolation described below. A fourth bot outside the department
cannot inherit access. Two bots cannot drive that screen at once.

The names and tasks above are examples. This proposal contains no measurements of memory savings,
startup latency or throughput, and does not assume that directory separation is a security sandbox.

## Existing behaviour and reusable pieces

The checkout already contains parts of this design:

- [`TeamComputers`](../../server/team-computers.ts) persists a named computer with a UUID and
  department assignment (`section`). `forBot` allows Auto bots to inherit it, preserves explicit
  destinations and excludes the self-hosted VPS backend. `renameSection` preserves the computer's
  identity across department renames. This is an existing facility, not a new idea in this proposal.
- [`TeamComputer`](../../shared/team-computer.ts) describes a workspace-owned cloud computer
  from Boat. In [`server/index.ts`](../../server/index.ts), `mountTeamBoat` and `attachTeamBoat`
  mount it lazily and use whole-turn computer claims. This is not department-scoped Local VM support.
- [`localVmConfigSchema`](../../server/local-vm-settings.ts) supports shared, per-bot and pool
  modes. `localVmTargetForThread` in `server/index.ts` resolves those targets; there is no
  department Local VM target in that resolver.
- [`TurnResources`](../../server/turn-resources.ts) holds whole-turn resource claims so a
  screenshot and subsequent click see the same desktop. [`LocalVmLease`](../../server/local-vm-lease.ts)
  adds target ownership. `attachmentVmForTurn` calls `computerCallGate`, and `/api/internal/vm-exec`
  calls `attachmentVmForTurn`. The Local VM command path therefore still depends on the computer gate.
- [`shared-computers.ts`](../../server/shared-computers.ts) already negotiates `parallelJobs`
  for lent computers: a capable peer may run bounded concurrent actions while screen actions remain
  exclusive. Older peers remain serial. This is useful precedent, not proof that Local VM commands
  have the same behaviour. Its operation classification alone is not an isolation boundary.

Native engine shell execution is another path. Merely changing a desktop setting does not relocate
that shell or supply it with a VM's files, installed programs or SSH identity. The proposed worker
must be an explicitly selected execution destination, not a silent fallback to the host shell.

## Resource model

Keep a stable **computer identity**, but separate its capabilities:

| Resource | Ownership and lifetime | Concurrency |
| --- | --- | --- |
| Persistent computer | Workspace-owned UUID, optionally assigned to one department | Assignment grants eligibility, not an exclusive turn lease |
| Command session | Authorized bot, conversation, generation and pinned computer | Bounded concurrent jobs, with per-job cancellation and output limits |
| Desktop session | Current screen owner and computer identity | One screen workflow at a time; screenshot-to-click continuity is preserved |
| Lifecycle operation | The same computer identity | Stop, remove, reassign and replace exclude active jobs and screen owners |

Execution capacity and the screen waitlist are independent. A queued screen turn must not block
admission of an unrelated command job. A command job must keep its worker alive without claiming
the screen. Idle stopping must consider both kinds of work.

This does not require a full VM per command. One department computer can have a headless worker
and an optional desktop backend under one budget. The worker may be a separate lightweight container;
that implementation choice needs platform validation before claiming any resource benefit.

## Assignment and continuity

1. Extend the named-computer concept to Local VM destinations, reusing its assignment semantics
   where practical. Do not add another global mode that forces every department to share.
2. Department inheritance is opt-in for Auto bots. An explicit bot destination, an explicitly
   pinned conversation destination, Browser-only and Off retain their meaning. For a bot already
   pinned to Local VM, joining a department must not silently switch its files or credentials.
3. A computer UUID determines its storage identity and provider mapping; the display name and
   department label do not determine paths or container names. Department rename updates the
   assignment mapping atomically and leaves the computer UUID and persistent volume unchanged.
4. Bots outside the assigned department keep their existing shared, per-bot or pool behaviour.
   Bots with no department do not all acquire a newly shared computer by default.
5. Direct conversations, rooms and automations use the same destination resolver. Resolve a room's
   access for its acting bot and authorized request; room membership alone grants no computer access.
6. A command session pins the resolved computer UUID, provider instance, assignment revision and
   turn generation. A rename never moves it. Reassignment requires quiescence. Revocation invalidates
   further calls immediately and initiates cancellation; no retry silently picks another computer.
7. Assignment explicitly discloses which files, installed tools, network access and desktop logins
   are shared. It must not expose a bot's private workspace or vault automatically.

This document defines desired behaviour, not an existing switch or accepted wire/config schema.
Concrete setting names and protocol fields belong in the implementation review.

## Command execution without the desktop lease

Introduce an execution capability minted by the server after authorization. It identifies the
exact computer, allowed worker, bot, conversation, generation and working-directory root. The
server rechecks it before dispatch and before delivering results. A caller cannot grant itself
access by supplying another department name, target UUID or host path.

Command sessions should be available to supported engines through the same worker contract,
including command-only turns with no mounted screen. Neither listing available command destinations
nor opening a session should require `computerCallGate`. Starting a job wakes only the worker when
the backend supports independent startup; it must not require a healthy viewer or desktop login.
Providers without an independent worker report that limitation and retain serial behaviour.

Each job has an immutable id, explicit cwd, isolated environment, deadline, bounded stdout/stderr,
and a cancellation handle. It consumes a worker slot only while executing. A conversation waiting
for approval, a model reply or a screen does not consume that slot. Queue length is bounded, admission
is fair across callers, and duplicate delivery never executes a job twice. After an uncertain
disconnect, report an unknown outcome rather than replaying a possibly completed command.

An initial, proposed worker default is two concurrent command jobs, configurable within the
computer's resource budget. This is a starting policy for measurement, not a capacity recommendation
for all machines. The screen lease does not consume a command slot. The existing desktop commands
remain available through their current exclusive path for tasks needing the interactive session.

### Arbitrary shell commands are not inherently screen-free

Removing the screen gate from `/api/internal/vm-exec` is insufficient. A shell in the same desktop
account can run a browser, use display sockets, contact automation services, inspect browser profiles
or change the screen indirectly. A command's text, tool name or declared intent cannot establish
that it is safe to run alongside screen work.

Concurrent worker jobs therefore need an enforced boundary: a separate unprivileged worker/container,
no display or desktop-control sockets, no desktop session bus, no runtime socket or host mounts,
and no desktop profile, keyring or credential mounts. Network policy must also prevent reaching
desktop automation/control endpoints; removing `DISPLAY` alone is not sufficient. A worker that
cannot enforce this boundary stays serial with desktop operations.

The worker may mount explicitly shared project volumes. It does not mount the full desktop home.
GUI profile databases and other live application state are excluded. Project content consumed by
an active desktop workflow can still be changed indirectly: that workflow must take a project
write reservation or use a snapshot/worktree before concurrent mutation is allowed. Sharing a
volume does not make concurrent writes safe.

Per-conversation cwd defaults should use separate task directories. Shared project mutations need
worktrees or an explicit project lock; package installation, shared build outputs and maintenance
commands may require a computer-wide maintenance reservation. The implementation must not promise
that arbitrary commands are independent merely because their working directories differ.

## Screen control, people and failure recovery

- Retain a workflow lease across screenshot, decision and click. Locking only individual clicks
  would let another bot invalidate the image between observation and action.
- A command-only session never acquires this lease. Mixed tasks explicitly acquire and release
  it around their screen phase; a bounded hand-back point is preferable to silently interleaving
  their GUI actions. An implementation must preserve outstanding screen-call ordering.
- A person's screen takeover cancels or refuses queued bot screen actions according to the
  existing contract. Independent, authorized headless jobs may continue only when the displayed
  control is clearly limited to the screen. An explicit pause-all control stops new jobs and
  initiates cancellation of both kinds of work. Cancellation cannot undo side effects already made.
- Separate status for worker startup, command capacity, screen owner, screen queue and lifecycle
  maintenance. Show an authorized viewer the blocking bot/conversation and recovery action;
  do not disclose private conversation details to other department members.
- Record command handles independently of screen leases. A finished or failed command frees its
  slot immediately. Turn cancellation, revoked access and ended generations invalidate handles;
  process-group termination and late output handling need explicit tests.
- A dead owner can be reclaimed only after validating its generation and underlying execution
  state. A stale timer must not release a replacement owner's lease or kill its job. Restart
  recovery must reconcile surviving worker processes before declaring their slots free.
- Lifecycle admission is atomic across both resource classes. A stop, reassignment or replacement
  first blocks new work and refuses while authorized work is active unless the person explicitly
  cancels it. Idle stop requires no active command jobs, queued-start reservation or screen owner.

## Persistence, authorization and compatibility

Existing per-bot and shared desktop homes stay where they are. Creating a department computer starts
with its own storage; there is no automatic copy, merge or deletion of old homes. Import is a separate,
explicit operation with a preview, backup and conflict policy. Files already created on the old
computer do not appear on the new one by implication.

Computer assignment controls access to that computer, not general authority. Preserve ordinary
command approvals, outbound restrictions, filesystem boundaries, department/person visibility and
bot permissions. Coordination across departments is not permission to execute there or read files.
Persist no credentials in assignment records, queue status or audit output.

The current team-computer registry has a strict schema. Do not add provider fields to it and assume
older versions will read them. Choose a staged compatibility format using the project's
[data-format rules](../../CONTRIBUTING.md#changing-how-data-is-stored), with a tested rollback path.
Local desktop targets must not turn into paid cloud requests after rollback or a missing worker.
No named-computer assignment implicitly authorizes provisioning or replacing a paid machine.

Capability negotiation is required before dispatching concurrent jobs to older providers. Existing
serial peers and existing computer destinations keep their old contract until explicitly enabled.
Rollback first disables new admission and drains/cancels jobs, preserves data and assignments, then
returns to the supported serial path. An older release that cannot read the new state must refuse
that feature clearly; it must not reset ownership or adopt an unrelated VM.

## Implementation slices for review

This proposal should be agreed on before runtime work, following the repository's small-PR rule.

1. **Resolve and persist department Local VM assignments.** Add named Local VM identity, access
   checks, inventory and explicit assignment controls. Preserve serial execution initially and
   make that limitation visible. Do not claim this slice solves command contention.
2. **Introduce the headless worker capability.** Make command-only turns and automations reach
   the same pinned environment without desktop attachment, including when the screen backend is
   stopped. Add admission, cancellation, budget and independent idle accounting.
3. **Enable bounded command concurrency.** Only for a worker that proves separation from the
   desktop and enforces volume/write coordination. Keep unsupported providers serial.
4. **Expose ownership and recovery.** Show worker and screen states separately, preserve personal
   control and verify the final UX on desktop and phone. No UI is added by this document.

Avoid a broad replacement of `computerCallGate`: it protects other surfaces and person takeover.
Extract the narrow command authorization/resolution path, then audit each entry point that consumes it.

## Acceptance and verification plan

Runtime changes must use the repository's [isolated verification fixtures](../verification/README.md),
fake providers and temporary data, never a user's live deployment. These are required future tests,
not results claimed by this documentation PR:

| Scenario | Required evidence |
| --- | --- |
| Two department bots run independent commands | Both reach running before either is released by the fake worker; neither owns the screen |
| A bot uses the screen while a command runs | Authorized headless job progresses; screenshot/click workflow keeps its exclusive owner |
| Two GUI workflows compete | Second workflow queues; its actions never run against the first owner's screen |
| Desktop backend is stopped or unavailable | Command-only worker remains reachable without booting or acquiring the screen |
| Worker is missing or unsupported | Clear destination-specific failure; no host fallback, paid provisioning or silent relocation |
| Worker attempts GUI access | OS/network boundary denies display, control services, profiles and desktop credentials |
| Same project is mutated | Worktree or write reservation prevents conflicting writers and GUI-consumed project mutation |
| Capacity is full | Bounded fair queue; unrelated screen ownership does not change command admission order |
| Explicit bot or conversation destination | Department inheritance cannot override it, including Off and Browser-only |
| Direct chat, room and automation | Same resolver and authorization; room membership alone grants nothing |
| Department rename, bot move or access revoke | Identity survives rename; move/revoke stops unauthorized dispatch and result delivery |
| Stop, disconnect or provider restart | No duplicate job replay; unknown outcomes remain explicit; late results cannot reach another generation |
| Old cleanup callback fires | Replacement owner and replacement job remain untouched |
| Idle stop or lifecycle mutation races a start | Atomic admission keeps the computer alive or refuses the mutation |
| Person takes screen or pauses all | Screen-only and all-work controls enforce their distinct, documented effects |
| Upgrade and rollback | Old homes remain intact; no schema reset, unrelated target adoption or paid cloud creation |

Measure worker-only and worker-plus-desktop memory, CPU and cold-start latency before picking defaults.
For a small self-hosted server, count the whole department computer against a shared resource budget;
neither an empty screen lease nor a low CPU reading proves capacity for more workers.

## Decisions requested from maintainers

- Should the existing named team-computer assignment be extended to Local VM backends, using the
  same explicit-destination precedence, rather than introducing a global per-department mode?
- Is a separate headless worker with optional shared project volumes the acceptable boundary for
  concurrency, retaining the serial desktop-shell path for interactive-session commands?
- Which platforms can enforce that worker boundary and independent startup for an initial release?
- Which compatible persistence format and scope of project write reservations should the first
  implementation use?

No question here is presented as an approved product decision, delivery date or deployed feature.
