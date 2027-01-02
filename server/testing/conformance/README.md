# Harness conformance gate

Run the offline suite or check one redacted JSONL file from the repository root.

```sh
pnpm exec vitest run server/testing/conformance/conformance.test.ts
node server/testing/conformance/check-trace.ts trace.jsonl
```

Omit the filename to read standard input. The checker prints one JSON verdict.
Indices count input lines from one. EOF is the next index and empty input uses zero.
Malformed input takes priority over a violation, which takes priority over a gap.

| Verdict | Exit | Meaning |
| --- | --- | --- |
| `slice` | 0 | The observed slice met the checks it exercised |
| `violation` | 1 | An observation contradicts the named contract |
| `gap` | 2 | The trace lacks a receipt needed to decide |
| `invalid` | 3 | The JSON or event shape is malformed |

## Recording a slice

Use the [event shapes](events.ts) and [contract IDs](contracts.ts). The [fixtures](fixtures.ts)
show how to project independent input evidence and actual helper output into one trace.
Each turn has one increasing generation. Use a fresh mount for a warm turn. Probe
generations are independent and their times use a single monotonic clock.

- A settled wait alone cannot authorize a prompt. Record each named startup status or
  authenticated poll separately. A missing receipt leaves a gap even if a later call succeeds.
- In a projection, `command` is the expected safe command preview, `supplied` is the
  eligible incoming display label, and `summary`, `displaySummary` and `provenance`
  are the actual output. Use `null` for absent fields.
- Use synthetic canaries only. Supply the whole pre-cut input for a preview and the
  complete delivered object for a delivery. These checks cover the supplied canary.
- A child cancellation notification and a descendant census are distinct observations.
  For X06, project only rows unfinished when the burst was cancelled. The SQLite test
  reopens a disposable store and checks the rows before and after explicit settlement.
  It makes no claim about manager recovery or worker survival.

## Evidence boundaries

[Expectations](capabilities.ts) distinguish native, host-emulated, unsupported and
unkept capabilities. The suite checks named helper projections and reduced capture
observations. Static cells carry expectations only. No live CLI runs in CI.

The [H0 excerpts](capture-fixtures.ts) preserve relevant frame order and fields with
shortened IDs, renumbered times and omitted payloads. They cover Codex 0.180.0 cold
and warm startup, Grok 2.0.31 catalog changes and outside writes, Prime Agent 0.10.10
writes, Antigravity 1.6.7 denial and Grok Build SDK 1.5.3 writes and MCP remount.
The reader checks the recorded scenario, including lettered variants. A recorder
`pass` means capture succeeded. A guarded write or an absent READY receipt still
determines the contract verdict.
