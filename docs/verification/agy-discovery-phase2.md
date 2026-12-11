# Experimental Antigravity prompt-boundary selection

This candidate is an isolated experiment on reviewed Phase1 source5650de8. All new switches are off by default. It does not identify or resolve the reported Google HTTP400, and it must not be installed or activated as part of fixture qualification.

## App path and decisions

`acpMcpServers` invokes `planBoundary` only for Antigravity with both `OMB_ANTIGRAVITY_TOOL_DISCOVERY=1` and `OMB_DISCOVERY_BOUNDARY=1`. A prompt boundary reads metadata for that application conversation (bot and thread), its exact tool scope and current source catalogs. A central immutable snapshot counts every mounted MCP server's native-prefixed definitions, built-in tools, directory triplets and selected aliases, with no allocator headroom past55000 bytes. Individual advertised schemas must fit2000 bytes. The normal allocator and HTTP conversion are bypassed for those already-planned mounts, preventing a later allocator from weakening selected schemas or changing the central total.

Every mount uses an outer gate. The gate reads the current upstream catalog and checks its identity against the boundary snapshot before serving the frozen list. An upstream catalog change or list_changed notification blocks calls until a new requested boundary. The gate cannot silently adopt a new declaration mid-prompt. No notification-based same-generation execution is used. Original source catalogs are recorded for the next boundary; the initial unknown external catalog exposes only a bounded generic triplet. Core catalogs must be known: unknown core catalogs explicitly refuse the experiment rather than estimate their size. A first cold external describe can request selection for the very next prompt after all mounted source catalogs have been recorded. Requests bind the exact complete recorded catalog and reject missing or changed sources. The native harness starts cold without a separate warm-up prompt.

`describe_tool` requests an action for the next prompt. It never runs the action or changes the current catalog. Requests persist in bounded per-server atomic metadata files, keyed to bot/thread, scope hash and whole-catalog hash. Separate files avoid concurrent writers on different servers overwriting each other's selection. Scope/catalog changes invalidate requests. The production ACP path binds the cache to a hash of the acknowledged native session; an explicit reset or different resume target clears selection hints. Native session identifiers are not stored raw in this cache. Selected catalogs bind to the in-memory turn using a symbol preserved by ordinary turn clones; prompts and argument values never enter this metadata. Source schemas and names are metadata, not anonymous data. Files are private0600 under0700 directories. These records are a disposable cache; long-lived cache retention/garbage collection is not implemented here.

Promotion removes only schema annotation words at schema positions, never properties, enum values, unions, required arrays, item types or constraints. A compiler must validate the complete original schema. Unsupported schemas are explicitly refused. Full schemas that cannot fit are explicitly refused unless the separate `OMB_DISCOVERY_ARGUMENTS_JSON=1` experiment is enabled. The snapshot records per-action refusal reasons for unsupported schemas, size and central-cap saturation, and describe reports them. Directory access remains available subject to existing approval and scope checks.

A selected alias identifies exactly one original server/action. JSON aliases use a distinct j_ namespace so a transport change cannot silently reuse a typed alias. The production ACP prompt receives bounded per-alias transport instructions from the exact same frozen selection; these grant no permissions. Native experiments must include this app-path prompt note, because declarations alone did not reliably make the model choose the envelope. A JSON alias accepts only `{arguments_json: string}`. A single strict JSON.parse produces an object, with a128000-byte text bound, depth32, finite safe integer checks, and full original-schema validation without coercion, defaults, removal, eval or malformed-input repair. The approval resolver and relay share this parser and validator. The approval UI names the original action and displays its parsed argument object, with existing secret redaction. Divergent ACP identity/title/argument surfaces are rejected. The native permission is one-shot; a selected alias does not grant access. The gate rechecks original action and arguments under the current scope before forwarding. Direct guesses of hidden original names through the selected entrypoints are rejected; generic call_tool retains original-action validation. Existing no-retry-after-accepted-prompt behavior remains in force; this is not a durable write-deduplication system.

## Native fixtures

`server/testing/fixtures/notion-boundary-tools.json` contains metadata-only assertion schemas from the authorized Notion registration, with annotation descriptions removed and no account records or identifiers. The actual source metadata and measurements remain in the evidence folder. All fixture values are invented. The native runner never calls Notion or a connected app.

The runner mounts a loopback HTTP bridge over the production outer gate, which runs the production remote proxy against a synthetic HTTP backend. It uses `acpMcpServers`, canonical `directoryToolCall` permission resolution, and real gate processes. The bridge is a test-only accommodation for native transport, not a new production endpoint. Native filesystem, terminal and other host requests are denied. Only one-shot permissions for known fixture actions/metadata are answered.

Arms: generic directory baseline with the full assertion schemas; typed selection with a smaller complete synthetic contract; and full Notion assertion schemas with per-action JSON fallback where needed. The typed-small contract is intentionally smaller than the full registration, so this is functional qualification, not a controlled reliability comparison between identical schemas. Each arm requests four create-pages rows with nested Person string arrays and empty arrays, a heterogeneous fetch/update-page/create-database batch, a new requested fetch continuation, and process-restarted/resumed-history fetch. Selection persistence must be exact without re-description. The backend compares exact complete payload values and order, validates schemas, and rejects duplicate accepted actions. Delays are180/80/5ms on the heterogeneous backend actions; receipts distinguish observed overlap/out-of-order completion from serialized native requests.

Run only with explicit existing pilot authorization, pinned CLI1.5.27/SHA256 and Hydrogen:

```sh
AGY_PHASE2_NATIVE=1 AGY_BINARY=/path/to/pinned/agy \
AGY_PILOT_PROFILE=/path/to/existing/authorized/pilot \
PROBE_OUTPUT_DIR=/path/to/evidence \
node --experimental-strip-types scripts/testing/agy-phase2-native.mjs
```

The runner permits at most two repeats and preserves metadata-only receipts, including rejected attempts. Provider session files remain in the designated pilot store; credentials are neither inspected nor copied. The runner records rejected synthetic argument shapes and validator keyword/path errors without values. The four-page prompt explicitly uses arguments_json only when its advertised schema declares that field. Receipt success requires every explicit assertion, not merely transport completion. See the dated worker report for actually executed results and interrupted preflights.

## Controlled pilot requirements and rollback

No live default, account, model, package, service or real Notion data is changed by this candidate. Independent review is required before a separate maintenance task. That task needs an exact reviewed source/private snapshot/artifact hash, an isolated build with the packaged gate path verified, and a full pilot mount inventory. Preflight must read all core catalogs (including any connected-app aggregation and scope-wrapped builtins) and establish that the exact snapshot fits every cap. Unknown core catalogs fail closed and have no automatic bootstrap in this candidate. No flags should be applied to a normal account to discover whether its mounts work.

The pilot needs a separate conversation with a distinct application/pilot metadata directory, the existing authorized provider profile used in place, explicit allowlisted synthetic endpoints first, and no pending prompt or accepted write during activation. Both selection and JSON flags remain opt-in, scoped to the pilot engine process. A real-account write pilot requires its own explicit authorization and expected records. Do not repeat an uncertain write to test recovery. Native provider-internal history pairing, real Notion behavior, actual Google rejected-field diagnosis, cross-platform operation and HTTP400 resolution remain outside synthetic qualification.

Rollback at an idle requested prompt boundary: remove the two experimental flags and restore the prior reviewed artifact/config using the normal maintenance procedure. Retain the existing discovery flag only if it was previously enabled. Keep provider history and audit evidence; archive disposable experimental selection metadata. Resume only after confirming the last completed writes and original approval/scope behavior. A service restart and running-artifact attestation, if needed, belong to that separately authorized maintenance task; file readback alone does not prove the running source.

## Readiness rework (2026-12-09, not activated)

The v2 bounded namespace cold-boots from the original agents turn constructor even
behind scope gates. Conditional/remote catalogs use metadata-only tools/list on
the already selected mount, then pin the first returned hash. An optional
`SendTurnInput.discoveryCatalogs` contract accepts exact schema metadata bound to
`boundaryMountIdentity` of the actual scoped mount. It never creates a remote
session, changes bot settings, or reads another bot's cached catalog. A missing
agents constructor refuses rather than guessing a profile.

Every mount retains a three-entry original-action directory. Protected core tools
also stay eager under the existing core Gemini fitting rules; selected actions
retain full semantic schemas or explicit per-action JSON transport. This reserves
protected entrypoints first, then requested aliases. Other core tools remain
reachable lazily, rather than arbitrarily dropping a prefix of their declarations.
Core directory calls join the same canonical original-action approval and scope
resolution as custom discovery calls. Truly unsatisfiable protected/catalog
requirements refuse with their measured required bytes and cap.

Metadata admission is serialized across processes and fail-closed: 64MiB including
replacement staging, 2048 files including staging, 64 sessions, 32 immutable
catalog generations per session, 4MiB/file, and at most16 mounts. Stable catalog
paths overwrite without accumulating generations. Churn exhausts a bounded
namespace and explicitly refuses; it never evicts an active/inflight manifest,
selection or native binding. There is deliberately no online garbage collector
and no automatic stale-lock stealing. Restart/resume preserves all committed
metadata. Reviewed offline namespace rotation is required after exhaustion or a
crashed-writer lock, and must invalidate hints before requested continuation;
provider history must be retained and completed writes never replayed. This is a
bounded availability tradeoff, not a continuous-production retention claim.

Full-catalog fixture qualification distinguishes an exact isolated turn profile
from a live pilot capture. Local supported connected-app fallback contracts are
constructed locally; unknown remote session catalogs remain a live-capture gate.
Real integrations are metadata-only fixtures with host/actions disabled. Earlier
candidate archives remain immutable; rework requires a fresh version and hashes.
