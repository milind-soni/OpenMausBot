# Embed OpenMausBot in a product

Use your own sign-in, interface and business rules. OMB runs confined chat and records approvals. A worker in your infrastructure executes approved changes through your services or MCP.

## Try it without customer data

Use the [SDK release candidate](https://github.com/milind-soni/OpenMausBot/releases/tag/mausbot-sdk-v0.2.0-rc.2) with the matching server revision. From that checkout with Node 24 and pnpm, run `pnpm install --frozen-lockfile` and `pnpm demo:platform`. The [example](../examples/embedded-platform.mjs) uses a disposable server, fake engine, simulated approval and in-memory MCP server. It resolves a ticket and archives it in two steps.

Install the SDK in your backend with Node 22 or later.

```sh
npm install https://github.com/milind-soni/OpenMausBot/releases/download/mausbot-sdk-v0.2.0-rc.2/mausbot-sdk-0.2.0-rc.2.tgz
```

For a local build, run `npm pack ./packages/mausbot-sdk` from the checkout and install the resulting tarball. See the [HTTP and SDK reference](../packages/mausbot-sdk/README.md).

## Onboard a tenant

1. Give each tenant a fresh, dedicated bot. Use separate workspaces for independent companies with separate administrators, storage or residency requirements. Bots in a workspace share operators, host resources and a database. Everyone who can prompt a given bot may learn its instructions and memory.
2. Enable [Bot API](bot-api.md#turning-it-on) with a confined engine and **Acts as me** off. As an admin on the trusted app origin, send `POST /api/bots/<botId>/bot-api/platform` with JSON `{"action":"enable","tenant":"north"}`. Tenant IDs are case sensitive and use 1–96 letters, digits, underscores or hyphens. Use opaque IDs.
3. Save `id` as the installation ID and `endpoint` as its URL. Deliver the one-time `key` to your backend and `workerKey` only to that tenant’s worker via your secret manager. Give `monitorKey` only to your monitoring service. Enabling the tenant invalidates the previous Bot API key and blocks the regular Bot API endpoint. The binding survives disabling and reenabling on the same journal.
4. Route only `/hooks/platform/v1/<botId>/*` to the receiver over HTTPS, preserving authorization and `X-OMB-Tenant`. Allow requests lasting over 20 seconds. Keep management private. Use one OMB writer per persistent workspace.

```ts
import { createTenantRouter, createSessionClient } from "@mausbot/sdk"

const route = createTenantRouter(async tenant => directory.get(tenant))
const backend = await route(identity.tenant)
const { endpoint } = await directory.get(identity.tenant)
const grant = await backend.createSession({
  subject: identity.id, resource: authorizedRecord.id, permissions: ["read", "chat"]
})
const chat = createSessionClient({ endpoint, tenant: identity.tenant, token: grant.token })
const run = await chat.send({ message }, { idempotencyKey: requestId })
```

The private directory returns `{ installation, endpoint, token }`. Resolve tenant and subject from authenticated identity. Authorize the resource before issuing a grant. The router checks the installed tenant and installation ID. Never accept the endpoint, credentials or roles from the request body. Use a backend proxy or same-origin session gateway. Revoke sessions on logout or access changes. Use `get(run.id)` for a reply and `parentId` to continue the latest completed turn.

## Execute a workflow

- Propose an immutable `action` and up to seven `nextSteps`. Supply the expected version for **each** step. Optional `wait` gates the first review on a timestamp or matching event. Authenticate the source before calling `publish`. Time gates advance on access or an open event watch, without invoking AI.
- Show the reviewer the entire ordered plan, record and expiry. Grant `decide` only to an authorized reviewer for that scope. Their approval covers all steps. To require another review, submit another proposal. Engine approvals stay in OMB.
- Run `createWorkflowWorker` with the tenant’s worker key, installation ID and an explicit handler map. Call `run(signal, report)` under a supervisor or `tick()` for one pass. A pass attempts one step per eligible run. Restarting recovers outstanding work from OMB. Back off on network errors and alert on `blocked`, `unhandled`, `uncertain` or `unavailable`.
- For MCP, provide a connected, tenant-authenticated client to `mcpAction`. Pin the tool and destination in worker configuration. Validate the approved values, recheck authorization and pass only mapped arguments. Require conditional writes and deduplication by `context.idempotencyKey` at the destination. The [example](../examples/embedded-platform.mjs) shows both MCP and application handlers.

## Before going live

Follow the [operations guide](platform-operations.md) to configure alerts, schedule backups and test recovery. Run `pnpm demo:recovery` for a local rehearsal with a temporary workspace.

- Test with two tenant identities and the real customer’s sandbox. Check record permissions, disabled users, duplicate deliveries, stale versions, lost responses and receipts. Set per-customer ingress limits and monitor job age, failures and queue depth. Review [licensing](../LICENSING.md) for hosted and white-label deployments.
- A timeout can leave an `executing` step. Implement read-only `lookup` using the step key. Return a receipt only for an authoritative outcome. If unknown, investigate before calling `finish`. Never automatically resubmit. Completed steps remain applied after failure, cancellation or expiry.
- Protect `platform-v1/runs.db` and `bot-api.json` on encrypted storage. The journal contains action inputs and receipts. Chat stays in ordinary OMB threads. Portable exports omit the journal. Keep consistent private backups and reconcile pending writes before resuming after restore. A missing journal blocks use.
- Send `{"action":"rotate","tenant":"north"}` to the admin endpoint to replace all three credentials and revoke sessions while preserving history. Restarting also expires sessions. **Disable deletes platform history** and requires reconciliation of executing steps first. Bot deletion and removal of a credential issuer can also erase history. Export required audit records to your own system first.
