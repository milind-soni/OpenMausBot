# Antigravity external action discovery

When an Antigravity session cannot advertise a complete external catalog, some
otherwise permitted actions can disappear from its advertised tools. The opt-in
`OMB_ANTIGRAVITY_TOOL_DISCOVERY=1` reserves 4,096 bytes per eligible external
catalog and uses the existing searched relay. Unset, `0`, and other values retain
automatic upstream allocation. The 55,000-byte session cap is unchanged.

Set the variable on a dedicated Antigravity engine instance to limit the pilot
to bots assigned to that instance. It does not replace authentication or change
integration scopes. Directory execution resolves the original action and
arguments before scope checks, approval and audit. It permits one-shot approval
only, avoiding an allow-always grant for the generic wrapper. Outer directory
markers must not reach an inner relay beneath a scope gate.

## Regression and isolated native reproduction

```sh
pnpm exec vitest run server/drivers/antigravity-discovery.test.ts server/drivers/acp/antigravity-discovery-approval.test.ts server/mcp-gate.test.ts server/drivers/session-tool-budget.test.ts
```

Build/extract the application package under test. The native fixture requires
agy 1.5.25, 1.5.26 or 1.5.27 and Node 24+, uses disposable HOME/data, five synthetic catalogs,
and a scripted loopback provider. It does not use a provider account or model.

```sh
AGY_BINARY=/absolute/path/to/agy \
OPENMAUSBOT_SOURCE="$PWD" \
PROBE_OUTPUT_DIR=/absolute/path/to/disposable-evidence \
DISCOVERY_FIXTURE_OPT_IN=1 \
node scripts/testing/antigravity-discovery-comparison.mjs /absolute/path/to/extracted/package
```

Explicit assertions require all five discovery triplets across cold, fresh,
warm, scope-denied and restarted sessions, original-action execution approval,
no denied forwarding, and allowed execution after restart. Default-off behavior is covered separately by the allocation/opt-in regression
tests. A completed transport alone
is not a pass. Keep credentials, live services and private transcripts outside
the fixture. Real-model and platform qualification are separate.

## Review boundary

This candidate is based on upstream
`8d0fccd92171fd50f734a5d6fd78faf05265dd1f` (0.1.200, 2026-12-09).
It retains the upstream MCP list-front cache, startup timing, queued-call
validation and cache/clock child-environment isolation. Discovery markers are
also removed from nested relay environments. Process-backed coverage checks
cached discovery calls wait for the live catalog and then enforce original-action
scope; upstream cache timeout, changed-list and failed-start checks remain intact.

Antigravity 1.5.26 and 1.5.27 expose a generic `call_mcp_tool` with `ServerName`,
`ToolName` and `Arguments`, and writes lazy schemas under its private MCP catalog.
The fixture captures and validates this actual schema, calls the directory's
search/describe/call through it, and checks all three lazy catalog entrypoints
for every phase. Every external directory fits its 4,096-byte reservation and
the captured native catalogs remain within the 55,000-byte cap.

The generic ACP envelope is normalized before original-action scope, audit
and approval checks. Search/describe metadata calls retain their canonical
read-only identity; execution unwraps the original action and arguments.
Malformed or conflicting external envelopes fail closed. All discovered
permissions are explicit and one-shot, including metadata; an allow-always
response cannot grant the generic wrapper. Scope-filtered search/describe
remain available when only an original execution is selected.

The fixture checks 18 original executions/approvals and matching audit records,
15 metadata approvals on CLI 1.5.26, no denied forwarding, no wrapper-wide grant,
original arguments, restart/resume and the scripted Codex control. It retains
an explicit version allowlist and records the actual version. CLI 1.5.25's prior
native evidence remains historical; the new generic surface is qualified with
1.5.26 only. No installed CLI, authentication or live configuration is changed.

The focused checks also include `server/bot-box/env.test.ts`: both discovery
variables remain server-only and are denied by the bot environment policy.
No package version, dependencies, installation procedure, or unrelated fixture
repairs belong to this change.

Prior isolated native and real-model acceptance exercised an older revision.
It supports the approach, but does not demonstrate that this candidate ran
live. Exact-head receipts must distinguish unit checks, build checks and
scripted native acceptance from real-model execution. Rendered browser UI,
cookie persistence, Electron, macOS and Windows remain separate qualification
requirements. A Linux browser sandbox restriction is not a passing test.
