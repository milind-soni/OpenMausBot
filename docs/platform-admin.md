# Connect your admin panel

[Start with the dealership example](platform.md). A **tenant** is one customer account, such as a dealer. An **installation** connects that account to a dedicated OMB bot. Your customer signs into your app and never needs an OMB admin key.

For your own installation, see [self-hosted onboarding](platform-onboarding.md). For programmatic bot creation, workspace management and headless jobs, use the private [operator SDK](platform-operators.md).

## Which screen does what?

| Surface | Responsibility |
| --- | --- |
| OMB bot settings → Advanced → Access | Enable Bot API. A trusted administrator then binds the tenant using the admin [setup endpoint](platform.md#onboard-a-tenant). |
| Enterprise Settings → Installations | When fleet management is configured, view workspace state and monthly usage and suspend or resume whole workspaces. This affects every bot in the workspace. |
| Enterprise Usage → History | With billing enabled, see model costs and billable amounts and export CSV. Budgets apply to the workspace. |
| Your admin panel | Map customers to installations, check subscriptions and permissions, show health and link to your billing provider. Build this integration in your backend. |

The SDK has no hosted checkout, invoice service or prebuilt customer panel. Fleet management and model pricing alone do not enforce a dealer subscription.

## Onboard a paying customer

1. Create the account in your billing system. After verified payment or an approved pilot, provision a dedicated bot. Use a separate workspace if the customer needs independent operators, storage, recovery or spend limits.
2. Use `admin.bots.provision` to create and bind in one SDK call. For an existing eligible bot with Bot API enabled, from trusted admin infrastructure call `POST /api/bots/<botId>/bot-api/platform` with `{"action":"enable","tenant":"dealer_41"}`. It answers only on the server's own machine or on the admin origin named by `OMB_PLATFORM_ADMIN_ORIGIN` ([details](platform.md#onboard-a-tenant)). Keep the admin token on trusted infrastructure. The backend SDK token cannot administer installations.
3. Store the account ID, subscription status, workspace, bot ID, installation ID and endpoint in your private directory. Store backend, worker and monitor keys separately in a secret manager. Show only status and non-secret identifiers in the panel.
4. Resolve the signed-in user’s tenant on every request. Enforce the plan before issuing sessions or accepting work. Recheck permissions at execution. Monitor queue age, failures and backup freshness with the [read-only health client](platform-operations.md).
5. On suspension, block submissions and verified event delivery for that tenant, revoke outstanding sessions and pause new worker claims. Reconcile in-flight writes. Review outstanding approvals before resuming. From the next release, `pause` on the installation route does this on the server ([details](platform-operations.md#pause-a-tenant)). **Never use `disable` to pause billing.** It deletes platform history.

The [CRM example](../examples/dealership.mjs) simulates the plan check in the router and worker. A real integration needs persistent subscription state, verified billing events and a record of issued session IDs for revocation. A cached client can outlive a change to your directory.

## What to charge for

One option is a monthly fee for a managed workspace, support and an agreed usage allowance. Price onboarding and custom connectors separately. Define how to measure any overage before enabling it.

If you charge per completed workflow, write a billing record once per `(installation ID, run ID)` after verifying a completed action and its receipts. Keep that record in your billing system, outside OMB’s run retention window. Reconcile it against the destination. Exclude duplicate events, retries, waiting time and rejected proposals. A two-step workflow still counts once.

The SDK is Apache-2.0. Review the [project licensing terms](../LICENSING.md) and [enterprise features](../enterprise/FEATURES) when planning hosted or white-label deployments. A server runs one tenant without a licence; more need a licence key ([details](platform-operations.md#tenants-and-the-licence)).
