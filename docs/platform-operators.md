# Build a bot builder in your app

Use [the matching SDK and server](platform.md). Run the following code in a private provisioning service. The management token controls the workspace. Never proxy arbitrary SDK methods from a customer's browser. Derive workspace, tenant, access policy and bot IDs from your own trusted directory.

## Create a bot from a form

The form can show a name, role, instructions and approved connections. Validate what the signed-in operator can change. Generate a stable bot ID for each creation request. Keep customers with independent administrators or storage in separate workspaces.

```ts
import { createAdminClient, createPlatformClient } from "@mausbot/sdk"

const admin = createAdminClient({
  endpoint: process.env.OMB_ADMIN_ENDPOINT!,
  token: process.env.OMB_ADMIN_TOKEN!
})
const { bot, installation } = await admin.bots.provision({
  id: "north-sales", tenant: "north", name: "Piper",
  title: "Sales assistant", instructions: "Summarize enquiries for the sales team."
})
const sales = createPlatformClient({
  endpoint: installation.endpoint, tenant: installation.tenant, token: installation.key
})
```

Use the server's HTTPS origin without a path and a dedicated expiring admin token from the [headless CLI](headless-cli.md). For example, on the server run `openmausbot token create "SDK operator" --scope admin --expires 90d --out operator-token` and move the token into your secret manager. Only a trusted local fixture should use `local: true` on loopback. Platform keys cannot manage the server. `install`, `provision`, `rotate`, `recover` and `disable` work only on the server's own machine or on the origin named by `OMB_PLATFORM_ADMIN_ORIGIN`; the other calls answer wherever the main server is reachable, guarded only by the admin token ([details](platform.md#onboard-a-tenant)).

Provisioning creates an admin-visible bot with computers and connectors off, enables confined Bot API access and binds a tenant. Save `bot.id`, `installation.id` and the endpoint in your directory. Store the one-time backend, worker and monitor keys separately. Send only the display fields to the UI. Issue a [short record session](platform.md#add-chat-to-a-record) when a user opens the bot.

Creation and installation are separate writes. If interrupted, reconcile the stable ID using `admin.bots.list()` and private Bot API settings. Call `install(id, tenant)` only for a verified unbound bot. Rotate lost credentials explicitly. `update(id, patch)` edits the profile. `disable` deletes platform history and `remove` deletes a bot after API access is off. Removing the teammate who provisioned an installation does not delete it: it is put on hold until `recover`.

## Connect tools

- For native bot tasks, use `admin.connections.apps()` to show account status. Start `authorize("gmail", "sales")`, show the returned consent URL to the authorised operator, then refresh the inventory. Disconnect a specific account with `disconnect("gmail", accountId)`.
- For an approved HTTPS MCP endpoint, call `addMcp("stock", endpoint)`. The server starts disabled. Review workspace-wide access, including native bots that inherit all servers, before calling `setMcpEnabled("stock", true)`. Use `startMcpLogin` and `checkMcpLogin` in the same operator context. If the provider requires paste-back, submit its complete callback to `finishMcpLogin`. Keep callback URLs private. Use `signOutMcp` to revoke local sign-in. Only allow your vetted destinations.
- Inspect `mcp(bot.id)`. Replace native access explicitly with `setAccess(bot.id, { apps: { gmail: "read" }, accounts: { gmail: [accountId] }, mcpServers: ["stock"] })`. Select accounts deliberately. A workspace connection can be shared by other bots.
- Confined platform chat and delegation do not inherit native tools. For an embedded workflow, bind a fixed [MCP action](../packages/mausbot-sdk/README.md#workers-and-tenant-routing) in your worker, validate parameters and recheck access at execution. Use a separate native task bot for privileged jobs.

## Let one bot ask another

Create a second installation for inventory in the same workspace and tenant. Both bots must have matching audience permissions. The receiving backend chooses who can ask questions.

```ts
await stock.setSenders([installation.id])
const review = await sales.delegate({
  target: stockInstallation.id,
  sourceRunId: completedChat.id,
  instruction: "Check whether the enquiry has enough detail for a stock lookup."
}, { idempotencyKey: "enquiry-41-review-v1" })
```

Use installation IDs. The receiver gets the instruction and the completed assistant reply as untrusted data in a fresh thread. The result stays on the sender's run list with the same subject and resource. The backend controls handoffs. Sessions cannot delegate. Delegated replies cannot start another handoff or serve as a parent thread. Replace the entire sender list with `[]` to revoke. This blocks future access through the link, but cannot recall information already delivered. Reauthorise after rotation or recovery. See the [working example](../examples/embedded-team.mjs).

## Run headless work

Use a trusted operator process and a dedicated native bot for internal tasks. Customer text must never directly select a command, computer, web destination or credential.

```ts
const ops = await admin.bots.create({ name: "Stock checks", computer: "off" })
const task = await admin.tasks.start(ops.id, "Summarize today's test inventory.", {
  requestId: "inventory-check-20261218"
})
const job = await admin.tasks.wait(task.threadId, AbortSignal.timeout(60_000))
if (job.state === "completed") {
  const { messages } = await admin.tasks.messages(task.threadId)
}
```

Persist the thread ID. Reuse the same 16–80 character request ID for retries of the same task. Handle `needs-input`, `failed`, `stalled` and `idle` explicitly. Aborting a wait leaves the job running. Use `tasks.job` to resume observation or `tasks.interrupt` to request a stop.

| Need | Operator API |
| --- | --- |
| Internal team chat | `teams.createRoom(name, [firstBotId, secondBotId])` and `teams.send(room, text, requestId, mentions)`. Native rooms share workspace history and permissions. |
| Scheduled prompt | `routines.schedule(botId, name, prompt, "0 9 * * 1-5", "Europe/London")` creates a disabled cron routine with overlap skipped. Review it before `setEnabled(routine.id, true)`. For zero-model waits, use a workflow event. |
| Local VM or browser | `computers.attach(ops.id, "vm")` or `"browser"` selects an existing host capability. Configure the runtime on the server first. Use `"off"` to detach. |
| Cloud computer | With Boat configured, attach `"boat"`, check `computers.status` and call `provisionBoat` deliberately. This can incur charges. Use `sleep` when idle. |
| Fixed remote job | Register `computers.boatAction({ botId, command, authorize, lookup })` as a workflow handler. Keep commands fixed in operator code on a dedicated box. Use a restricted service around the admin client. Reconcile uncertain side effects at the destination before retrying. A success receipt records exit status, not business verification. |
| Headless web step | Pass a worker-owned Playwright browser to `browserAction({ browser, authorize, perform, lookup })`. Each step gets a fresh context. Restrict network egress, credentials and allowed origins separately. Close the browser at worker shutdown. |

To try the last option, build with `pnpm demo:team`. In an environment with Playwright and Chromium installed, run this module from the repository root with Node 24 and `--experimental-strip-types`. It uses a local test page.

```js
import { chromium } from "playwright"
import { runTeam } from "./examples/embedded-team.mjs"

const browser = await chromium.launch({ headless: true })
try { await runTeam(browser) } finally { await browser.close() }
```

## Manage a fleet

An enterprise Linux fleet agent and its management origin are prerequisites. Use `workspaces.create({ slug, admins, members, cap, memory })` to provision, `list()` for status and usage, and `membership(slug, email, "add")` for chat-only access by default. Configure each workspace's own origin and operator credential before provisioning its bots. `suspend` and `resume` affect the whole workspace. `retire` requests removal with data retained. Establish an independent [backup and restore procedure](platform-operations.md) first.
