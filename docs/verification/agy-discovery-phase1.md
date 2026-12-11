# Discovery Phase 1 isolation

This candidate adds regression coverage and an opt-in remote-directory relay diagnostic. It changes no argument acceptance, approvals, budgets or default tool exposure. It does not establish a fix for Google HTTP 400.

Set `OMB_DISCOVERY_DIAGNOSTICS=1` in the remote relay subprocess environment to emit JSON lines on stderr. All other values emit nothing. The diagnostic contains hashed request/action identities, argument root type, full catalog SHA256 and serialized byte count, result status/serialized byte count, and rounded elapsed milliseconds. Hashes permit correlation without emitting arbitrary action names or ids. They are unkeyed fingerprints, not anonymization guarantees. No argument values, result bodies, prompts, headers, exception messages or provider text are emitted. A sink/serialization failure is ignored. No provider trace/rejected field is exposed by this relay; no field is invented. The stdio gate and native CLI logs are outside this diagnostic's coverage. Set the flag on the actual remote relay, not just the coordinating bot.

## Reproduce

Use Node 24+ and the source's existing pinned dependencies. No install is needed when dependencies are already available.

```sh
pnpm exec vitest run server/discovery-diagnostics.test.ts server/drivers/discovery-payload-regression.test.ts server/drivers/antigravity-discovery.test.ts server/drivers/acp/antigravity-discovery-approval.test.ts server/mcp-gate.test.ts server/mcp-remote-proxy.test.ts server/drivers/session-tool-budget.test.ts
pnpm exec vitest run server/drivers/acp/acp.test.ts -t 'evicts internal-error processes without replaying'
pnpm exec tsc -p tsconfig.server.json --noEmit
```

Native inference is separately opt-in, with a fixture-only loopback MCP backend and host capability requests denied. Explicitly designate the existing personal pilot profile; do not copy credentials. The CLI owns its synthetic sessions in that profile, while each run has a fresh temporary working folder and HOME. Session model selection is confirmed as Hydrogen before each prompt. No account/default application configuration is changed by this harness. CLI version is pinned to 1.5.27; receipt records its binary SHA256. It runs two clean repeats of wrapper and typed declarations with the same task data. It stops on classified provider/auth failure or bounded timeout. Successful tool dispatches remain distinct from successful next-turn continuation. This bypasses the application relay and tests native declaration/inference behavior only; application authorization is covered by the separate ACP fixture tests.

```sh
AGY_PHASE1_NATIVE=1 AGY_BINARY=/absolute/path/to/pinned/agy \
AGY_PILOT_PROFILE=/absolute/path/to/existing/personal/pilot \
PROBE_OUTPUT_DIR=/absolute/path/to/evidence \
node --experimental-strip-types scripts/testing/agy-phase1-native.mjs
```

Run with `AGY_PHASE1_CASE=refresh` to execute only the stronger refresh/resume case and write `native-refresh-receipt.json`. Earlier receipts with a disclosed B name and no SSE subscription cannot qualify refresh.

The native refresh case starts with discovery action A (`discover_b`), promotes a typed B, and emits list_changed through a streamable-HTTP SSE connection. Receipts distinguish notification delivery, reread, B dispatch, next-step and process restart/resume. A tool call's success does not prove the model read a declaration: require a new tools/list catalog receipt as well. A missing SSE subscription is a transport observation, not a universal conclusion about Antigravity.

Synthetic payload tests cover arrays of strings/objects, empty arrays, union members, Unicode/escaping, 1/4/20 rows, invalid roots/rows, delayed out-of-order results and small-schema fidelity. Existing allocator and approval tests cover full catalogs, original-action identity and one-shot grants. They do not establish real-provider reliability, oversized typed promotion, a production completed-write ledger or a repair for invalid provider history.
