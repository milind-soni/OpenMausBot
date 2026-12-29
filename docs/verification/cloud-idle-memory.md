# Cloud idle memory

A transcript-search worker stops 60 seconds after its last outstanding request
finishes. Another search cancels that timer, and the next search after shutdown
starts a new worker. The eight-request limit, request deadlines, read-only
connections and maintenance interruption behavior remain in force.

A document-comparison result is released at the end of its existing five-minute
cache window, even if nobody asks for another comparison. Paging within that
window still reuses the result. Replacing or clearing it cancels its old expiry.
Neither timer keeps an otherwise finished process alive.

## Before/after benchmark

```sh
node scripts/bench-cloud-idle-memory.mjs 330bb2d4b6 3
```

The baseline argument must name a commit before these lifecycle changes. The
script extracts only the two worker managers from that revision into a temporary
directory and compares them with the checkout, using the same unchanged search
and comparison implementations. Each sample runs in a fresh process with a
256 MiB parent old-space limit. Nothing imports the user's configuration or data.

Search uses a temporary SQLite database with 25,000 synthetic messages across
50 threads: a first request, eight queued searches, idle cleanup, and another
request. Document comparison uses two 6,000-sentence documents, a cached repeat,
expiry, and recomputation. Exact result hashes must agree within and across each
pair. The script checks that an idle search leaves zero workers and uses a WeakRef
to prove that the expired comparison result becomes collectible.

The benchmark advances only the idle timers and wall clock, then explicitly runs
GC between memory samples. It does not wait five real minutes or force GC in
production. RSS depends on the allocator; releasing JavaScript objects does not
necessarily return pages to the OS. Run samples serially without other builds or
tests competing for CPU.

### Linux container reproduction

With a locally available Node 24 image and Docker, from the checkout:

```sh
idle_checkout="$(pwd)"
idle_git="$(git rev-parse --path-format=absolute --git-common-dir)"
docker run --rm --network none --read-only \
  --memory 512m --memory-swap 512m --cpus 1 --pids-limit 128 \
  --tmpfs /tmp:rw,size=128m --user "$(id -u):$(id -g)" \
  --mount "type=bind,source=$idle_checkout,target=$idle_checkout,readonly" \
  --mount "type=bind,source=$idle_git,target=$idle_git,readonly" \
  --workdir "$idle_checkout" node:24 \
  node scripts/bench-cloud-idle-memory.mjs 330bb2d4b6 3
```

The read-only Git mount lets the benchmark read its comparison revision. No
network, live cloud, live database, provider credential or host browser is used.

### Observations, 2026-12-12

Three serial pairs per workload and platform, against `330bb2d4b6`:

| Measurement (median) | macOS arm64, Node 26.7.0 | Linux arm64, Node 24.23.0 |
| --- | ---: | ---: |
| Updated search: RSS released by idle cleanup | 5.922 MiB | 5.457 MiB |
| Baseline search: RSS released on idle | none | none |
| Search workers left after idle, baseline → updated | 1 → 0 | 1 → 0 |
| Next search after idle, baseline → updated | 19.758 → 46.726 ms | 26.744 → 95.739 ms |
| Updated comparison: heap released on expiry | 0.708 MiB | 0.709 MiB |
| Comparison result retained after expiry, baseline → updated | yes → no | yes → no |

The Linux run recorded `memory.max=536870912`, `cpu.max=100000 100000`, and
`pids.max=128`: 512 MiB, one CPU, no swap. The comparison result serialized to
596,799 bytes. Its expiry did not immediately reduce RSS on either platform.
The next search pays worker startup cost; warm searches inside the one-minute
window continue using the same worker. These are modest idle-memory savings,
not a claim that every request is faster or the entire cloud uses only this RAM.

Raw samples: [macOS](evidence/cloud-idle-memory/macos.jsonl) and
[constrained Linux](evidence/cloud-idle-memory/linux-512m.jsonl). Absolute RSS
varies across fresh processes, so the table reports each process's own change
from after-work to after-cleanup, not a subtraction between unrelated processes. Timing samples
also vary with JIT and CPU quota scheduling.

## Regression and task simulation

```sh
pnpm exec vitest run server/message-search-worker.test.ts server/text-changes-worker.test.ts server/routes/what-changed.test.ts shared/text-changes.test.ts server/message-search-unicode.test.ts server/message-db.test.ts server/message-search.e2e.test.ts server/message-search-snippet.e2e.test.ts server/cloud-idle-memory.e2e.test.ts server/bot-visibility.e2e.test.ts --maxWorkers=2
pnpm typecheck
pnpm lint
pnpm check:layers
pnpm build
pnpm test:packaged-server
pnpm exec vitest run scripts/testing/verification-docs.test.ts
```

The lifecycle tests use real workers with controlled timers. They cover a burst
arriving just before expiry, a new worker while the previous one is terminating,
committed changes after restart, queue bounds, interruption, timeout, cache reuse,
replacement expiry and natural subprocess exit without manually closing either
idle resource.

The mixed-task test launches the standard isolated fake-engine server, creates
three chat bots plus a separate document-tool identity, and completes nine chat
turns while running scoped searches and repeated/paged comparisons. It reads
health and settled transcripts through the shared control surface and retains
commands, timings, redacted results and the server log path in an evidence JSON
beside the fixture log. The search-load and visibility fixtures additionally
check responsiveness during scans and authorization after asynchronous results.

The 126-test focused suite, full typecheck, lint, layer checks, production app
build and packaged-server smoke passed locally. The packaged-server smoke also
passed inside an offline Linux arm64 container with one CPU, 1 GiB RAM, no swap,
a read-only checkout and disposable tmpfs. That checks bundled startup, search,
MCP/CLI, backups and clean shutdown; it is not a sustained live-model capacity
test. The full repository test suite and Windows validation were not run locally.
