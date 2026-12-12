# Chat and startup performance

The server and renderer derive a selected conversation branch with the same
backward walk. Ordinary appends and edited branches need only the output array;
late-inserted parents fall back to indexed traversal. Partial history stops at
its missing ancestor. The renderer keeps its existing weak cache and missing-leaf
fallback. No new retained cache, configuration or provider-specific path is added.

Startup recovery reads running helper messages through the partial
`messages_open_subagent` index instead of scanning every message. SQLite maintains
membership when helpers finish, fail, are updated or deleted. An existing database
builds this index on its first open after upgrading.

## Repeatable measurements

```sh
node scripts/bench-conversation-branch.ts
node scripts/bench-subagent-recovery.ts 100000
```

Run serially, without a build or test suite competing for CPU. The branch benchmark
checks exact result parity against the previous map-based implementation for
linear histories, edits, bounded pages and late inserts before timing them. It
reports the median of 101 calls after warmup. It does not time existing UI cache
hits, rendering, model inference or network latency.

The recovery benchmark creates a temporary data directory before importing
configuration, seeds synthetic messages through the real database API, and closes
and removes only that directory. It measures the same query with the index absent
and present, checks result parity and verifies the query plan uses the index.
The median covers 11 calls; `upgradeOpenMs` separately includes database reopening
and the one-time index build. The fixture has one running helper per 10,000 rows;
one in ten messages is a helper record, with the rest ordinary chat text.

## Local observations, 2026-12-12

macOS arm64, Node 26.7.0, based on `68c591e7c9`:

| Branch shape | Rows | Previous median | New median |
| --- | ---: | ---: | ---: |
| Linear | 1,000 | 0.0319 ms | 0.0051 ms |
| Linear | 10,000 | 0.4467 ms | 0.0420 ms |
| Edited | 10,002 | 0.3720 ms | 0.0381 ms |
| Bounded page | 5,000 | 0.2013 ms | 0.0268 ms |
| Late insert | 10,001 | 0.4619 ms | 0.3692 ms |
| Linear | 50,000 | 2.6812 ms | 0.2374 ms |

At 100,000 messages with ten running helpers, the recovery query fell from
74.139 ms to 0.017 ms. Reopening and building the index took 96.265 ms once.
These are component measurements, not total startup or end-to-end chat speedups.
At very small sizes timer/JIT noise matters: the 101-row late-insert case measured
0.0031 ms before and 0.0075 ms after. No Windows/Linux timing or write-throughput
claim is made by these local results.

## Workflow and regression checks

```sh
pnpm exec vitest run shared/conversation-branch.test.ts server/store.test.ts src/state/store.test.ts src/state/snapshot-tail.test.ts src/state/held-in-background.test.ts src/state/tail-review.test.ts server/message-db.test.ts server/host/subagent-messages.test.ts --maxWorkers=2
pnpm exec vitest run server/claude-subagents.e2e.test.ts server/fork-api.e2e.test.ts --maxWorkers=1 --no-file-parallelism
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/control-omb-ui.e2e.test.ts -t 'sends a turn from the composer' --maxWorkers=1 --no-file-parallelism
pnpm typecheck
pnpm lint
pnpm check:layers
pnpm test:packaged-server
```

The helper restart check launches the standard isolated server, sends and waits
through `control-omb`, stops its own child, drops the new index and leaves one
synthetic helper running. After restart, the message API must show that helper
failed with a completion time while preserving completed helpers and the parent
reply. The fixture retains the commands, wait/messages results, before/after
transcripts and server log path in the printed evidence JSON beside the server log.

The fork workflow covers edited branches, explicit earlier leaves, inherited
attachments, continuing a fork and deleting its source. The renderer check uses
a disposable headless browser and the fake engine to send from the composer and
show the reply and tool activity. Unit tests also compare every leaf in reordered
and partially loaded trees against indexed traversal and check stable UI cache
identity. All verification uses synthetic fixture data.
