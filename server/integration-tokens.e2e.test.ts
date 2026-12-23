import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fixture: VerificationServer | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

it("serves scoped integration tokens on /v1 through the real server routing", async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284" });
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const bot = (await runControlOmb(["new-bot", "--name", "Scout", "--url", url]) as { bot: { id: string } }).bot;

  expect(await api("GET", "/api/integration-tokens")).toMatchObject({ status: 200, body: { enabled: false, tokens: [] } });
  expect(await api("POST", "/api/integration-tokens/settings", { enabled: true })).toMatchObject({ status: 200, body: { enabled: true } });
  const created = await api("POST", "/api/integration-tokens", { name: "E2E", botIds: [bot.id], actions: ["send", "read", "routines"], expiresInDays: 1 });
  expect(created.status).toBe(201);
  const secret = created.body.secret as string;
  expect(secret).toMatch(/^omb_int_/);
  expect(readFileSync(join(dataDir, "integration-tokens.json"), "utf8")).not.toContain(secret);

  const asToken = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, {
      method,
      headers: {
        authorization: `Bearer ${secret}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> };
  };

  const me = await fetch(`${url}/v1/me`, {
    headers: { authorization: `Bearer ${secret}`, cookie: "omb_session=not-a-session", "x-forwarded-for": "203.0.113.5" },
  });
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({ token: { id: created.body.token.id, botIds: [bot.id], actions: ["send", "read", "routines"] } });
  expect((await fetch(`${url}/v1/me`, { headers: { cookie: "omb_session=not-a-session" } })).status).toBe(401);

  const sent = await asToken("POST", `/v1/bots/${bot.id}/messages`, { message: "Hello integration", waitSeconds: 30 }, { "idempotency-key": "e2e-send-1" });
  expect(sent.status).toBe(200);
  expect(sent.body).toMatchObject({ status: "completed", reply: "hello from fake claude", threadId: expect.any(String) });
  const threadId = sent.body.threadId as string;
  expect(await asToken("POST", `/v1/bots/${bot.id}/messages`, { message: "Hello integration", waitSeconds: 30 }, { "idempotency-key": "e2e-send-1" }))
    .toMatchObject({ status: 200, body: { status: "completed", reply: "hello from fake claude", threadId } });
  expect(await asToken("GET", `/v1/bots/${bot.id}/threads/${threadId}`))
    .toMatchObject({ status: 200, body: { threadId, status: "completed", reply: "hello from fake claude" } });
  const transcript = await asToken("GET", `/v1/bots/${bot.id}/threads/${threadId}/messages?limit=50`);
  expect(transcript.status).toBe(200);
  expect(transcript.body.messages.filter((line: { role: string; text?: string }) => line.role === "user" && line.text === "Hello integration")).toHaveLength(1);
  expect(transcript.body).toMatchObject({ threadId, hasMore: false, nextBefore: null, activeLeafId: expect.any(String) });

  const routineCreated = await api("POST", "/api/routines", {
    name: "Integration event", prompt: "Record the event.",
    botId: bot.id, schedule: { type: "event" }, script: { code: "return { state: { event: input.event } };" },
  });
  expect(routineCreated.status).toBe(201);
  const routine = routineCreated.body.routine as { id: string };
  expect((await asToken("GET", `/v1/bots/${bot.id}/routines`)).body.routines.map((entry: { id: string }) => entry.id)).toContain(routine.id);
  const triggered = await asToken("POST", `/v1/bots/${bot.id}/routines/${routine.id}/run`, { payload: { type: "order.created", data: { id: 7 } } }, { "idempotency-key": "e2e-event-1" });
  expect(triggered).toMatchObject({ status: 202, body: { run: { routineId: routine.id, status: "queued" } } });
  const runId = triggered.body.run.id as string;
  await expect.poll(async () => (await asToken("GET", `/v1/bots/${bot.id}/routine-runs/${runId}`)).body.run?.status, { timeout: 30_000 }).toBe("completed");

  expect((await api("DELETE", `/api/integration-tokens/${created.body.token.id}`)).status).toBe(200);
  expect((await fetch(`${url}/v1/me`, { headers: { authorization: `Bearer ${secret}` } })).status).toBe(401);
  expect((await asToken("POST", `/v1/bots/${bot.id}/messages`, { message: "After revoke" })).status).toBe(401);
}, hostTimeout(180_000));
