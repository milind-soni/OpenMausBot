# Queued webhooks and Python workers

The [integration guide](../../integrations/automation-worker/README.md) covers
setup, limits, data handling and operator actions. Use synthetic inputs only.

Run with Node, the locked project dependencies and Python 3.9+ available as
`python3` on macOS and Linux or `python` on Windows.

```sh
pnpm exec vitest run server/automation-queues.test.ts server/automation-queue.e2e.test.ts server/webhook-restart.e2e.test.ts server/webhook-idempotency.test.ts --maxWorkers=1 --no-file-parallelism --reporter=verbose
pnpm typecheck
pnpm lint
pnpm check:layers
pnpm test:packaged-server
```

The queue fixture starts the standard isolated verification server, creates its
own queue via the app API and uses only its advertised loopback webhook
listener. It checks wrong credentials, an absent delivery identity, malformed
or oversized JSON, duplicate receipts and content conflicts. It refuses a
modified Python file before claiming work. A real worker then writes an exact
copy of the incoming bytes, including a large integer, whitespace and Unicode,
to a temporary directory.

Two synthetic purchasing sites share a reference. The fixture checks the
different GL codes in a second SQLite connection, holds a conflicting write
for review, resolves it, and checks the report totals. The routine list stays
unchanged and the fake model receives no turn. Competing workers get one
claim, a paused queue refuses new work, and rotating a credential invalidates
the old one. The test prints a retained `.queues.json` evidence path with job
transitions and the server log location. It closes its own server and removes
its temporary files.

The queue store tests close and reopen SQLite around claims, completions and
uncertain writes. They cover bounded retries, held jobs, expired claims,
repeated administrator actions, capacity, credential separation, encryption,
missing keys, backup exclusions and reporting windows. The separate ordinary
webhook restart fixture records an isolated chat turn and transcript across
a queue/receipt interruption.

These checks use local fixtures. They do not qualify Microsoft 365 delivery,
real purchasing sites, production workloads, service-manager deployment,
hosted browser sessions, login renewal or recovery from loss of the host.
