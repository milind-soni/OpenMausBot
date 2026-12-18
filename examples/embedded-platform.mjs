import assert from "node:assert/strict";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createPlatformClient, createSessionClient } from "../packages/mausbot-sdk/dist/index.js";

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
  return post(path + "/platform", { action: "enable" });
}

async function simulate(url) {
  const { endpoint, key } = await install(url);
  const backend = createPlatformClient({ endpoint, token: key });
  const scope = { subject: "reviewer-1", resource: "ticket-41" };
  const grant = await backend.createSession({ ...scope, permissions: ["read", "chat", "decide"] });
  const reviewer = createSessionClient({ endpoint, token: grant.token });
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
    wait: { event: "checks.passed" }, expiresAt: Date.now() + 60_000,
  }, { idempotencyKey: "resolve-41-v4" });
  assert.equal(job.status, "waiting");
  await backend.publish({ runId: job.id, event: "checks.passed" }, { idempotencyKey: "delivery-1" });
  const review = await reviewer.get(job.id);
  assert.equal(review.status, "review");
  console.log("Simulated human approval", review.action);
  await reviewer.decide(job.id, "approve", review.action.version);

  const attempt = { idempotencyKey: "worker-1" };
  const { acquired, run } = await backend.claim(job.id, ticket.version, attempt);
  assert.equal(acquired, true);
  assert.equal(run.resource, scope.resource);
  assert.equal(run.action.name, "ticket.resolve");
  assert.equal(run.action.version, ticket.version);
  assert.equal(run.action.input.status, "resolved");
  ticket.status = run.action.input.status;
  await backend.finish(job.id, "completed", "receipt-41", attempt);
  assert.equal((await backend.claim(job.id, ticket.version, attempt)).acquired, false);
  console.log("Ticket", ticket.status, (await reviewer.events()).events
    .filter(change => change.runId === job.id).map(change => change.status).join(" → "));
  await backend.revokeSession(grant.id);
}

const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_VERSION: "2.1.284" });
try { await simulate(fixture.info.url); }
finally { await fixture.close(); }
