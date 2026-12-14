import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";

it("pins a real request, delivers its completion to code, and deduplicates later API events without AI", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-deterministic-")), gate = join(folder, "finish");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate });
  const evidence: unknown[] = [];
  const api = async (method: string, path: string, body?: unknown, expected = 200, token?: string) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", origin: fixture.info.url, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    evidence.push({ method, path, body, status: response.status, result: result.credential ? { webhook: result.webhook } : result });
    expect(response.status, JSON.stringify(result)).toBe(expected); return result;
  };
  const messages = async (thread: string) => (await api("GET", `/api/threads/${thread}/messages?limit=100`)).messages as any[];
  try {
    const owner = (await api("POST", "/api/bots", { name: "Wait owner" }, 201)).bot;
    const worker = (await api("POST", "/api/bots", { name: "Build worker" }, 201)).bot;
    const routine = (await api("POST", "/api/routines", { name: "Build completion handler", prompt: "Only report if the code asks.", botId: owner.id, schedule: { type: "event" }, script: { code: "return { state: { count: (state?.count ?? 0) + 1, event: input.event } };" } }, 201)).routine;
    expect(routine.nextRunAt).toBeNull();
    const send = (bot: any, text: string) => runControlOmb(["send", "--bot", bot.id, "--task", bot.threadId, "--text", text, "--url", fixture.info.url]);
    const sent = await send(worker, "Build the fixture target"); evidence.push({ targetSend: sent });
    await expect.poll(async () => (await messages(worker.threadId)).some(message => message.role === "user" && message.requestPending)).toBe(true);
    const request = (await messages(worker.threadId)).findLast(message => message.role === "user");
    await send(owner, "Set up deterministic fixture automation");
    let token = "";
    await expect.poll(() => {
      try {
        const dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
        if (!JSON.stringify(dump.prompt).includes("Set up deterministic fixture automation")) return false;
        token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
        return Boolean(token);
      } catch { return false; }
    }, { timeout: 15_000 }).toBe(true);
    await api("POST", "/api/internal/waits", { label: "the fixture build", kind: "thread_settled", thread: worker.threadId, request: request.id, outcome: "succeeded", automation_id: routine.id }, 201, token);
    await api("POST", "/api/internal/waits", { label: "self", kind: "thread_settled", thread: owner.threadId }, 400, token);
    await api("POST", "/api/internal/waits", { label: "unknown", kind: "thread_settled", thread: "missing-thread" }, 403, token);
    writeFileSync(gate, "finish");
    const current = async () => (await api("GET", "/api/routines")).routines.find((item: any) => item.id === routine.id);
    await expect.poll(async () => (await current()).scriptRun?.state?.count, { timeout: 30_000 }).toBe(1);
    const state = (await current()).scriptRun.state;
    expect(state.event).toMatchObject({ type: "wait.fired", data: { condition: { threadId: worker.threadId, messageId: request.id }, result: expect.stringContaining("succeeded") } });
    expect((await messages(owner.threadId)).filter(message => message.wait?.status === "fired")).toHaveLength(1);
    const event = { id: "delivery-42", type: "invoice.paid", data: { invoice: 42 } };
    const preview = await api("POST", "/api/routines/" + routine.id + "/simulate", event);
    expect(preview).toMatchObject({ action: "quiet", result: { state: { count: 2 } } });
    expect((await current()).scriptRun.state.count).toBe(1);
    const accepted = await api("POST", `/api/routines/${routine.id}/events`, event, 202);
    expect(await api("POST", `/api/routines/${routine.id}/events`, event, 202)).toEqual(accepted);
    await expect.poll(async () => (await current()).scriptRun?.state?.count, { timeout: 15_000 }).toBe(2);
    const runs = (await api("GET", "/api/routines")).runs.filter((run: any) => run.routineId === routine.id);
    expect(runs).toHaveLength(2);
    expect(runs.every((run: any) => run.status === "completed" && !run.threadId && run.report?.state === "quiet")).toBe(true);
    await api("POST", `/api/routines/${routine.id}/events`, { ...event, id: "oversized", data: "x".repeat(40_000) }, 400);
    const route = { name: "Builds", botId: owner.id, prompt: "", automationId: routine.id, payloadFilter: { branch: "main" } };
    await api("POST", "/api/webhooks", { ...route, botId: worker.id }, 409);
    const hook = await api("POST", "/api/webhooks", route, 201);
    const deliver = async (id: string, branch: string, expected = 202) => {
      const response = await fetch(hook.credential.url, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": id },
        body: JSON.stringify({ branch }), signal: AbortSignal.timeout(5000) });
      expect(response.status).toBe(expected);
      return response.json() as Promise<{ runId: string; ignored?: boolean; duplicate?: boolean }>;
    };
    expect((await deliver("filtered", "dev")).ignored).toBe(true);
    const pushed = await deliver("push-1", "main");
    expect(await deliver("push-1", "main")).toMatchObject({ duplicate: true, runId: pushed.runId });
    await expect.poll(async () => (await current()).scriptRun?.state?.count, { timeout: 15_000 }).toBe(3);
    expect((await current()).scriptRun.state.event).toMatchObject({ type: "webhook.received", data: { triggerId: hook.webhook.id, payload: { branch: "main" } } });
    expect((await api("GET", "/api/routines")).runs.find((run: any) => run.id === pushed.runId)).toMatchObject({ status: "completed", triggerSource: "webhook", report: { state: "quiet" } });
    await api("PATCH", `/api/routines/${routine.id}`, { enabled: false });
    await deliver("paused", "main", 409);
    await api("POST", `/api/routines/${routine.id}/events`, { ...event, id: "paused" }, 409);
  } finally {
    writeFileSync(`${fixture.info.logPath}.deterministic-automations.json`, JSON.stringify({ fixture: fixture.info, evidence }, null, 2));
    await fixture.close(); await removeTempDir(folder);
  }
}, 120_000);
