# Embed OpenMausBot in a product

Use the TypeScript SDK to add an assistant or approval flow inside an app your customers already use. Your team builds the buttons and connects the business data. OpenMausBot (OMB) keeps the conversation, tracks each step and records approvals. A worker you run calls the tools you allow. For a single question and reply, start with the [Bot API](bot-api.md).

**Setting up your own server for the first time?** Follow [Set up the MausBot SDK](https://docs.openmausbot.com/docs/self-hosting/sdk-setup): it ends with a bot that answers your backend.

**Self-hosting?** Start with [evaluation, licensing and launch](platform-onboarding.md). To build a **Create bot** form, connect apps, delegate to a second bot or run browser and VM tasks, see the [operator guide](platform-operators.md).

## What the user sees

A salesperson opens enquiry 41 in a dealership CRM and clicks **Remind me when this car is in stock**.

1. The CRM displays **Waiting for stock**. OMB saves the request. Waiting uses no model calls.
2. The stock system reports availability. The CRM shows **Create a task for me to call about a test drive?** with Approve and Reject buttons.
3. The salesperson approves. The worker checks access and the current enquiry version, creates one CRM task and returns its ID. The CRM can link to the task. No call or customer message is sent.

The same pattern works for a support ticket awaiting checks or a purchase order awaiting review. Chat is optional. A record ID scopes access. To answer questions about a record, your backend must also supply the authorized facts or connect a permitted tool.

## Try a chat box

One command, with Node 24. It needs no AI key and no account:

```sh
curl -fsSL https://raw.githubusercontent.com/milind-soni/OpenMausBot/main/examples/embedded-chat/try.mjs | node
```

It installs the SDK and a MausBot server into a new folder, `mausbot-chat-demo`, and opens a page where two people each have their own conversation about a record. The answers are scripted until you connect an AI. The [example's page](../examples/embedded-chat/README.md) explains the code and how to run it against your own server.

## Run the dealership example

Use Node 24, Git and pnpm. This checkout includes the [CRM simulation](../examples/dealership.mjs) and builds the SDK locally. It uses disposable data and simulated approval. You need no customer account, payment provider or model key.

```sh
git init omb-demo
cd omb-demo
git fetch --depth=1 https://github.com/milind-soni/OpenMausBot.git mausbot-sdk-v0.2.0-rc.3
git checkout --detach FETCH_HEAD
pnpm install --frozen-lockfile
pnpm demo:platform --crm
```

The demo delivers the same stock event twice and pauses the dealer after approval. It checks that no task is created while paused. On resumption the last line reads **Dealer resumed • One CRM task after two deliveries • Receipt task-1**.

Run `pnpm demo:team` to [create a sales bot and an inventory specialist](../examples/embedded-team.mjs), delegate one question and approve a stock check in a disposable workspace. The model and stock data are simulated. You can also [try a real headless browser](platform-operators.md#run-headless-work).

Run `pnpm demo:platform` for [chat and a two-step support workflow](../examples/embedded-platform.mjs) using an in-memory Model Context Protocol (MCP) server. Run `pnpm demo:recovery` to rehearse encrypted backup and restore.

## Connect your product

| Where | What to implement |
| --- | --- |
| Your UI | Show the question, status and exact proposed change. Send the user’s decision to your backend. |
| Your backend | Verify sign-in, subscription and record permissions. Select the dealer’s installation. Call `propose` and save the run ID against the enquiry. |
| Your event handler | Verify the stock notification and match it to the dealer and enquiry before calling `publish` with the saved run ID. Reuse the delivery key on retries. |
| Reviewer session | Use `watch` and `get` to display the current plan. Call `decide` only after the authorized person chooses. |
| Your worker | Recheck access and version. Use the CRM API or a fixed MCP tool to create the task. Persist the step key and receipt at the destination. |

See [admin setup and subscriptions](platform-admin.md) for who manages access and usage.

Install the SDK in your backend with Node 22 or later. It is a release candidate: add `--save-exact` to stay on one version. Run the OMB server on Node 24.

```sh
npm install @mausbot/sdk
```

For a local build, run `npm pack ./packages/mausbot-sdk` from the checkout and install the resulting tarball. See the [HTTP and SDK reference](../packages/mausbot-sdk/README.md).

## Onboard a tenant

1. Give each tenant a fresh, dedicated bot. Use separate workspaces for independent companies with separate administrators, storage or residency requirements. Bots in a workspace share operators, host resources and a database. Everyone who can prompt a given bot may learn its instructions and memory.
2. Enable [Bot API](bot-api.md#turning-it-on) with a confined engine and **Acts as me** off. As an admin on the trusted app origin, send `POST /api/bots/<botId>/bot-api/platform` with JSON `{"action":"enable","tenant":"north"}`. Tenant IDs are case sensitive and use 1–96 letters, digits, underscores or hyphens. Use opaque IDs. One tenant is free; more need a licence ([details](platform-operations.md#tenants-and-the-licence)).
3. Save `id` as the installation ID and `endpoint` as its URL. Deliver the one-time `key` to your backend and `workerKey` only to that tenant’s worker via your secret manager. Give `monitorKey` only to your monitoring service. Enabling the tenant invalidates the previous Bot API key and blocks the regular Bot API endpoint. The binding survives disabling and reenabling on the same journal; reenabling a tenant's last installation needs a free place ([details](platform-operations.md#tenants-and-the-licence)).
4. Route only `/hooks/platform/v1/<botId>/*` to the receiver over HTTPS, preserving authorization and `X-OMB-Tenant`. Allow requests lasting over 20 seconds, and [two connections for each open chat page](platform-operations.md#how-many-chat-pages-can-be-open). Use one OMB writer per persistent workspace. The installation route, `POST /api/bots/<botId>/bot-api/platform`, answers only requests made directly on the server's own machine. Through a proxy, a socket or from another machine it answers 403 `admin_origin_required`, unless `OMB_PLATFORM_ADMIN_ORIGIN` names the origin the request arrives on (for example `https://omb-admin.internal` behind a proxy of your own; the server compares it with the forwarded Host, so your public proxy must not serve that host). The repository's Caddyfiles also refuse it. On a server made by the installer, from version 0.1.217, run the installation calls with `sudo /opt/openmausbot/openmausbot platform …`, or set `OMB_PLATFORM_ADMIN_ORIGIN=http://127.0.0.1:PORT`, the only form the installer serves, which it answers on the server's loopback only ([details](platform-operators.md#on-the-server-itself)). The other operator calls use the ordinary app API: they answer wherever the main server is reachable, guarded only by the admin token, which behind `deploy/Caddyfile` or on a hosted Cloud is the public app origin. Keep the admin token on trusted infrastructure.

## Add chat to a record

The [chat example](../examples/embedded-chat/README.md) is a small server and one page. It handles sign-in, reloads, expired sessions and failures. The calls it makes are these. Save them as `chat.mjs` beside the keys file and run `node chat.mjs`:

```ts
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { createSessionClient, createTenantRouter } from "@mausbot/sdk"

// The keys file of one customer, as `openmausbot platform provision` writes it.
const { id: installation, tenant, endpoint, key } = JSON.parse(readFileSync("north-sales.json", "utf8"))
// Your directory: one entry per customer, by tenant.
const directory = new Map([[tenant, { installation, endpoint, token: key }]])
const backendFor = createTenantRouter(async id => directory.get(id))

// From your own sign-in and your own permission check, never from the request body.
const user = { id: "user-1", tenant }
const record = { id: "enquiry-41", facts: "Budget: 18,000" }

const backend = await backendFor(user.tenant)
const grant = await backend.createSession({
  subject: user.id, resource: record.id, permissions: ["read", "chat"]
})
const chat = createSessionClient({ endpoint, tenant: user.tenant, token: grant.token })

const message = `${record.facts}\n\nWhat is the budget?`
let run = await chat.send({ message }, { idempotencyKey: randomUUID() })
while (run.status === "starting" || run.status === "running") {
  await sleep(1000)
  run = await chat.get(run.id)
}
console.log(run.status, run.kind === "message" ? run.reply : "")
```

Resolve tenant and subject from authenticated identity. Authorize the resource before issuing a grant. The router checks the installed tenant and installation ID. Never accept the endpoint, credentials or roles from the request body. Keep the session token on your backend and pass messages through it: the bot's server does not take calls from web pages. A session lasts five minutes unless you set `ttlSeconds`; on 401 create another one and repeat the call with the same `idempotencyKey`. Revoke sessions on logout or access changes. Use `parentId` to continue the latest completed turn. A failed turn cannot be continued: send the next message without `parentId`, which starts a new conversation. When the bot has no free place, the run stays `starting` until it has ([details](platform-operations.md#when-a-bot-is-busy)).

## Execute a workflow

- Propose an immutable `action` and up to seven `nextSteps`. Supply the expected version for **each** step. Optional `wait` gates the first review on a timestamp or matching event. Authenticate the source before calling `publish`. Time gates advance on access or an open event watch, without invoking AI.
- Show the reviewer the entire ordered plan, record and expiry. Grant `decide` only to an authorized reviewer for that scope. Their approval covers all steps. To require another review, submit another proposal. Engine approvals stay in OMB.
- Run `createWorkflowWorker` with the tenant’s worker key, installation ID and an explicit handler map. Call `run(signal, report)` under a supervisor or `tick()` for one pass. A pass attempts one step per eligible run. Restarting recovers outstanding work from OMB. Back off on network errors and alert on `blocked`, `unhandled`, `uncertain` or `unavailable`.
- For MCP, provide a connected, tenant-authenticated client to `mcpAction`. Pin the tool and destination in worker configuration. Validate the approved values, recheck authorization and pass only mapped arguments. Require conditional writes and deduplication by `context.idempotencyKey` at the destination. The [example](../examples/embedded-platform.mjs) shows both MCP and application handlers.

## Before going live

Follow the [operations guide](platform-operations.md) to configure alerts, schedule backups and test recovery. Run `pnpm demo:recovery` for a local rehearsal with a temporary workspace.

- Test with two tenant identities and the real customer’s sandbox (two installed tenants need a licence). Check record permissions, disabled users, duplicate deliveries, stale versions, lost responses and receipts. Set per-customer ingress limits and monitor job age, failures and queue depth. Review [licensing](../LICENSING.md) for hosted and white-label deployments.
- A timeout can leave an `executing` step. Implement read-only `lookup` using the step key. Return a receipt only for an authoritative outcome. If unknown, investigate before calling `finish`. Never automatically resubmit. Completed steps remain applied after failure, cancellation or expiry.
- Protect `platform-v1/runs.db` and `bot-api.json` on encrypted storage. The journal contains action inputs and receipts. Chat stays in ordinary OMB threads. Portable exports omit the journal. Keep consistent private backups and reconcile pending writes before resuming after restore. A missing journal blocks use until an admin restores it or sends `recover` ([operations guide](platform-operations.md#restore-without-replaying-writes)).
- Send `{"action":"rotate","tenant":"north"}` to the admin endpoint to replace all three credentials and revoke sessions while preserving history. Restarting also expires sessions. **Disable deletes platform history** and requires reconciliation of executing steps first. Bot deletion also erases history. When the teammate who provisioned an installation leaves, its credentials are revoked and it is put on hold with its history kept; `recover` issues new ones. Export required audit records to your own system first.
