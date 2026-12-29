# Chat and startup performance

The server checks whether each cached message follows the previous one while
loading the transcript. It maintains that flag on appends and patches. When the
selected leaf ends a single chain, the store can copy the array directly and
find the terminal reply from the end without copying the path. Reply patches
also search from the end. Older leaves, edits and late inserts use the same
branch traversal as the renderer. Partial history stops at its missing ancestor.

Startup recovery reads running helper messages through the partial
`messages_open_subagent` index instead of scanning every message. SQLite maintains
membership when helpers finish, fail, are updated or deleted. An existing database
builds this index on its first open after upgrading.

## Repeatable measurements

```sh
node scripts/bench-conversation-branch.ts
node scripts/bench-chat-store.ts
node scripts/bench-subagent-recovery.ts 100000
```

Run serially, without a build or test suite competing for CPU. The branch benchmark
checks exact result parity against the previous map-based implementation for
linear histories, edits, bounded pages and late inserts before timing them. It
reports the median of 101 calls after warmup. It does not time existing UI cache
hits, rendering, model inference or network latency.

The chat store benchmark imports synthetic UUID-linked messages into a temporary
database. After warming the transcript cache, it times reading the path, patching
the last reply, clearing and setting its terminal flag (two writes), and reading
the path after editing halfway through. Each operation gets 20 warmups and 101
timed samples. To compare revisions, use the same script in both checkouts.

The recovery benchmark creates a temporary data directory before importing
configuration, seeds synthetic messages through the real database API, and closes
and removes only that directory. It measures the same query with the index absent
and present, checks result parity and verifies the query plan uses the index.
The median covers 11 calls; `upgradeOpenMs` separately includes database reopening
and the one-time index build. The fixture has one running helper per 10,000 rows;
one in ten messages is a helper record, with the rest ordinary chat text.

## Cached chat store, 2026-12-14

macOS arm64, Node 26.7.0. Each cell shows the median of three run medians in
milliseconds, alternating `d2cec94468` and the change on the same machine.

| Operation | 10k before | 10k after | 50k before | 50k after |
| --- | ---: | ---: | ---: | ---: |
| Read linear path | 0.1518 | 0.0107 | 0.7647 | 0.0535 |
| Patch last reply | 0.1198 | 0.1036 | 0.4565 | 0.1136 |
| Clear and mark terminal | 0.4355 | 0.1216 | 1.6051 | 0.0713 |
| Read edited path | 0.0928 | 0.0883 | 0.5501 | 0.4615 |

Host load varied. For example, 50k edited path reads ranged from 0.52 to 3.07 ms
before and 0.44 to 1.02 ms after. That traversal is unchanged. These measurements
exclude initial hydration, model time and rendering.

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
pnpm exec vitest run shared/conversation-branch.test.ts server/store.test.ts server/thread-cache.test.ts server/branch-leaf-index.test.ts server/fork-tasks.test.ts server/independent-task-store.test.ts src/state/store.test.ts src/state/snapshot-tail.test.ts src/state/held-in-background.test.ts src/state/tail-review.test.ts server/message-db.test.ts server/host/subagent-messages.test.ts --maxWorkers=2
pnpm exec vitest run server/claude-subagents.e2e.test.ts server/fork-api.e2e.test.ts server/branching.test.ts --maxWorkers=1 --no-file-parallelism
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
