# Deterministic automations

Use code for decisions that have exact rules. Use the AI only when the result
needs judgment. OMB supports three ways to start the same sandboxed routine
script: a timed schedule, an event, or a deterministic wait delivering an event.
Scripts use the existing app, shell, browser and public-fetch permissions.
They cannot grant themselves access or modify other automations.

## Wait for one request

Ask the bot to snooze this thread until another request settles. It can call:

```json
{
  "label": "the release build",
  "kind": "thread_settled",
  "thread": "target-thread-id",
  "request": "target-user-message-id",
  "outcome": "succeeded",
  "follow_up": "Review the build result and continue the release checklist.",
  "hours": 24
}
```

`request` is optional: omitting it pins the current user request **once**. The
wait never follows a later request. Another thread of the same bot cannot
satisfy it. A question, approval, or unfinished delegation does not count as
success. `settled` accepts proven success, failure or cancellation;
`succeeded` stops without taking the follow-up on failure or cancellation.
Deleted, inaccessible or interrupted/unprovable requests stop the wait.
Already-satisfied requests return immediately, without creating a polling loop.

Internal thread changes wake the wait. Between changes there are no model
calls or periodic request reads. On restart OMB reconciles saved waits with
persisted request facts. Notification and continuation retries retain the wait
ID. Source and target visibility are checked separately. A thread cannot wait
on itself. Existing limits apply: 10 waits per bot, 50 per workspace, and a
maximum lifetime of seven days.

For code instead of AI, supply `automation_id` instead of `follow_up`. This
runs an approved event automation belonging to the same bot, with a
`wait.fired` event containing the wait ID, label, pinned condition and result.
It also works for file, URL, process and bot waits. Only thread waits are fully
event-driven; external conditions retain their existing bounded probes.

## Author an event automation

The agent uses `create_trigger` with `when: "schedule"`,
`schedule: { "type": "event" }`, instructions and a script. The existing script
review shows the code and capabilities before it runs. `trigger_info` with
`action: "script"` describes the API. A person can also create the same routine
through the authenticated routine API:

```json
{
  "name": "Release gates",
  "botId": "release-bot",
  "prompt": "Review the completed release gates and report any concerns.",
  "schedule": { "type": "event" },
  "script": {
    "code": "if (!event) return; const next = { ...(state ?? {}), [event.type]: event.data }; const ready = next['build.passed'] && next['review.approved']; return { state: next, ...(ready && !state?.reported ? { state: { ...next, reported: true }, send: { prompt: JSON.stringify(next) } } : {}) };"
  }
}
```

The example collects two different events in persistent state and asks the AI
once when both gates are present. Scope each automation to one release, or
key its state by a bounded release identifier. Code can instead call an
approved app or shell tool directly and return `{state}`: that starts no AI.

Publish to `POST /api/routines/:id/events` using the workspace's normal API
authentication:

```json
{"id":"build-583-attempt-2","type":"build.passed","data":{"build":583,"commit":"abc123"}}
```

The response is `202` with `{run:{id}}`. Authorized agents can use
`automation_event` with `automation_id` and the same event fields. Reuse the
same event ID on retries; use a new ID for genuinely new work. Waiting for a
future condition should use `wait_until`, not repeated `automation_event` calls.

## Delivery and recovery

- Events are accepted durably before acknowledgement. Delivery IDs are
  deduplicated per automation for seven days, with 20,000 receipts per workspace.
- Code runs serially per automation, preserving state order. Each automation
  holds at most 32 unfinished events; a full queue returns 429 for retry later.
- Event data is bounded to 32 KB. Script limits remain 30 seconds, 128 MB,
  64 KB state and four concurrent workers across the workspace.
- A quiet event completes a history row without opening an AI conversation.
  Only `send` requests an AI run; its text is passed as untrusted records under
  the automation's approved instructions. Existing AI caps/backoff still apply.
- Queued events survive restart. A crash during code execution is marked
  uncertain/failed and is not automatically rerun. Inspect external effects
  before submitting a new ID. External writes still need provider idempotency
  keys; arbitrary remote side effects are not exactly-once transactions.
- Changing code, arguments, instructions or execution authority clears state
  and rejects old in-flight results. Scheduler bookkeeping does not. Queued
  events also carry the definition fingerprint and fail if it changes.
- Event routines and their runs/state/receipts live in `routines-events.json`;
  thread/action waits live in `waits-events.json`. Older releases ignore these
  files instead of treating event work as ordinary AI work. Workspace restore
  pauses event routines and fails active event runs; waits are not restored.

Event schedules have no timer, no startup run, and no calendar occurrence.
Create a separate automation to change between timed and event-only execution.
The Automations page shows **On event**, script output and run history.

## Boundaries and next extensions

This provides a reusable code/event foundation, not a claim that every
integration is already wired to it. Existing connected-app triggers and public
webhook triggers still use their existing actions; an integration can publish
to the authenticated event endpoint. Useful next steps are first-class routing
from those trigger types to approved code, durable workflow resume actions,
composable multi-request waits, and a side-effect-free simulation interface.

Routine scripts retain the existing Team Cloud refusal until member-scoped
script execution can preserve the original actor's authority. Sleeping clouds
need ingress to wake them for external events; local thread waits are reconciled
when the workspace resumes. No cloud-cost or throughput benchmark is implied.
