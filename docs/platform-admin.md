# Connect your admin panel

[Start with the dealership example](platform.md). A **tenant** is one customer account, such as a dealer. An **installation** connects that account to a dedicated OMB bot. Your customer signs into your app and never needs an OMB admin key. The Customers page, `pause` and the costs of each customer need server version 0.1.218 or newer.

For your own installation, see [self-hosted onboarding](platform-onboarding.md). For programmatic bot creation, workspace management and headless jobs, use the private [operator SDK](platform-operators.md).

## Which screen does what?

| Surface | Responsibility |
| --- | --- |
| OMB bot settings → Advanced → Access | Enable Bot API. A trusted administrator then binds the tenant using the admin [setup endpoint](platform.md#onboard-a-tenant). |
| Enterprise Settings → Installations | When fleet management is configured, view workspace state and monthly usage and suspend or resume whole workspaces. This affects every bot in the workspace. |
| Enterprise Usage → History | With billing enabled, see model costs and billable amounts and export CSV. Budgets apply to the workspace. |
| Settings → Customers | For your own admins: add a customer and download its keys, test its bot, replace its keys, stop it and turn it on again, or remove it ([details](platform-operators.md#from-the-app)). |
| Settings → Spending | See [what each customer costs you](#what-each-customer-costs-you). |
| Your admin panel | Map customers to installations, check subscriptions and permissions, show health and link to your billing provider. Build this integration in your backend. |

The SDK has no hosted checkout or invoice service. Fleet management and model pricing alone do not enforce a dealer subscription.

## Onboard a paying customer

1. Create the account in your billing system. After verified payment or an approved pilot, provision a dedicated bot. Use a separate workspace if the customer needs independent operators, storage or recovery.
2. Use `admin.bots.provision` to create and bind in one SDK call. For an existing eligible bot with Bot API enabled, from trusted admin infrastructure call `POST /api/bots/<botId>/bot-api/platform` with `{"action":"enable","tenant":"dealer_41"}`. It answers only on the server's own machine or on the admin origin named by `OMB_PLATFORM_ADMIN_ORIGIN` ([details](platform.md#onboard-a-tenant)). Keep the admin token on trusted infrastructure. The backend SDK token cannot administer installations.
3. Store the account ID, subscription status, workspace, bot ID, installation ID and endpoint in your private directory. Store backend, worker and monitor keys separately in a secret manager. Show only status and non-secret identifiers in the panel.
4. Resolve the signed-in user’s tenant on every request. Enforce the plan before issuing sessions or accepting work. Recheck permissions at execution. Monitor queue age, failures and backup freshness with the [read-only health client](platform-operations.md).
5. On suspension, block submissions and verified event delivery for that tenant, revoke outstanding sessions and pause new worker claims. Reconcile in-flight writes. Review outstanding approvals before resuming. **Stop access** on the Customers page, or `pause` on the installation route, does this on the server ([details](platform-operations.md#pause-a-tenant)). **Never use `disable` to pause billing.** It deletes platform history.

The [CRM example](../examples/dealership.mjs) simulates the plan check in the router and worker. A real integration needs persistent subscription state, verified billing events and a record of issued session IDs for revocation. A cached client can outlive a change to your directory.

## What each customer costs you

The server keeps the tenant with every turn of its bots. An admin can read it back in three places:

- **Settings → Spending.** On a server with tenants, **Breakdown** opens on **Customer** and lists every customer with its turns and what the AI cost you. With billing enabled and **Sell prices** set, it also shows the same work at those prices.
- **Export CSV** on the same page. Its `customer` column names the tenant of each turn.
- **The operator SDK.** `admin.usage.tenants({ from, to })` returns the figures to your billing job ([example](platform-operators.md#read-what-each-customer-used)).

Before you invoice from these figures:

- **Included** is every turn of a customer's bots, also when you or your team message them in the app, and the work those bots hand to other bots, also when it goes on after waiting for something. A turn counts for the customer the bot belonged to when it started. A customer you removed stays listed for the days it was used. To remove one, call `disable`, let its running turns finish, then delete the bot. Deleting it earlier stops those turns; each still counts, with what its AI says it used, unless the AI takes more than five seconds to answer.
- **Not included** are images and videos a bot makes, voice (reading aloud, and turning speech into text), live calls, and costs outside the AI, such as your server. A customer's own messages can't start images, videos, voice or calls: only you or your team can, by asking a bot for them in the app. The summary written when a conversation gets very long isn't always recorded either.
- **Not linked to a customer** (`null` in the SDK, empty in the CSV) are your own bots, other people's private bots on a Team Cloud, and all work from before 0.1.218. So are short background jobs in another bot's chat, such as writing its title or shortening a long conversation, also when that chat is work for a customer. So is work a customer's bot had handed to another bot when your server restarted, that other bot's automatic retry after a failure, and a saved automation that starts when a wait ends. In a room, a bot that a customer's bot mentions counts for that customer. Invoice only for days after you updated.
- **Estimates are marked.** When an AI reports tokens but no price, as OpenAI does on your own key, the server [estimates the cost](self-hosting.md#spend-limits-and-sell-prices-enterprise) from the vendor's list price. Your sell prices count there only in US dollars, and only in two cases. A price that isn't above the list price counts as your cost, because nobody charges less than they pay. And a model without a list price costs what you set for it, or your `default` price: the cost shown is then what you charge, not what you pay. Before 0.1.219, a price you set for a model in US dollars always took the list price's place.
- **What an amount leaves out is counted beside it.** Turns with no known cost may have cost you more than the amount says. Your sell prices leave out a turn when none of them fits its model, or when the AI didn't say how much the turn used, for example because it was stopped.
- **Work on a subscription or a local model** is shown apart, because nobody bills you for it per message.
- **Days** are UTC in the CSV and the SDK. The app uses the viewer's time zone, so the two can differ at the ends of a period.

To limit what a customer uses, and not only see it, read on.

## Limit what a customer uses

On servers after 0.1.219, the operator SDK after 0.2.0-rc.4 gives a customer a limit for all its bots together: for a day, a month or both, in dollars, tokens or both.

```ts
await admin.usage.setLimits("north", { monthlyUsd: 50, monthlyTokens: 20_000_000 })
```

[The operator guide](platform-operators.md#limit-what-a-tenant-uses) has the details. The app has no field for it. On an older server, set a [usage cap](usage-caps.md) for each of the customer's bots.

What counts towards the limit:

- **Included** is every turn that the figures above include. So your own messages to the customer's bots in the app count, and so does the work its bots hand to other bots. What the customer used that day or month before you set the limit counts too.
- **Not included** is everything the figures above leave out or don't link to a customer, such as images, videos, voice and your server.
- **Dollars** are what the AI costs you, not your sell prices. A turn with no known cost adds nothing to them, so with such a model set a limit in tokens as well.
- **Tokens** are new input plus output. A turn whose AI didn't say how much it used, for example because it was stopped, adds nothing to tokens or dollars.
- **Days and months** are UTC.

When the limit is reached:

- **The customer's chats stop with a clear answer.** A message to any of its bots ends at once as `failed` with `usage_limit`. So do messages that were waiting for a free place. Your page can read that and [tell the user](../examples/embedded-chat/README.md).
- **Its other work stops too:** its bots' automations and webhooks, and new work they hand to your other bots.
- **What has begun is finished.** That goes for answers being written and work already handed on, so a customer can end up above its limit. How far depends on how many answers [its bots write at once](platform-operations.md#when-a-bot-is-busy), 3 to 16 for each bot unless you set another number, and on how long those answers are.
- **Everyone else goes on:** other customers, your own bots, and you and your team when you message the customer's bots in the app. Approved actions are carried out too, because your worker does them without the AI.
- **You are told once,** in the app's notifications, with the customer's tenant ID and the amount. In a [team's plain layout](team-cloud.md#the-team-layout), MausBot tells each Owner and Admin in their chat with it instead, without the amount.

The customer's bots answer again when the day or month is over, or as soon as you raise or remove the limit. Deleting its bots doesn't remove it: under the same tenant ID, the customer still has it.

## What to charge for

One option is a monthly fee for a managed workspace, support and an agreed usage allowance. Price onboarding and custom connectors separately. Define how to measure any overage before enabling it.

If you charge per completed workflow, write a billing record once per `(installation ID, run ID)` after verifying a completed action and its receipts. Keep that record in your billing system, outside OMB’s run retention window. Reconcile it against the destination. Exclude duplicate events, retries, waiting time and rejected proposals. A two-step workflow still counts once.

The SDK is Apache-2.0. Review the [project licensing terms](../LICENSING.md) and [enterprise features](../enterprise/FEATURES) when planning hosted or white-label deployments. A server runs one tenant without a licence; more need a licence key ([details](platform-operations.md#tenants-and-the-licence)).
