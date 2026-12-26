# Usage ledger

## Sub-features

- Append one row per settled turn to `<data>/usage/YYYY-MM.jsonl`: bot, model,
  engine, tokens, the cost with where it came from (`costSource: "reported"`
  from the engine, or `"estimated"` from list prices when the engine reports
  tokens but no price), and who asked.
- Book each turn to the sender of the message that started it, captured when
  the message was accepted. A message that queues behind someone else's turn,
  or is steered into it, or someone pressing Steer, does not re-book that
  turn; the queued message's own turn is booked to its sender. A guarded relay
  (the Slack worker) may name the person it acts for with `onBehalfOf`.
- Name the asker: the email a person signed in with, else their device label;
  this computer for loopback; the routine; or "bot to bot" for a peer hop.
- Read a period back grouped by bot, model, person, day or engine, and export
  one CSV line per turn. Owners only; a chat-only device gets 403.
- Keep the SDK tenant with each row, taken from the bot's installation when the
  turn starts and never from the request, and add up what each customer cost.
  Work a tenant's bot hands to a bot of no tenant counts as that tenant's,
  whichever turn finishes first, and so does the turn that follows a wait set
  in that work. A tenant removed later, or while the turn runs, keeps its rows.
  A platform key, a session and a chat-only device are refused on every usage
  route.
- Keep message text out of the ledger.
- Record each turn as a trace: its turn id, start and end, the turn that
  started it (a delegation, a resume, a room handoff), its outcome, and one
  span line per AI step and tool call in `<data>/usage/spans/YYYY-MM-DD.jsonl`
  (names, times, token counts and one clipped, redacted detail; no arguments,
  outputs, prompts or replies). Span lines older than 90 days are pruned; the
  per-turn totals on the usage row stay. Rows from before traces show as
  untimed runs.
- POST a turn's settled record once to the `postTurnHook` callback in
  `config.json` (`{ "url": "https://…", "timeoutMs"?: 100–60000 }`, five
  seconds when absent) when its usage settles as `complete`: botId, threadId,
  turnId, runId (a routine run's id), usageStatus, input, cachedInput, output,
  reasoning, costUsd, costSource, billing, model, driverKind and outcome, each
  `null` where the row has none. A `partial` or `unavailable` turn never
  reaches it. The ledger never waits for the answer: a call that fails or
  times out is only logged.

## User path

Settings → Spending, in Simple and Advanced mode, opens on the period's charts
(`GET /api/usage/insights`, bucketed by the viewer's time zone): the total
against the same number of days before, each provider's share and daily line,
turns, cost per turn, cache hit rate and turn length, when work happens by
weekday and hour, tokens by type, spend by person, and a breakdown by model,
bot, person, provider or day. On a server with SDK tenants the breakdown opens
on Customer and lists all of them, with the work linked to none last. Spend and
Tokens switch the whole page. Every run
follows; opening a run shows its trace waterfall. In a chat, each
turn's work line reads "Worked for …" with **View trace** beside it. **Export
CSV** stays one line per turn.

## Driving it

```sh
pnpm exec vitest run --no-file-parallelism server/usage-ledger-api.test.ts server/usage-attribution.e2e.test.ts
pnpm exec vitest run --no-file-parallelism server/local-model-usage.e2e.test.ts
pnpm exec vitest run --no-file-parallelism server/customer-cost.e2e.test.ts
pnpm exec vitest run server/post-turn-hook.test.ts
```

The test launches a fresh `control-omb` fixture with the repository's fake
engine, creates a bot, sends one turn as the owner through the control surface
and one as a paired device with a label, waits for both to settle, then checks
the month file has exactly two rows with the right triggers and no message
text, that `GET /api/usage` groups them by person and by bot with the fake
engine's `0.01` per turn, that `GET /api/usage.csv` returns three lines, and
that a client-scoped device is refused. It prints the fixture's server log
path as evidence and removes its temporary home.

`server/usage-attribution.e2e.test.ts` boots the server against the fake Claude, ACP
and Codex engines in a disposable home and reads the month file back: an ACP
turn on `grok-4.7` is booked at xAI's list price and marked estimated while an
unlisted model stays unpriced; a paired person's queued message, a live steer
and a queue Steer leave the owner's running turn booked to the owner, while
the queued message's own turn (1:1 and in a room) is the person's; and a
guarded send with `onBehalfOf` is booked to that person, one without it to
this machine, and a chat-only device cannot reach the route at all. It also
sends two turns to a Claude bot whose fake CLI restores the session's running
cost on `--resume` (`FAKE_CLAUDE_COST_STATE`), the way the real CLI does: the
second turn's result says 0.02, and both rows must still read 0.01.

`server/customer-cost.e2e.test.ts` starts a fixture whose licence allows two
tenants, chats with their bots through the SDK, has one bot ask another of the
same tenant, and sends the owner's own bot a message. It then removes a tenant
while that tenant's bot is still answering. The SDK's `admin.usage.tenants`,
the page's `customers` and the CSV's last column must agree on three, two and
one turns. Its
backend, worker and monitor keys, a session and a chat-only device must get 403
on all three usage routes.

Three more tests in that file have a tenant's bot hand work to the owner's own
bots, and compare turns and tokens. What the owner's bot sends into a chat
the tenant's bot opened counts for no tenant, also when a restart cuts it, and
neither does a turn already running when its bot is installed for a tenant. In
the second, the owner's bot waits for a file (`wait_until`) and the server
restarts before the file is there: the turn that follows, and the work it hands
on, count for the tenant, and the owner's next question in that chat doesn't. In
the last one the owner stops handed-on work that waits for memory
(`OMB_TEST_MEMORY_GATE`), then asks something in that chat, which counts for no
tenant either.

One test deletes a tenant's bot and one of the owner's while both are answering.
Both turns must keep their row, the first with its tenant, and neither bot may
announce that it finished.

The post-turn hook test in `server/usage-ledger-api.test.ts` starts a fixture
whose `postTurnHook` names a loopback callback that acknowledges the first
call, resets the second and never answers the third. Three turns settle, the
callback is sent one record per turn that equals its ledger row, and all three
rows are written although two calls failed.

A second test in the same file stops the fixture while a callback is still in
flight: the callback answers a second and a half later, and the shutdown waits
for it, so its answer is delivered and nothing is logged as failed.

For the same by hand:

```sh
node --experimental-strip-types scripts/control-omb.ts launch
pnpm control:omb new-bot --name Probe --url http://127.0.0.1:PORT
pnpm control:omb send --bot BOT_ID --text "hello" --url http://127.0.0.1:PORT
pnpm control:omb wait --bot BOT_ID --timeout 30 --url http://127.0.0.1:PORT
cat DATA_DIR/usage/$(date -u +%Y-%m).jsonl
```

Then open the printed preview, go to Settings → Usage, and confirm the run is
listed with its bot, and that **Where it went** shows it under **Bot** and under
**Person** as "This computer".

## Traces

```sh
pnpm exec vitest run server/usage-trace server/usage-traces.e2e.test.ts src/lib/usage-trace.test.ts
```

The e2e sends a person's message to a Chief whose scripted engine delegates to a
teammate that calls two agents tools, then reads `GET /api/usage/traces` and
`GET /api/usage/traces/:id`: one root, the teammate's turn and the Chief's resumed
turn nested under the first, each tool timed by the server, and totals that add
up. The unit tests cover nesting, timing, a tool still open at the end of its
turn, OMB receipts against engine events, Codex's thread totals, old untimed
rows, groups, a parent loop, 2,000 tool calls in one turn and a 500-span trace
read from disk.

To look at the page:

```sh
node --experimental-strip-types scripts/verify-usage-traces.ts
```

It launches a scripted fixture, runs three delegated jobs (one left running for
the Live badge), stretches one into a realistic job with browser and computer
steps, adds two rows from before traces, mounts the Usage page alone and prints
its preview URL.

## Unit regressions

The chat header's input/output breakdown has a separate real-renderer fixture:

```sh
OMB_UI_E2E=1 pnpm exec vitest run scripts/testing/usage-details-ui.e2e.test.ts
```

It launches a disposable app, sends one scripted-engine turn through the composer,
waits for settlement, and checks that the tooltip separates 10 uncached input,
2 cached input, and 5 output tokens. The synthetic $0.01 cost remains the compact
headline. Its JSON evidence sits next to the fixture log; no live account is used.

```sh
pnpm exec vitest run server/usage-ledger.test.ts src/lib/usage-trace.test.ts server/request-auth.test.ts
```

These cover month files and 0600 modes, torn lines, clamped tokens, a blocked
directory never failing the turn, range parsing, every grouping, spreadsheet
formula neutralisation in the CSV, the localized person labels, and the admin
scope on both routes. They also check the reader: it reads only what was added
to a month file, reads the file whole after any other change, and lets other
work run after every 1,000 rows.

`server/routes/usage-csv.test.ts` downloads a CSV in parts and closes one
halfway. `server/routes/usage-at-once.test.ts` opens several pages at once, in
one test twelve with 160 MB of memory, and closes some early.
`server/usage-insights.test.ts` includes a zone that is off by three quarters of
an hour and one whose clocks change by half an hour.

## Gotchas

- Everything on the Spending page goes through the whole period's rows, a batch
  at a time, so the server keeps answering while a long record takes seconds to
  add up. The rows of about 200,000 turns stay in memory; a longer period is
  read from disk each time. The page loads again after a turn starts or ends,
  but rests ten times as long as the last load took.
- The server adds up for one request at a time, because each holds the whole
  period in memory, and drops a sum whose page has gone. A CSV download doesn't
  wait in that line.
- `tenant` is on rows booked since the ledger kept it. Older rows have none and
  show under "Not linked to a customer", like the owner's own bots. A turn has
  the tenant its bot is installed for when it starts, else its parent turn's,
  else the one saved with the wait it follows. After a restart the parent is
  unknown, so work one bot handed to another is then linked to none: a guess
  could name the wrong tenant. A wait keeps its tenant in `waits.json`, and
  its follow-up's run in `routines.json`; the app is sent neither.
- A background job in another bot's chat, such as its title or a compaction,
  has no turn, so it is linked to none even when that chat is work for a tenant.
- The summary MausBot writes itself when a conversation outgrows its model
  (the `compaction` side job) is not booked, so a customer's cost leaves it out.
  The engine's own compaction and a warm summary are booked.
- Rows are appended when `turn.completed` folds, whether the turn succeeded
  or failed: a failed turn is booked with the tokens and cost it reported, and
  its row carries the failed outcome. Only a turn that never settles leaves no
  row: one refused before it started, one the server stopped before, and one
  whose bot was deleted while its engine took over five seconds to say what the
  stopped turn used.
- The cost column is what the engine reported (real on a metered key, an
  equivalent on a subscription or local model) or, for engines that report none, an estimate
  from `server/model-prices.ts`, marked `~` in History and People and labelled
  in the CSV's `cost_source` column. A model with no known price stays
  unpriced; the summary counts those turns separately instead of treating them
  as free.
- OpenAI-compatible servers on loopback, a private network or explicitly marked
  `local` book `billing: "local"`. Their tokens and turns stay in Usage and
  their estimates still count toward spend caps, but not toward billed spend.
  Existing ledger rows are never rewritten.
- The DeepSeek Harness (`dsh`) ACP prompt result carries no usage. The driver
  reads the tokens for each model call, including subagent calls, from dsh's
  session logs. The cost is estimated from the model name after the provider,
  with any trailing tag removed, and only for the names DeepSeek's own price
  page lists; another provider's name for the model stays unpriced.
- Claude's `total_cost_usd` is a running total, not a turn's figure: it grows
  across the turns of one CLI process and, on `--resume`, starts from a cost
  the CLI restored. The driver books each turn's growth. For a resumed
  process it finds the restored state among the session's recent results in
  `<data>/claude-cost-history.json`; without one, that first turn keeps its
  whole figure.
- A member's chat-only device cannot open traces: the routes are owner-only,
  like the rest of Usage, and a trace leaves out turns in threads its viewer
  cannot see.
