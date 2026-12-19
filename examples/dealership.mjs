import assert from "node:assert/strict";
import { createPlatformClient, createSessionClient, createTenantRouter, createWorkflowWorker } from "../packages/mausbot-sdk/dist/index.js";

export async function simulateDealership(tenant, { endpoint, id: installation, key, workerKey }) {
  const dealer = { tenant, active: true };
  const salesperson = { id: "rep-7", tenant, canAssign: true };
  const enquiry = { id: "enquiry-41", tenant, owner: salesperson.id, version: "v4" };
  const canAssign = () => dealer.active && salesperson.canAssign && salesperson.tenant === dealer.tenant &&
    enquiry.tenant === dealer.tenant && enquiry.owner === salesperson.id;
  const route = createTenantRouter(async id => id === dealer.tenant && dealer.active
    ? { endpoint, installation, token: key } : undefined);
  assert.ok(canAssign());
  const backend = await route(salesperson.tenant);
  const scope = { subject: salesperson.id, resource: enquiry.id };
  const proposal = {
    ...scope, action: { name: "crm.createTask", version: enquiry.version, input: { title: "Call about a test drive" } },
    wait: { event: "vehicle.available" }, expiresAt: Date.now() + 300_000,
  };
  const job = await backend.propose(proposal, { idempotencyKey: "callback-41-v4" });
  assert.equal(job.status, "waiting");
  console.log("Enquiry 41 • Waiting for stock confirmation");

  const delivery = { runId: job.id, event: "vehicle.available" };
  await backend.publish(delivery, { idempotencyKey: "stock-event-9" });
  await backend.publish(delivery, { idempotencyKey: "stock-event-9" });
  assert.ok(canAssign());
  const grant = await backend.createSession({ ...scope, permissions: ["read", "decide"] });
  const reviewer = createSessionClient({ endpoint, tenant, token: grant.token });
  const review = await reviewer.get(job.id);
  assert.equal(review.status, "review");
  assert.deepEqual(review.action, proposal.action);
  console.log("Simulated approval •", review.action.input.title, "for", enquiry.owner);
  await reviewer.decide(job.id, "approve", review.action.version);
  await backend.revokeSession(grant.id);

  const tasks = new Map();
  const authorize = async ctx => canAssign() && ctx.tenant === enquiry.tenant && ctx.resource === enquiry.id &&
    ctx.subject === enquiry.owner && ctx.action.version === enquiry.version && ctx.action.input.title === proposal.action.input.title;
  const worker = createWorkflowWorker({
    tenant, installation, client: createPlatformClient({ endpoint, tenant, token: workerKey }),
    handlers: new Map([["crm.createTask", {
      authorize,
      async execute(ctx) {
        assert.ok(await authorize(ctx));
        if (!tasks.has(ctx.idempotencyKey)) {
          tasks.set(ctx.idempotencyKey, { id: "task-1", enquiry: ctx.resource, owner: ctx.subject, title: ctx.action.input.title });
        }
        return { outcome: "completed", receipt: tasks.get(ctx.idempotencyKey).id };
      },
      async lookup(ctx) {
        const task = tasks.get(ctx.idempotencyKey);
        if (task) return { outcome: "completed", receipt: task.id };
      },
    }]]),
  });

  dealer.active = false;
  await assert.rejects(route(dealer.tenant), /Unknown tenant/);
  assert.equal((await worker.tick()).results[0].state, "blocked");
  assert.equal(tasks.size, 0);
  console.log("Dealer paused • No new sessions through the router and no task created");

  dealer.active = true;
  assert.equal((await worker.tick()).results[0].state, "completed");
  assert.deepEqual((await worker.tick()).results, []);
  assert.equal(tasks.size, 1);
  const completed = await backend.get(job.id);
  assert.deepEqual(completed.receipts, ["task-1"]);
  console.log("Dealer resumed • One CRM task after two deliveries • Receipt", completed.receipts[0]);
}
