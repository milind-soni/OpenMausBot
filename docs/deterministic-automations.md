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

To wait for multiple requests, add `others` with one to nine more
`{"thread":"...","request":"..."}` entries. Set `match` to `"all"` (default)
or `"any"`. With `"any"` and `"succeeded"`, one failure leaves the wait
open while another request could succeed. Lost visibility or an unprovable
outcome stops the entire wait.

## Author an event automation

The agent uses `trigger` with `action: "create"`, `when: "schedule"`,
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

Event schedules have no recurring timer, startup run or calendar occurrence.
Create a separate automation to change between timed and event-only execution.
The Automations page shows **On event**, script output and run history.

## Connect an app or webhook

In a personal workspace, create a trigger with `when: "app_event"` or
`when: "webhook"` and `automation_id` set to an enabled event script owned
by the same bot. Use `automationId` in the authenticated HTTP creation body
at `/api/app-triggers` or `/api/webhooks`. For example, a webhook body is

```json
{"name":"Builds","botId":"release-bot","prompt":"","automationId":"<routine UUID>","payloadFilter":{"branch":"main"}}
```

The existing receiver authentication, filters, limits and retry identities
apply. Each accepted app delivery has its own run. The script receives
`app.event` or `webhook.received`. Its `event.data` contains `triggerId`,
`deliveryId`, `name`, `payload`, `test` and, for apps, `app`. Treat the
payload as untrusted. Test deliveries can run code. Use simulation to preview
without side effects. A paused or missing destination prevents dispatch.
Create a new trigger to change the destination. Routed definitions live in
`app-triggers-events.json` and `webhooks-events.json`.

## Record what a script verified

An export can finish running while some rows still need processing. Return
`{ state: { cursor }, result: "partial" }` to keep the cursor and report that
distinction. `scriptRun.result` keeps the latest reported result across
quiet checks and failures. Use a run row's `scriptResult` for that execution
alone. A completed run describes execution.
Only `verified` represents a business result the approved script checked.

Use `needs_input` when a person must supply information, or `unknown` when
an effect is uncertain. Reconcile the original operation before writing
again. These values do not change the schedule or start a retry. Only
`verified` can accompany `done: true`. No result can accompany `send`.
Scripts that omit `result` keep their existing behavior.

For an asynchronous check, use a keyed event checkpoint with a deadline.
The matching event wakes the approved script, which must check the evidence
and return another result. An event ID or an accepted submission alone
cannot establish success.

```js
if (event?.type === "submitted" && !state) {
  const key = event.data.key
  return { state: { key }, result: "pending",
    resume: { types: ["export.ready"], key, at: now + 60000 } }
}
if (event?.type === "export.ready" && state?.key && event.data?.key === state.key) {
  const response = await fetch("https://example.org/exports/" + encodeURIComponent(state.key))
  const report = await response.json()
  if (response.status === 200 && report.id === state.key && report.validated === true)
    return { result: "verified", done: true }
  return { result: "unknown" }
}
```

Expiry records `unknown` without running the pending script again. When a
matching event consumes the checkpoint, the result stays `unknown` until
the script reports its finding, even if the host stops. Each distinct event
after the checkpoint ends is a new input. Keep handlers idempotent.

## Pause a workflow and resume it

An event script can save one checkpoint. For example, publish a start event
with a release identifier in `data.key`. Then submit an approval event with
that same key before the deadline.

```js
if (!event) return
if (!state) {
  if (event.type !== "start" || typeof event.data?.key !== "string") return
  return {
    state: { release: event.data.key },
    resume: { types: ["approved"], key: event.data.key, at: now + 3600000 }
  }
}
return { state: { ...state, result: event.type }, done: true }
```

The script starts at the top with the saved state when any listed type
matches (up to 16), subject to the optional `event.data.key` check.
An optional deadline is an epoch timestamp in milliseconds up to 30 days
ahead. It produces `workflow.timeout` and also works alone. An event received
at or after that deadline cannot beat the timer. Unrelated events finish
quietly without starting a script worker. A checkpoint survives restart and
is consumed before execution. Return another checkpoint to wait again.
`resume` cannot accompany `send` or `done`.

Send the same event body to `POST /api/routines/:id/simulate` to preview
the saved script against current state. The response action is `wait`,
`ignored`, `quiet`, `done`, `send` or `failed`. Tools and network calls
are unavailable. Simulation does not start AI, change state, consume a
checkpoint, enqueue a run or reserve the event ID.

Team Cloud accepts state-only event scripts. Access to tools, the network,
AI sends and external code routes requires a personal workspace. External
events require ingress to wake a sleeping cloud. Local waits reconcile on
workspace resume.
