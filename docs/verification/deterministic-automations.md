# Deterministic waits and event automations

Run only disposable fixtures; no live app, model, GitHub or cloud account is
required.

```sh
pnpm exec vitest run server/deterministic-automations.e2e.test.ts
pnpm exec vitest run server/app-triggers.test.ts server/routine-due.test.ts server/host/routine-script-host.test.ts
pnpm exec vitest run server/wait-thread.test.ts server/host/routine-scripts.test.ts server/automation-storage.test.ts
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/automations-journey.ui.e2e.test.ts -t 'shows event-only'
```

The server fixture starts two fake-engine conversations, pins the target
request, and creates an event-only script. After the target completes, its
wait fires exactly once and the script records `wait.fired` without opening
an AI conversation. It then publishes the same HTTP event twice, checks the
shared run ID and single state increment, and checks self-wait, inaccessible
thread, oversized payload and paused-automation refusals. Evidence includes
requests/results and the isolated server's log path in the adjacent
`.deterministic-automations.json` file.

Unit simulations cover the published CI example's running-to-failed transition
and rerun attempts; args edited during scheduled/manual checks; unrelated
threads; already completed, waiting, failed, cancelled, interrupted and missing
requests; restart reconciliation; expiration; ordered events and queue limits;
duplicate IDs after restart; queued versus interrupted script recovery; edited
and cancelled events; explicit AI escalation; and legacy-file isolation.
One hundred five-second timer advances make zero additional thread-state
reads after registration. This is a deterministic idle-work comparison, not a
production CPU or cloud-cost measurement.

The loopback receiver checks filtered deliveries, retries, same-bot routing,
paused destinations and simulation before committing the same event. The
fake app broker exercises Slack filtering, ordered deliveries across restart
and refusal after account revocation. Workflow tests cover typed and keyed
events, overdue deadlines, interrupted tool calls, simulated sends, blocked
tools, and desktop and cloud wake times.

The UI fixture captures before/after screenshots for Midnight and Daylight,
plus event output at 1440px and 390px widths. It checks the On event label,
script output and horizontal overflow in the existing Automations screen.

Captured fixture evidence: [Midnight before](evidence/deterministic-automations/01-before-midnight.png), [Daylight before](evidence/deterministic-automations/02-before-daylight.png), [Midnight desktop](evidence/deterministic-automations/03-event-midnight-1440.png), [Midnight narrow](evidence/deterministic-automations/04-event-midnight-390.png), [Daylight desktop](evidence/deterministic-automations/05-event-daylight-1440.png), [Daylight narrow](evidence/deterministic-automations/06-event-daylight-390.png).
