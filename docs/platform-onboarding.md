# From evaluation to a self-hosted deployment

A software company can run the SDK, OMB and its workflow workers in its own environment. Its customers stay inside its product. The company controls authentication, the interface, customer records, billing and which actions the bots may take. OMB handles runs, waits, approvals and receipts. Model providers, connected apps and remote computers may still receive data. Review those destinations before using customer records.

## What you can do today

1. **Try it locally.** Follow the [quickstart](platform.md#run-the-dealership-example) and run `pnpm demo:team`. No sales call, OMB account, real provider key or payment is needed for the simulated examples. See two bots share a single answer and a reviewer approve one inventory check.
2. **Pick a deployment.** For the open-source core, start with a private [headless server](headless-cli.md). It runs one tenant; more tenants need a licence. MausBot SDK Starter includes 5 and MausBot SDK includes 75. For production enterprise features, request a licence for your organisation. To embed MausBot under your own brand in your product, buy one of the two SDK plans: you accept the partner agreement when you buy, and the [setup guide](../apps/docs/content/docs/self-hosting/sdk-setup.mdx) covers the rest. For other white-labelling or hosting for third parties, arrange a partner agreement. See [licensing](../LICENSING.md) and [contact the team](https://mausbot.com/enterprise).
3. **Connect staging.** The operator sets up persistent storage, a model, an admin origin for installation calls (`OMB_PLATFORM_ADMIN_ORIGIN`, or the server's own machine) and a TLS route for platform requests. Install the matching SDK in your backend. For enterprise, inject `OMB_LICENSE_KEY` at startup and check [licence status](../enterprise/README.md). Keep the licence, workspace admin token and per-bot credentials separate.
4. **Build the first bot.** In your product, let an authorised admin choose a name, instructions and approved capabilities. Your server maps the signed-in account to a workspace and provisions a bot. Start with a single read-only connection. Test it against a sample record. See the [operator guide](platform-operators.md).
5. **Activate.** Invite one reviewer. Run a scoped request, reject one proposed change, approve another and check the destination receipt. Retry the same delivery and check the effect appears once. Test a second tenant's denial, revoke access and rehearse [restore](platform-operations.md) before enabling customer data.
6. **Expand.** Roll out to another team or customer using the same template and new credentials. Track time to first verified receipt, blocked setups by step, failed actions and restore age. Keep prompts, secrets and customer records out of onboarding analytics.

## Recommended buying journey

The two SDK plans, MausBot SDK Starter and MausBot SDK, are bought online: you accept the [partner agreement](https://mausbot.com/enterprise/self-hosted/terms/v2), pay and download the licence from your MausBot account. Other partner terms are agreed with the team. The SDK itself does not bill your customers and has no customer portal.

| Visitor | Next step | What they receive |
| --- | --- | --- |
| Evaluating or using the open-source core | Try locally | Versioned server and SDK, example and deployment guide |
| Running standard enterprise features internally | Buy the [Server plan](../apps/docs/content/docs/self-hosting/server-plan.mdx) online | Organisation licence, install instructions, renewal date and support contact |
| Embedding under your own brand in your product | Buy MausBot SDK Starter or MausBot SDK | Licence for 5 tenants (Starter) or 75, partner agreement accepted when buying, setup guide |
| Needing custom terms or managed infrastructure | Talk to the team | Agreed rights, hosting responsibilities, limits and pilot acceptance criteria |

### Build the self-service path

This list is the original plan for the checkout and the portal, not a description of them.

- Let an operator select the self-hosted plan, verify a company email, enter the legal organisation and billing details, and review feature limits, support and renewal terms before checkout.
- On return show **Confirming payment**. Issue the entitlement only after verifying the payment provider's signed event and current subscription. Deduplicate events and enforce one active entitlement per organisation and subscription. Replay failed fulfilment independently of payment.
- Show **Ready to install** in an authenticated portal. Offer the pinned server and SDK, a checksum, a secure licence download, renewal date and a link to resume setup. Email a sign-in link. Keep keys out of emails, analytics and URLs.
- Let the operator verify the licence locally and confirm the first successful receipt. Make diagnostic uploads opt-in. Keep private deployments usable without a callback to the portal.
- Renew or replace the licence through the portal. Display expiry and grace dates and allow operators to retrieve existing purchases after cancellation. Follow the server's [expiry behaviour](../enterprise/README.md). Preserve deployment data and provide export and support instructions.

The platform company's purchase and its end users' subscriptions are separate. A dealer can buy automation inside its CRM and never encounter OMB checkout. See [billing and suspension](platform-admin.md).
