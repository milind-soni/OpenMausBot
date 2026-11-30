import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { draftWorkflow } from "../../shared/skill-burger/draft.ts";
import { workflowSchema } from "../../shared/skill-burger/format.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { BrowserRecorder, RECORDER_BINDING, type RecorderSession } from "../browser/cdp/record.ts";
import { listRecordings, readRecording, recordingPath, saveRecording } from "./record.ts";
import { createSkillBurgerRoutes, SKILL_BURGER_RECORD_PATH, type SkillBurgerRouteDeps } from "./routes.ts";
import { traceToRunMessages } from "../../shared/skill-burger/record.ts";

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeSession() {
  const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  const session: RecorderSession = {
    send: async () => ({} as never),
    on: (method, listener) => {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      set.add(listener);
      return () => set.delete(listener);
    },
  };
  const emit = (method: string, params: Record<string, unknown>) => {
    for (const listener of listeners.get(method) ?? []) listener(params);
  };
  return { session, emit };
}

const bound = (payload: unknown) => ({ name: RECORDER_BINDING, payload: JSON.stringify(payload) });

async function recordedTrace() {
  const { session, emit } = fakeSession();
  const recorder = new BrowserRecorder({ session, now: () => 1_000 });
  await recorder.start();
  emit("Page.frameNavigated", { frame: { id: "F1", url: "https://mail.example.com/compose" } });
  emit("Runtime.bindingCalled", bound({ kind: "click", selector: "#new", role: "button", name: "New message", url: "https://mail.example.com/compose" }));
  emit("Runtime.bindingCalled", bound({ kind: "fill", selector: "input[name=to]", field: "email to", value: "priya@example.com", url: "https://mail.example.com/compose" }));
  emit("Runtime.bindingCalled", bound({ kind: "fill", selector: "#pw", field: "password", value: "hunter2", secret: true, url: "https://mail.example.com/compose" }));
  return recorder.stop();
}

async function serve(extra: Partial<SkillBurgerRouteDeps> = {}, scopes: readonly string[] = ["admin"]) {
  const root = mkdtempSync(join(tmpdir(), "burger-record-"));
  roots.push(root);
  const bot = `record-bot-${Math.random().toString(36).slice(2, 10)}`;
  const routes = [createSkillBurgerRoutes({
    dataDir: root,
    messages: () => [],
    owns: (botId, threadId) => botId === bot && threadId === "t1",
    sees: (_auth, threadId) => threadId !== "secret",
    botIds: () => [bot],
    ...extra,
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: scopes.includes("admin") ? "loopback" : "session", scopes } as unknown as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, init);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  return { api, bot, root };
}

const send = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

it("stores a recorded demonstration under the bot's own folder and drafts a workflow from it", async () => {
  const { api, bot, root } = await serve();
  const trace = await recordedTrace();
  const saved = await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "t1", id: "demo-1", intent: "Send the invoice to priya@example.com", trace }));
  expect(saved.status).toBe(201);
  expect(saved.body.recording).toMatchObject({ id: "demo-1", botId: bot, threadId: "t1", count: 4 });
  const file = recordingPath(root, bot, "demo-1");
  expect(existsSync(file)).toBe(true);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

  const stored = readRecording(root, bot, "demo-1")!;
  expect(stored.events.map((event) => event.kind)).toEqual(["navigation", "click", "fill", "fill"]);
  expect(JSON.stringify(stored)).not.toContain("hunter2");
  expect(JSON.stringify(stored)).toContain("«redacted 7 chars»");

  const draft = draftWorkflow(traceToRunMessages(stored))!;
  expect(draft).not.toBeNull();
  expect(workflowSchema.safeParse(draft.workflow).success).toBe(true);
  expect(draft.workflow.steps.map((step) => step.kind)).toEqual(["browser", "ai", "ai", "ai"]);
  expect(listRecordings(root, bot).map((one) => one.id)).toEqual(["demo-1"]);
});

it("accepts events without a trace wrapper, and leaves a hidden thread's recording out", async () => {
  const { api, bot } = await serve({ levelOf: (_auth, botId) => (botId === "another-bot" ? "none" : "chat") }, ["chat"]);
  const trace = await recordedTrace();
  expect((await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "t1", id: "demo-2", events: trace.events }))).status).toBe(201);
  expect((await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "secret", id: "demo-3", events: trace.events }))).status).toBe(404);
  expect((await api(SKILL_BURGER_RECORD_PATH, send({ botId: "another-bot", events: trace.events }))).status).toBe(403);
});

it("refuses a viewer, a bot they cannot chat with, and a recording with no steps", async () => {
  const trace = await recordedTrace();
  {
    const { api, bot } = await serve({ levelOf: () => "view" }, ["chat"]);
    expect((await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "t1", trace }))).status).toBe(403);
  }
  {
    const { api, bot } = await serve();
    expect((await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "t1", events: [] }))).status).toBe(422);
  }
});

it("refuses a recording id that could leave the bot's folder", async () => {
  const { api, bot } = await serve();
  const trace = await recordedTrace();
  expect((await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "t1", id: "../escape", trace }))).status).toBe(400);
});

it("saves and reads one recording without the route", async () => {
  const root = mkdtempSync(join(tmpdir(), "burger-record-store-"));
  roots.push(root);
  const saved = saveRecording({ dataDir: root, botId: "bot-1", trace: await recordedTrace() });
  expect("error" in saved).toBe(false);
  const read = readRecording(root, "bot-1", (saved as { id: string }).id)!;
  expect(read.events.length).toBe(4);
  expect(read.botId).toBe("bot-1");
});
