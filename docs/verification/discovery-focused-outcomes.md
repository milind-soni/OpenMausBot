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

A separately packaged stable-base candidate was exercised with actual native CLI 1.5.28 and 1.5.29, Hydrogen/high, against synthetic actions only. The 1.5.29 uncertainty run retained one synthetic effect, a successful read sibling, an explicit uncertain answer and an unsuccessful turn. There was no duplicate uncertain-write attempt in that run.

The separate 1.5.29 valid-run audit recorded two backend write attempts while ACP exposed one native call identity. A fixture duplicate guard refused the second attempt, leaving one effect; this does not establish exactly-once execution or absence of replay in the native path. The origin of that extra dispatch is unresolved. No credential, account, transcript, host receipt or private test identifier is included here. No real-account or rendered-UI qualification is claimed. These package observations are not native runs of this publication branch.

Native call IDs are not proven causal approval-to-egress identities. Forwarded metadata is untrusted; missing replies never establish no effects. Do not replay an uncertain mutation. Guidance does not guarantee all model envelopes are valid.
