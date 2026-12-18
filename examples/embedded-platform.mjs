import assert from "node:assert/strict";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createMonitorClient, createTenantRouter, createPlatformClient, createSessionClient, createWorkflowWorker, mcpAction } from "../packages/mausbot-sdk/dist/index.js";

const tenant = "example";

async function install(url) {
  async function post(path, body) {
    const response = await fetch(url + path, {
      method: "POST", headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Setup failed " + response.status);
    return response.json();
  }
  const { bot } = await post("/api/bots", { name: "Support" });
  const path = "/api/bots/" + bot.id + "/bot-api";
  await post(path, { enabled: true });
  return post(path + "/platform", { action: "enable", tenant });
}

async function simulate({ url, dataDir }) {
  const { endpoint, key, id: installation, workerKey, monitorKey } = await install(url);
  const monitor = createMonitorClient({ endpoint, tenant, token: monitorKey });
  const directory = new Map([[tenant, { installation, endpoint, token: key }]]);
  const forTenant = createTenantRouter(async id => directory.get(id));
  const backend = await forTenant(tenant);
  const scope = { subject: "reviewer-1", resource: "ticket-41" };
  const grant = await backend.createSession({ ...scope, permissions: ["read", "chat", "decide"] });
  const reviewer = createSessionClient({ endpoint, tenant, token: grant.token });
  const message = await reviewer.send({ message: "Summarise the open ticket" }, { idempotencyKey: "question-1" });
  for await (const change of reviewer.watch(0, { signal: AbortSignal.timeout(30_000) })) {
    if (change.runId !== message.id || ["starting", "running"].includes(change.status)) continue;
    assert.equal(change.status, "completed");
    console.log("Assistant reply", (await reviewer.get(message.id)).reply);
    break;
  }

  const ticket = { version: "v4", status: "open" };
  const job = await backend.propose({
    ...scope, action: { name: "ticket.resolve", version: ticket.version, input: { status: "resolved" } },
    nextSteps: [{ name: "ticket.archive", version: "v5", input: {} }],
    wait: { event: "checks.passed" }, expiresAt: Date.now() + 60_000,
  }, { idempotencyKey: "resolve-41-v4" });
  assert.equal(job.status, "waiting");
  await backend.publish({ runId: job.id, event: "checks.passed" }, { idempotencyKey: "delivery-1" });
  const review = await reviewer.get(job.id);
  assert.equal(review.status, "review");
  console.log("Simulated human approval", [review.action, ...review.nextSteps]);
  await reviewer.decide(job.id, "approve", review.action.version);

  const receipts = new Map();
  const mcp = new McpServer({ name: "ticket-service", version: "1" });
  const client = new Client({ name: "ticket-worker", version: "1" });
  mcp.registerTool("resolve_ticket", { inputSchema: {
    customer: z.literal(tenant), user: z.literal(scope.subject), ticketId: z.literal(scope.resource),
    expected: z.string(), requestId: z.string(),
  } }, async ({ expected, requestId }) => {
    if (!receipts.has(requestId)) {
      assert.equal(ticket.version, expected);
      ticket.status = "resolved";
      ticket.version = "v5";
      receipts.set(requestId, "resolution-41");
    }
    return { content: [{ type: "text", text: "resolved" }], structuredContent: { receipt: receipts.get(requestId) } };
  });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await mcp.connect(right);
  await client.connect(left);
  try {
    const authorize = async ctx => ctx.tenant === tenant && ctx.subject === scope.subject &&
      ctx.resource === scope.resource && ctx.action.version === ticket.version;
    const resolve = mcpAction({
      client, tool: "resolve_ticket",
      authorize: async ctx => await authorize(ctx) && ctx.action.input.status === "resolved",
      arguments: ctx => ({ customer: ctx.tenant, user: ctx.subject, ticketId: ctx.resource,
        expected: ctx.action.version, requestId: ctx.idempotencyKey }),
      receipt: result => z.object({ receipt: z.string() }).parse(result.structuredContent).receipt,
      lookup: async ctx => receipts.has(ctx.idempotencyKey)
        ? { outcome: "completed", receipt: receipts.get(ctx.idempotencyKey) } : undefined,
    });
    const archive = { authorize, async execute(ctx) {
      assert.equal(ticket.version, ctx.action.version);
      assert.equal(ticket.status, "resolved");
      ticket.status = "archived";
      ticket.version = "v6";
      return { outcome: "completed", receipt: "archive-41" };
    } };
    const worker = () => createWorkflowWorker({
      tenant, installation, client: createPlatformClient({ endpoint, tenant, token: workerKey }),
      handlers: new Map([["ticket.resolve", resolve], ["ticket.archive", archive]]),
    });
    assert.equal((await worker().tick()).results[0].state, "completed");
    assert.equal((await worker().tick()).results[0].state, "completed");
    assert.deepEqual((await worker().tick()).results, []);
    assert.equal(receipts.size, 1);
    assert.deepEqual((await backend.get(job.id)).receipts, ["resolution-41", "archive-41"]);
  } finally {
    await client.close();
    await mcp.close();
  }
  console.log("Ticket", ticket.status, (await reviewer.events()).events
    .filter(change => change.runId === job.id).map(change => change.status).join(" → "));
  await backend.revokeSession(grant.id);
  assert.deepEqual((await monitor.health()).alerts, ["backup_due"]);
  if (process.argv.includes("--recovery")) {
    const { drill } = await import("./platform-recovery.mjs");
    await drill(dataDir);
    assert.equal((await monitor.health()).status, "ok");
  }
}

const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_VERSION: "2.1.284" });
try {
  if (process.argv.includes("--crm")) {
    const { simulateDealership } = await import("./dealership.mjs");
    await simulateDealership(tenant, await install(fixture.info.url));
  } else {
    await simulate(fixture.info);
  }
}
finally { await fixture.close(); }
