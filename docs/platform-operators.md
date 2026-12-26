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

Use the server's HTTPS origin without a path and a dedicated expiring admin token from the [headless CLI](headless-cli.md). For example, on the server run `openmausbot token create "SDK operator" --scope admin --expires 90d --out operator-token` and move the token into your secret manager. Only a trusted local fixture should use `local: true` on loopback. Platform keys cannot manage the server. `install`, `provision`, `rotate`, `recover` and `disable` work only on the server's own machine or on the origin named by `OMB_PLATFORM_ADMIN_ORIGIN` ([below](#on-the-server-itself)); the other calls answer wherever the main server is reachable, guarded only by the admin token ([details](platform.md#onboard-a-tenant)). From SDK 0.2.0-rc.4, a refusal elsewhere throws an `AdminError` whose `code` is `admin_origin_required`, and an `AdminError` carries the server's reason in `code` when it sent one.

Provisioning creates an admin-visible bot with computers and connectors off, enables confined Bot API access and binds a tenant. Save `bot.id`, `installation.id` and the endpoint in your directory. Store the one-time backend, worker and monitor keys separately. Send only the display fields to the UI. Issue a [short record session](platform.md#add-chat-to-a-record) when a user opens the bot.

Creation and installation are separate writes. From SDK 0.2.0-rc.4, when the server refuses the installation, `provision` switches the new bot's Bot API off and removes the bot, and `install` switches off only a Bot API it switched on, so the same call can be made again. A bot that could not be taken back is named in the error's `leftBehind`; it is never deleted while its Bot API is on. If interrupted, reconcile the stable ID using `admin.bots.list()` and private Bot API settings. Call `install(id, tenant)` only for a verified unbound bot. Rotate lost credentials explicitly. `update(id, patch)` edits the profile. `disable` deletes platform history and `remove` deletes a bot after API access is off. Removing the teammate who provisioned an installation does not delete it: it is put on hold until `recover`.

## On the server itself

On a server made by the installer, MausBot runs in a container, so its own machine is inside that container. Run the installation calls there with the command the installer puts beside its settings. The command needs server version 0.1.217 or newer, which has the `platform` verb:

```sh
sudo /opt/openmausbot/openmausbot platform provision north-sales --tenant north --name Piper --model openai/gpt-6.2-sol --out north-sales.json
```

`--out` is required and names a new file on the server that only root can read. It holds the `endpoint`, `tenant`, `key`, `workerKey` and `monitorKey` for your secret manager. Through this command the keys never go to standard output, so a forgotten `--out` is refused before anything changes, and they never reach a terminal or a job's log. `platform install`, `rotate`, `recover` and `disable` take a bot ID and `--tenant` the same way (`sudo /opt/openmausbot/openmausbot help platform provision`). On a server started with `openmausbot serve`, run `openmausbot platform …` as the user that runs it; on the Podman service, `(umask 077; podman exec -i openmausbot openmausbot platform … --out - > north-sales.json)`. Both listen on the machine's own loopback, so there the SDK can also use `http://127.0.0.1:8799` with an admin token, from the machine itself or through an SSH tunnel. A server started with `OMB_LOOPBACK_TRUST=service` does not trust commands on its own machine: give the command an admin token with `--url http://127.0.0.1:8799 --token-file FILE`.

The bot's AI must take platform calls: Claude, Codex or an API-key AI. A server made by the installer starts with none set up. Give it a key with `sudo /opt/openmausbot/openmausbot engine set openai --key-file /dev/stdin < key.txt` (or another kind from `help engine set`), or install and sign in the Claude or Codex engine from the app. A bot on another kind of engine is refused, and `provision` removes it again: pass `--model` with one of these. Claude, Codex or an API-key AI that is not installed, or has no key or sign-in yet, does not stop the installation: the bot is installed with a warning from this command (the SDK gives none), and its calls fail until the engine is ready. Such a run says why in `failure`, sent by servers from 0.1.217 and typed from the SDK after 0.2.0-rc.3, to the backend key only: `engine_missing`, `engine_auth` or another of the [codes](../packages/mausbot-sdk/README.md#delivery-and-limits). Check `openmausbot engine list` first; it shows a missing engine, but in 0.1.217 an engine whose key the provider refuses still says available. One tenant is free; more need a licence key that allows more ([details](platform-operations.md#tenants-and-the-licence)).

To make these calls from your provisioning service with the SDK instead, add `OMB_PLATFORM_ADMIN_ORIGIN=http://127.0.0.1:8798` to `/opt/openmausbot/.env` and run the installer again. The server then answers that origin on port 8798 of the server's loopback only, never on its public address. Use `http://127.0.0.1:8798` as the admin client's `endpoint` on the server, or from another machine through an SSH tunnel (`ssh -N -L 8798:127.0.0.1:8798 you@server`), with an admin token. The setting is kept across `update.sh` and later installer runs. To turn it off, delete the line and run the installer again. An installer-made server serves only this `http://127.0.0.1:PORT` form; another value in `.env` is left unused, with a note.

With the setting on, three limits remain. Do not add a site to the Caddyfile that answers every host, such as `:80 { … }`: a request to it naming `Host: 127.0.0.1:8798` would reach the route from the internet. Other containers on the install's Compose network can reach the listener too; by default only the server and Caddy are on it. And use Docker 28 or later with the provider's firewall closed to everything but 80 and 443, since some older Docker versions on Linux let machines on the same network segment reach ports published on the loopback address. Every call there still needs an admin's sign-in or token. Either can change customers here through the `platform` command and the SDK, without a sign-in link made on the server: that rule protects the public address, and reaching this one already takes access to the server.

## From the app

From 0.1.218, an admin of the server can do this in the app too: **Settings → Customers** lists each customer (a tenant) with its bots, state, last activity and the chats answered and failed over seven days. From 0.1.219, the list keeps itself up to date while you look at it. The page adds a customer and downloads its keys once, in the format of `--out`; sends a test message; replaces keys; stops a customer's access (every bot it has) and turns it on again; and removes a customer. It appears for admins only, and only where the licence includes tenants or a tenant is installed.

Reading needs an admin. Changes work only in a browser signed in with a link made on the server itself, once per browser: run `openmausbot pair` there (`sudo /opt/openmausbot/openmausbot pair` on a server made by the installer) and open its link in that browser. The installer's sign-in link is one. Sign-ins from before the update to 0.1.218 don't count: that browser needs a new link. Any other sign-in, an admin token, a member and another site are refused, because an admin token can make sign-in codes from anywhere and new keys are shown on this page. Such a browser can make keys until you sign it out in Settings → Devices, so treat it like SSH access.

Open the page over https, or through an SSH tunnel with the server's own port at both ends; over plain http nothing can be changed. Where `OMB_PLATFORM_ADMIN_ORIGIN` is set, changes work only at that address, and `openmausbot pair` prints a second link to it, marked **SDK customers**. From 0.1.219, that link opens Settings → Customers after Connect. On a server with tenants, its bots cannot open, read or use this server's own pages in the Chrome you lent them. If one of their tabs there still ends up on such a page, no change is taken from anyone until it has left; take that tab back or close it, then try again in a minute.

A test message runs the way the customer's messages do and shows in the bot's chats, but the customer's backend does not see it and the list does not count it. What it costs is on the Spending page, with the customer's other turns. When the bot has no free place, it [waits its turn](platform-operations.md#when-a-bot-is-busy) as one more person's message.

### Keep bots away from your customers' keys

What stops a bot from making or replacing a customer's keys is the [bots' sandbox](bot-box.md): a command inside it can't read the server's settings, keys or database, and reaches none of its routes but the bots' own. The installer turns it on and refuses to finish without it. **Bots' sandbox** under **Updates**, on the server's own page in Settings, says so. Never use `--no-sandbox` on a server with customers.

Without the sandbox (`openmausbot serve`, the Podman service, or `deploy/docker-compose.yml` without `deploy/box/compose.box.yaml`), a bot that can run commands acts as the server's owner, and can make and replace your customers' keys. The Customers page and the server's log say when the sandbox is off. `OMB_LOOPBACK_TRUST=service` alone does not stop it: the server then refuses its calls, but its commands still run as the server's own user and can add a sign-in to the server's files. Use both: `OMB_BOT_BOX=required` and `OMB_LOOPBACK_TRUST=service`.

With `service`, commands on the server need an admin's token. On your own computer, make one:

```sh
openmausbot login https://maus.example.com
openmausbot token create "Server commands" --scope admin --expires 30d --out admin-token
```

Then pass it along with each command, so it never stays on the server. This makes a sign-in link:

```sh
ssh you@server 'sudo /opt/openmausbot/openmausbot pair --token-file /dev/stdin' < admin-token
```

`openmausbot serve`, started in a terminal, also prints one link of its own at each start.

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

## Read what each customer used

From server version 0.1.218 and SDK 0.2.0-rc.4, one call returns every tenant's use between two UTC days, both included and at most a year apart. It needs an admin token. A tenant's own keys and sessions are refused.

```ts
const { tenants } = await admin.usage.tenants({ from: "2027-01-01", to: "2027-01-31" })
for (const { tenant, turns, costUsd, unpricedTurns } of tenants) {
  if (tenant === null) continue
  console.log(tenant, "used", turns, "turns and cost", costUsd ?? 0, "USD")
  if (unpricedTurns) console.warn(tenant, "also has", unpricedTurns, "turns with no known cost")
}
```

| Field | Meaning |
| --- | --- |
| `tenant` | The tenant, or `null` for work linked to none: your own bots, and all work from before 0.1.218. |
| `costUsd` | What the AI cost. `null` when no turn has a known cost. |
| `estimatedUsd` | The part of `costUsd` the server [estimated](self-hosting.md#spend-limits-and-sell-prices-enterprise), because the AI reported no price. |
| `notBilledUsd` | The part of `costUsd` that ran on a subscription or a local model, so nobody bills you for it. |
| `unpricedTurns` | Turns with no known cost, which `costUsd` leaves out. |
| `billable`, `unbillableTurns` | The same work at the server's sell prices, in the report's `currency`, and the turns it leaves out: no price fits the model, or the AI didn't say how much the turn used. `billable` and `currency` are `null` without sell prices. |

A tenant with no turn in the period is left out. One you removed is still listed for the days it was used. [What each customer costs you](platform-admin.md#what-each-customer-costs-you) says what the figures include. An older server refuses the call with status 400.

## Limit what a tenant uses

From the server version after 0.1.219 and the SDK after 0.2.0-rc.4, you can give a tenant limits for all its bots together. It needs an admin token, and at least one bot installed for the tenant.

```ts
await admin.usage.setLimits("north", { dailyTokens: 500_000, monthlyUsd: 50 })

for (const { tenant, limits, used, reached, resetsAt } of await admin.usage.limits()) {
  console.log(tenant, "used", used.monthlyUsd.toFixed(2), "of", limits.monthlyUsd ?? "unlimited", "USD this month")
  if (reached && resetsAt) console.warn(tenant, "gets no answers until", new Date(resetsAt).toISOString())
}
```

| Field | Meaning |
| --- | --- |
| `dailyUsd`, `monthlyUsd` | What the tenant's AI use may cost in a UTC day and month, in US dollars by the server's own figures. |
| `dailyTokens`, `monthlyTokens` | The tokens it may use, new input plus output. |
| `used` | The same four, as they stand now. |
| `reached`, `resetsAt` | Whether its bots have stopped, and when they answer again: the start of the next UTC day or month, in milliseconds since 1970. |

- `setLimits` replaces all limits of the tenant and answers with what they are now. Each is above 0; leave out what you don't limit. `null` in place of the limits removes them.
- Once one is reached, every new or waiting run of the tenant's bots ends at once as `failed` with `usage_limit`, and a session may read that too. Trying again helps only after `resetsAt`, or once you raise the limit.
- [What counts and what goes on](platform-admin.md#limit-what-a-customer-uses).
- A tenant without a bot on this server gets 404 `unknown_tenant`, and limits that are missing, 0 or not a number get 400 `invalid_limits`. An older server answers both calls with a 404 that has no code.

## Manage a fleet

An enterprise Linux fleet agent and its management origin are prerequisites. Use `workspaces.create({ slug, admins, members, cap, memory })` to provision, `list()` for status and usage, and `membership(slug, email, "add")` for chat-only access by default. Configure each workspace's own origin and operator credential before provisioning its bots. `suspend` and `resume` affect the whole workspace. `retire` requests removal with data retained. Establish an independent [backup and restore procedure](platform-operations.md) first.
