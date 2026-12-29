# Spend cap and sell prices

## Sub-features

- Refuse every new turn once the month's cost (reported, plus estimates for
  engines that report tokens but no price) reaches the workspace cap: the
  message routes answer 409 with `code: "spend_cap"`, and a routine, peer hop
  or webhook stops in `startTurn` with the same refusal.
- Notify admins once a month when the month crosses the warning percentage and
  once when it reaches the cap (`notify` frames of kind `spend`, withheld from
  client sessions), remembered across restarts in `<data>/usage/alerts.json`.
- Count a turn the moment it settles, not when the ledger's append lands or a
  cache expires, however long the turn ran: a booked turn counts from memory
  until its row lands, and never twice once it has.
- Book memory upkeep's helper calls to the same ledger and check the cap
  before each capture, organization and contradiction call. Record the helper
  model rather than the bot's conversational model. Deterministic tidy steps
  do not spend tokens and still run at the cap.
- Price turns from the operator's list (`driver/model`, then model, then
  `default`) into a billable column in `/api/usage` and its CSV.
- Estimate a cost the engine did not report from the vendor's list price. The
  operator's price for the model counts instead when neither of its rates is
  above the list, because then it is what they pay, and for a model without a
  list price. Only a price in US dollars counts. In another currency a model
  without a list price has no known cost, and neither the cap nor a usage cap
  counts the number as dollars.
- Do nothing at all without the `budgets` / `billing` entitlements.

## User path

Settings → Usage → **Monthly spend limit** and **Sell prices** (enterprise).
The History card shows a billable column once prices exist; the composer's
send is refused with the limit message once the cap is reached.

## Driving it

```sh
pnpm exec vitest run --no-file-parallelism server/spend-cap-api.test.ts
```

The test writes a stand-in enterprise layer (the folder shape core loads,
granting `budgets` and `billing`) and launches the `control-omb` fixture with
it through `launchVerificationServer(..., { dir, licenseKey })`. It sets a
$0.015 cap and a default price list, sends two turns that the fake engine
books at $0.01 each, and checks the third is refused with 409 `spend_cap`,
that `/api/usage` reports the cap exceeded, warned, and priced, that the CSV
carries `billable_usd` and `billable_currency`, and that raising the cap lets
the next turn through.
It also holds an admin and a chat-only event stream open across the two turns
and checks the admin gets exactly one warning and one cap notice and the
chat-only device gets neither.
Another case writes sell prices to `config.json` for an engine that reports
tokens and no price: as `USD`, as `INR`, and as `rupees`, which is no currency
code. The sell price is above the list, so each time a listed model costs its
list price, and the billable column uses the sell price and names its currency.
A model without a list price costs the sell price in dollars. With the other
two it is counted beside the cap as one with no known cost, and three turns
stay far below a $100 cap.
It prints the fixture's server log path and removes its temporary homes.
The memory regression also proves that one helper reaching the cap blocks
the next step in that same upkeep pass, and that raising the cap resumes it.

For the same by hand, launch a fixture with `OMB_ENTERPRISE_DIR` pointing at a
folder whose `server/index.js` exports such a `register()`, and
`OMB_LICENSE_KEY` set to any value, then use the normal chat-turn commands.

## Unit regressions

```sh
pnpm exec vitest run server/spend.test.ts server/model-prices.test.ts server/prices.ts server/config.test.ts src/components/UsageBudget.test.ts server/usage-ledger.test.ts src/lib/notify.test.ts
```

These cover price precedence and cached-input pricing, month-to-date sums
with the short cache and the just-booked note, inert behaviour without an
entitlement or a cap, the warning threshold, the 409 shape, the saver
persisting `anthropic`, `budgets` and `billing`, the cards rendering only
with their entitlements, the billable column in summaries and CSV, estimated
costs counting against the cap, the list-price table (every entry sourced and
dated, unknown models unpriced, the operator's price only where it isn't above
the list or the list has none), and the once-a-month notices surviving a restart.

## Gotchas

- The cap counts what engines report (real cost on workspace keys, an
  equivalent on personal subscriptions) plus list-price estimates for engines
  that report none. A workspace on subscriptions alone can hit a cap without a
  bill, and a turn on a model the list does not know counts nothing.
- Missing helper token usage stays unpriced unless the provider reports a
  cost; it is not treated as a known zero-dollar call. Already-started calls
  may finish above the cap, which stops subsequent calls rather than reserving
  an unknown future cost.
- Rows written before estimates existed keep `costUsd: null` and stay
  unpriced; only turns settled after the upgrade are estimated, so the month
  of the upgrade can undercount Codex/OpenRouter spend.
- The renderer's cards are proven from fixtures, not driven headlessly here.
