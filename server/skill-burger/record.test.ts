import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { draftWorkflow } from "../../shared/skill-burger/draft.ts";
import { workflowSchema } from "../../shared/skill-burger/format.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { BrowserRecorder, RECORDER_BINDING, type RecorderSession } from "../browser/cdp/record.ts";
import { listRecordings, readRecording, recordingPath, saveRecording, type SavedRecording } from "./record.ts";
import { createSkillBurgerRoutes, SKILL_BURGER_RECORD_COMPILE_PATH, SKILL_BURGER_RECORD_PATH, SKILL_BURGER_RECORD_START_PATH, SKILL_BURGER_RECORD_STOP_PATH, type SkillBurgerRouteDeps } from "./routes.ts";
import type { SkillBurgerRecordings } from "./recording.ts";
import { traceToRunMessages, type RecordedTrace } from "../../shared/skill-burger/record.ts";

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

const liveRecordings = (trace: RecordedTrace, calls: string[] = []): SkillBurgerRecordings => ({
  start: async (botId, threadId, url) => { calls.push(`start ${botId} ${threadId} ${url}`); return { startedAt: 1_000 }; },
  stop: async () => trace,
  cancel: async () => { calls.push("cancel"); return true; },
  cancelSession: async () => 0,
});
const liveBrowser = { open: async () => ({ url: "wss://127.0.0.1:9222/devtools/browser/one" }) };

it("starts, stops, reads, compiles and saves a live demonstration", async () => {
  const trace = await recordedTrace();
  const calls: string[] = [];
  const { api, bot, root } = await serve({ recordings: liveRecordings(trace, calls), recording: liveBrowser });
  const started = await api(SKILL_BURGER_RECORD_START_PATH, send({ botId: bot, threadId: "t1" }));
  expect(started.status).toBe(201);
  expect(started.body.recording).toEqual({ botId: bot, threadId: "t1", startedAt: 1_000 });
  expect(calls).toEqual([`start ${bot} t1 wss://127.0.0.1:9222/devtools/browser/one`]);

  const stopped = await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1" }));
  expect(stopped.status).toBe(201);
  expect(stopped.body.recording).toMatchObject({ botId: bot, threadId: "t1", count: 4 });
  const id = stopped.body.recording.id as string;

  const read = await api(`/api/skill-burgers/record/${bot}/${id}`);
  expect(read.status).toBe(200);
  expect(read.body.trace.events).toHaveLength(4);

  const compiled = await api(SKILL_BURGER_RECORD_COMPILE_PATH, send({ botId: bot, id }));
  expect(compiled.status).toBe(200);
  expect(compiled.body.draft.steps.length).toBeGreaterThan(0);
  expect(compiled.body.draft.inputs).toBeDefined();

  const saved = await api("/api/skill-burgers", send({ botId: bot, recordingId: id, summary: "Send the invoice to Priya" }));
  expect(saved.status).toBe(201);
  expect(saved.body.skill).toMatchObject({ summary: "Send the invoice to Priya", botId: bot });
  expect(existsSync(recordingPath(root, bot, id))).toBe(true);
});

it("lets the person record only where they can chat, and only in their own conversation", async () => {
  const trace = await recordedTrace();
  {
    const { api, bot } = await serve({ recordings: liveRecordings(trace), recording: liveBrowser, levelOf: () => "view" }, ["chat"]);
    expect((await api(SKILL_BURGER_RECORD_START_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(403);
    expect((await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(403);
  }
  {
    const { api, bot } = await serve({ recordings: liveRecordings(trace), recording: liveBrowser });
    expect((await api(SKILL_BURGER_RECORD_START_PATH, send({ botId: bot, threadId: "secret" }))).status).toBe(404);
    expect((await api(SKILL_BURGER_RECORD_START_PATH, send({ botId: bot }))).status).toBe(400);
  }
});

it("says why a recording cannot start, and drops one the person left", async () => {
  const trace = await recordedTrace();
  {
    const { api, bot } = await serve({ recordings: liveRecordings(trace), recording: { open: async () => ({ error: "Open this bot's browser first.", status: 409 }) } });
    const answer = await api(SKILL_BURGER_RECORD_START_PATH, send({ botId: bot, threadId: "t1" }));
    expect(answer).toMatchObject({ status: 409, body: { error: "Open this bot's browser first." } });
  }
  {
    const cancelled = vi.fn(async () => true);
    const recordings: SkillBurgerRecordings = { start: async () => ({ startedAt: 1 }), stop: async () => ({ error: "not recording", status: 409 }), cancel: cancelled, cancelSession: async () => 0 };
    const { api, bot } = await serve({ recordings, recording: liveBrowser });
    expect((await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1", discard: true }))).body).toEqual({ cancelled: true });
    expect(cancelled).toHaveBeenCalledWith(bot, "t1");
  }
  {
    const { api, bot } = await serve();
    expect((await api(SKILL_BURGER_RECORD_START_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(503);
  }
});

it("refuses an empty or missing recording, and reads one only for people who can see the bot", async () => {
  {
    const trace = await recordedTrace();
    const recordings: SkillBurgerRecordings = { start: async () => ({ startedAt: 1 }), stop: async () => ({ ...trace, events: [] }), cancel: async () => true, cancelSession: async () => 0 };
    const { api, bot } = await serve({ recordings, recording: liveBrowser });
    expect((await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(422);
  }
  {
    const { api, bot, root } = await serve({ levelOf: () => "chat" }, ["chat"]);
    const saved = saveRecording({ dataDir: root, botId: bot, trace: await recordedTrace() });
    const id = (saved as { id: string }).id;
    expect((await api(SKILL_BURGER_RECORD_COMPILE_PATH, send({ botId: bot, id: "missing" }))).status).toBe(404);
    expect((await api(`/api/skill-burgers/record/${bot}/..%2Fescape`)).status).toBe(404);
    expect((await api("/api/skill-burgers", send({ botId: bot, recordingId: "missing", summary: "x" }))).status).toBe(404);
    expect((await api(`/api/skill-burgers/record/${bot}/${id}`)).status).toBe(200);
  }
  {
    const { api, bot, root } = await serve({ levelOf: () => "none" }, ["chat"]);
    const saved = saveRecording({ dataDir: root, botId: bot, trace: await recordedTrace() });
    const id = (saved as { id: string }).id;
    expect((await api(`/api/skill-burgers/record/${bot}/${id}`)).status).toBe(403);
    expect((await api(SKILL_BURGER_RECORD_COMPILE_PATH, send({ botId: bot, id }))).status).toBe(403);
  }
});

it("keeps a recording made in a conversation the person cannot see out of reach", async () => {
  const { api, bot, root } = await serve({ levelOf: () => "chat" }, ["chat"]);
  const saved = saveRecording({ dataDir: root, botId: bot, threadId: "secret", trace: await recordedTrace() });
  const id = (saved as { id: string }).id;
  expect((await api(`/api/skill-burgers/record/${bot}/${id}`)).status).toBe(404);
  expect((await api(SKILL_BURGER_RECORD_COMPILE_PATH, send({ botId: bot, id }))).status).toBe(404);
  expect((await api("/api/skill-burgers", send({ botId: bot, recordingId: id, summary: "Send it" }))).status).toBe(404);
});

it("deletes a saved demonstration for its own bot and conversation only", async () => {
  const { api, bot, root } = await serve({ levelOf: () => "chat" }, ["chat"]);
  const mine = saveRecording({ dataDir: root, botId: bot, trace: await recordedTrace() }) as SavedRecording;
  const other = saveRecording({ dataDir: root, botId: "other-bot", id: "other-demo", trace: await recordedTrace() }) as SavedRecording;
  const hidden = saveRecording({ dataDir: root, botId: bot, threadId: "secret", trace: await recordedTrace() }) as SavedRecording;
  const drop = (path: string) => api(path, { method: "DELETE" });

  expect((await drop(`/api/skill-burgers/record/${bot}/missing`)).status).toBe(404);
  expect((await drop(`/api/skill-burgers/record/${bot}/..%2Fescape`)).status).toBe(404);
  expect((await drop(`/api/skill-burgers/record/${bot}/other-demo`)).status).toBe(404);
  expect(existsSync(recordingPath(root, "other-bot", other.id))).toBe(true);
  expect((await drop(`/api/skill-burgers/record/${bot}/${hidden.id}`)).status).toBe(404);
  expect(existsSync(recordingPath(root, bot, hidden.id))).toBe(true);

  expect((await drop(`/api/skill-burgers/record/${bot}/${mine.id}`)).body).toEqual({ removed: true });
  expect(existsSync(recordingPath(root, bot, mine.id))).toBe(false);
  expect((await drop(`/api/skill-burgers/record/${bot}/${mine.id}`)).status).toBe(404);
});

it("refuses to delete a demonstration for a viewer", async () => {
  const { api, bot, root } = await serve({ levelOf: () => "view" }, ["chat"]);
  const saved = saveRecording({ dataDir: root, botId: bot, trace: await recordedTrace() }) as SavedRecording;
  expect((await api(`/api/skill-burgers/record/${bot}/${saved.id}`, { method: "DELETE" })).status).toBe(403);
  expect(existsSync(recordingPath(root, bot, saved.id))).toBe(true);
});

it("replaces a demonstration only where the stored one can be read", async () => {
  const { api, bot, root } = await serve({ levelOf: () => "chat" }, ["chat"]);
  const trace = await recordedTrace();
  const hidden = saveRecording({ dataDir: root, botId: bot, threadId: "secret", trace }) as SavedRecording;
  const refused = await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "t1", id: hidden.id, events: trace.events }));
  expect(refused.status).toBe(404);
  expect(readRecording(root, bot, hidden.id)!.threadId).toBe("secret");
  const mine = saveRecording({ dataDir: root, botId: bot, trace }) as SavedRecording;
  const replaced = await api(SKILL_BURGER_RECORD_PATH, send({ botId: bot, threadId: "t1", id: mine.id, events: trace.events.slice(0, 2) }));
  expect(replaced.status).toBe(201);
  expect(readRecording(root, bot, mine.id)!.events).toHaveLength(2);
});

async function blockedRoot() {
  const root = mkdtempSync(join(tmpdir(), "burger-retain-"));
  roots.push(root);
  const blocked = join(root, "blocked");
  writeFileSync(blocked, "");
  return blocked;
}

it("keeps a stopped demonstration for a retry when its save fails", async () => {
  const trace = await recordedTrace();
  let stops = 0;
  const recordings: SkillBurgerRecordings = {
    start: async () => ({ startedAt: 1 }),
    stop: async () => (stops++ === 0 ? trace : { error: "This conversation is not recording.", status: 409 }),
    cancel: async () => true,
    cancelSession: async () => 0,
  };
  const blocked = await blockedRoot();
  const { api, bot } = await serve({ recordings, dataDir: blocked });
  expect((await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(500);
  // A new demonstration would overwrite the retained one, so it is refused until the trace is saved or discarded.
  expect((await api(SKILL_BURGER_RECORD_START_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(409);

  rmSync(blocked);
  const retried = await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1" }));
  expect(retried.status).toBe(201);
  expect(retried.body.recording).toMatchObject({ botId: bot, threadId: "t1", count: 4 });
  expect(stops).toBe(1);
});

it("drops a stopped demonstration the person discards after its save failed", async () => {
  const trace = await recordedTrace();
  let stops = 0;
  const recordings: SkillBurgerRecordings = {
    start: async () => ({ startedAt: 1 }),
    stop: async () => (stops++ === 0 ? trace : { error: "This conversation is not recording.", status: 409 }),
    cancel: async () => true,
    cancelSession: async () => 0,
  };
  const blocked = await blockedRoot();
  const { api, bot } = await serve({ recordings, dataDir: blocked });
  expect((await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(500);
  expect((await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1", discard: true }))).body).toEqual({ cancelled: true });
  rmSync(blocked);
  expect((await api(SKILL_BURGER_RECORD_STOP_PATH, send({ botId: bot, threadId: "t1" }))).status).toBe(409);
});
