import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { browserAction, createAdminClient, createPlatformClient, createSessionClient, createWorkflowWorker } from "../packages/mausbot-sdk/dist/index.js";

async function completed(client, run) {
  for await (const change of client.watch(0, { signal: AbortSignal.timeout(35_000) })) {
    if (change.runId !== run.id || change.status === "starting" || change.status === "running") continue;
    assert.equal(change.status, "completed");
    return client.get(run.id);
  }
  throw new Error("No reply");
}

async function simulate(endpoint, browser) {
  const admin = createAdminClient({ endpoint, local: true });
  const tenant = "north";
  async function add(id, name, title, instructions) {
    const { bot, installation } = await admin.bots.provision({ id, name, title, tenant, instructions });
    const api = createPlatformClient({ endpoint: installation.endpoint, tenant, token: installation.key });
    return { bot, installation, api };
  }

  const sales = await add("north-sales", "Piper", "Sales assistant", "Summarize customer enquiries.");
  const stock = await add("north-stock", "Otto", "Inventory specialist", "Review stock requests.");
  await stock.api.setSenders([sales.installation.id]);
  console.log("Created", sales.bot.name, "and", stock.bot.name, "with one-way delegation");

  const scope = { subject: "rep-7", resource: "enquiry-41" };
  const grant = await sales.api.createSession({ ...scope, permissions: ["read", "chat", "decide"] });
  const chat = createSessionClient({ endpoint: sales.installation.endpoint, tenant, token: grant.token });
  const message = await completed(chat, await chat.send(
    { message: "Alex asked for a blue hatchback. Summarize the request." }, { idempotencyKey: "question-1" }));
  const review = await completed(chat, await sales.api.delegate({
    target: stock.installation.id, sourceRunId: message.id, instruction: "Review the request against the sample inventory.",
  }, { idempotencyKey: "review-1" }));
  assert.equal(review.reply, "hello from fake claude");
  console.log("Scoped handoff completed with a fake model");

  const action = { name: "inventory.check", version: "v1", input: { stockId: "ML-207" } };
  const plan = await sales.api.propose({ ...scope, action, expiresAt: Date.now() + 60_000 }, { idempotencyKey: "check-207" });
  const visible = await chat.get(plan.id);
  assert.deepEqual(visible.action, action);
  console.log("Simulated reviewer approves", visible.action);
  await chat.decide(plan.id, "approve", visible.action.version);

  const authorize = async ctx => ctx.tenant === tenant && ctx.subject === scope.subject &&
    ctx.resource === scope.resource && ctx.action.version === "v1" && ctx.action.input.stockId === "ML-207";
  const stockCheck = browser ? browserAction({
    browser, authorize,
    async perform(page) {
      await page.setContent('<button onclick="this.textContent=\'Available\'">Check ML-207</button>');
      const button = page.getByRole("button");
      await button.click();
      assert.equal(await button.textContent(), "Available");
      return { outcome: "completed", receipt: "browser-207" };
    },
  }) : {
    authorize,
    async execute() { return { outcome: "completed", receipt: "fixture-207" }; },
  };
  const { id: installation, workerKey } = sales.installation;
  const worker = createWorkflowWorker({
    installation, tenant, handlers: new Map([[action.name, stockCheck]]),
    client: createPlatformClient({ tenant, endpoint: sales.installation.endpoint, token: workerKey }),
  });
  assert.equal((await worker.tick()).results[0].state, "completed");
  assert.deepEqual((await worker.tick()).results, []);
  const final = await chat.get(plan.id);
  assert.deepEqual(final.receipts, [browser ? "browser-207" : "fixture-207"]);
  await sales.api.revokeSession(grant.id);
  console.log("Inventory checked once", final.receipts);
}

export async function runTeam(browser) {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_VERSION: "2.1.284" });
  try { await simulate(fixture.info.url, browser); }
  finally { await fixture.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runTeam();
