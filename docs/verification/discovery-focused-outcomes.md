# Discovered action validation and outcomes

A generic `call_tool` envelope must contain an original action name and an object in `arguments`. JSON text is rejected with an object-vs-JSON diagnostic; it is not silently normalized. Original schemas, scopes and approval decisions still apply.

ACP records bounded per-turn outcomes by native call identifier. A normal end-of-turn with rejected, failed or missing outcomes is not reported as success. Independent completed attempts are retained; an unrelated successful identifier does not establish correction. Failed replies may follow effects, so uncertainty is explicit. These terminal outcomes are excluded from automatic routine/Chief retry. No execution queue, durable journal, recovery platform or sandbox changes are included.

## Reproduce

```sh
node_modules/.bin/vitest run server/drivers/acp/action-outcomes.test.ts server/drivers/acp/turn-state.test.ts server/drivers/acp/antigravity-discovery-approval.test.ts server/drivers/discovery-empty-wrapper.test.ts server/routine-recovery.test.ts server/host/chief-notices-retry.test.ts server/mcp-directory.test.ts
npm run build:server
node scripts/testing/build-outcome-driver.mjs
OUTCOME_DRIVER_MODULE="file://$PWD/dist-server/outcome-driver-probe.js" node_modules/.bin/vitest run server/drivers/acp/discovery-outcomes-process.test.ts
```

The process matrix uses scripted ACP and synthetic MCP, not a model. It covers JSON-string rejection, nested objects, empty finals, rejection followed by a different call, denial/cancellation/scope precedence, successful siblings and uncertain effects.

## Qualification limits

This publication now includes upstream stable v0.1.205 and the turn-selected
approved skill reader. Application runtime source matches the private maintained
fork; package suffix and artifact-specific package harness stay in the fork.
Historical actual-model observations refer to earlier separately pinned candidates,
not this source. Current checks and exact heads are recorded in PR #9202.
No universal native transport fix, real-account action, full-catalog qualification,
rendered-UI proof or deployment is claimed. No experimental queue, journal,
sandbox or recovery framework is included.

## Publication source base

The v0.1.205 application source is imported from upstream snapshot
`18c43af89ca3fe0ff5b5740ccff31bdc5d961e35`. The public submission keeps
`.github/workflows` exactly as it was at destination head
`31dd6eaaf63bbfe2789f978acd079e0074571dbf`: publishing workflows is outside
this change. This is a source import, not a claim of exact upstream ancestry.
Outside workflow definitions and this explanation, the tree matches tested
public candidate `f55bae2464835ad4b2ec37b1d9d1dcd14a47ffb3`.
