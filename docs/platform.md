# Embed OpenMausBot

Use your own interface, sign-in and business rules. OMB runs confined conversations, tracks approvals and records changes. Your backend owns access to customer records and executes approved actions.

## Try it locally

From a checkout with Node 24 and pnpm, run `pnpm install --frozen-lockfile` and `pnpm demo:platform`. The [example](../examples/embedded-platform.mjs) launches a disposable OMB server with a fake engine. It asks a question, waits for a ticket event, simulates approval, updates an in-memory ticket once and shuts down. No external account is needed.

## Connect a backend

1. Use a separate workspace per independent customer and a dedicated bot per installation. Bot instructions, memory and operator access are shared within that bot. Keep private customer data out of shared instructions and memory.
2. Enable [Bot API](bot-api.md#turning-it-on) on a confined engine. Leave **Acts as me** off. From the trusted app origin as an admin, send `POST /api/bots/<botId>/bot-api/platform` with JSON `{"action":"enable"}`. Save the returned `id`, `endpoint` and one-time `key` in your backend. The ordinary Bot API key cannot authenticate platform requests.
3. Route `/hooks/platform/v1/<botId>/*` to the webhook receiver over HTTPS. Keep the main management API private. For local development, the SDK accepts loopback HTTP.
4. Run `npm pack ./packages/mausbot-sdk` in the checkout, then `npm install /path/to/mausbot-sdk-0.1.0.tgz` in your service. The [SDK reference](../packages/mausbot-sdk/README.md) also covers plain HTTP.

```ts
import { createPlatformClient, createSessionClient } from "@mausbot/sdk"

const endpoint = process.env.OMB_ENDPOINT!
const backend = createPlatformClient({ endpoint, token: process.env.OMB_INSTALLATION_KEY! })

async function ask(subject: string, resource: string, requestId: string, message: string) {
  const grant = await backend.createSession({ subject, resource, permissions: ["read", "chat"] })
  const user = createSessionClient({ endpoint, token: grant.token })
  try {
    const run = await user.send({ message }, { idempotencyKey: requestId })
    return run.id
  } finally {
    await backend.revokeSession(grant.id)
  }
}
```

Derive both IDs from your authenticated user and an authorized record. Reuse a session for the same scope until logout or expiry. Proxy calls through your backend or a same-origin gateway that forwards only session requests. Never send the installation key to a browser. Use `get(id)` for a reply and `parentId` to continue the latest completed turn.

## Approve an action

1. Your backend calls `propose` with a specific action, record version and expiry. A proposal can wait for a named event delivered by `publish` or a timestamp. Checks run on access, including an open watch. There is no scheduled worker or model call for these waits.
2. Show the exact proposed values to the authorized reviewer. Grant `decide` only after checking their role. Submit their decision with the version they saw. Engine approvals stay inside OMB.
3. On approval, a worker rechecks authorization and the current record version, then calls `claim`. Only `acquired: true` permits execution. Validate the action name and arguments against your own allowlist. Apply a conditional write through your API or MCP server, using the run ID for downstream deduplication.
4. Persist the claim key and pass it to `finish` with a receipt. If the result is uncertain, reconcile with your system before finishing. A claim never expires or automatically repeats a write. OMB cannot guarantee exactly-once execution in another system.

## Operate and recover

- Use one OMB writer per workspace. The local SQLite journal in `platform-v1/runs.db` contains action inputs, IDs, receipts and change history. Ordinary OMB threads hold chat content. Use opaque IDs and exclude secrets. The journal is excluded from workspace exports. A missing journal blocks further use until an admin reconciles outstanding work and reinstalls.
- Send `{"action":"rotate"}` to the same admin endpoint to preserve history while replacing the key and revoking sessions. Restarting also expires sessions. Save the last processed event cursor and reconnect after refreshing credentials.
- **Disable deletes platform history.** The same applies to replacing or disabling the underlying Bot API key, turning on owner mode, deleting the bot or removing a key issuer. Reconcile outstanding actions first. Existing OMB conversations follow workspace retention.
