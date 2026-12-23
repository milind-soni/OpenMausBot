import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { IntegrationAction } from "../shared/integration-api.ts";
import { createIntegrationTokenHost, type IntegrationAnswerCard, type IntegrationAnswerCardInput, type IntegrationTokenHostDeps } from "./integration-token-host.ts";
import { IntegrationTokenManager } from "./integration-tokens.ts";
import type { Message, Store } from "./store.ts";
import type { Routine, RoutineManager, RoutineRun } from "./routines.ts";
import type { BotApiCall, BotApiRunCall, BotApiThreadState } from "./bot-api-host.ts";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Task {
  threadId: string;
  title?: string;
  botApi?: true;
  botApiPlatform?: true;
  botApiAsOwner?: true;
  busy?: boolean;
}

interface Bot {
  id: string;
  name: string;
  tasks: Task[];
}

interface CardRow {
  threadId: string;
  id: string;
  at: number;
  card: string | null;
  fromBotId: string | null;
  copyOf: string | null;
}

function fakeRoutine(id: string, botId: string, overrides: Partial<Routine> = {}): Routine {
  return {
    id, name: `Routine ${id}`, prompt: "Do the work", target: "bot", botId, botIds: [botId],
    runOn: "maus", enabled: true, schedule: { type: "cron", expr: "0 * * * *" }, durationMinutes: 10,
    nextRunAt: null, createdAt: 1, updatedAt: 1, ...overrides,
  } as Routine;
}

function fakeRoutines(seed: Routine[] = []) {
  const routines = new Map(seed.map((routine) => [routine.id, routine]));
  const runs = new Map<string, RoutineRun>();
  const events: unknown[] = [];
  const runNowIds: string[] = [];
  const makeRun = (routine: Routine, manual: boolean): RoutineRun => ({
    id: `run-${runs.size + 1}`, routineId: routine.id, routineName: routine.name, botId: routine.botId,
    target: routine.target, runOn: routine.runOn, scheduledFor: 100, status: "queued", manual, createdAt: 100,
  } as RoutineRun);
  const manager = {
    listRoutines: () => [...routines.values()],
    routineById: (id: string) => routines.get(id),
    runNow: (id: string) => {
      const routine = routines.get(id);
      if (!routine) return null;
      runNowIds.push(id);
      const run = makeRun(routine, true);
      runs.set(run.id, { ...run, status: "running", startedAt: 101 });
      return run;
    },
    enqueueEvent: (id: string, value: unknown) => {
      const routine = routines.get(id);
      if (!routine) throw Object.assign(new Error("No such routine"), { status: 404 });
      events.push(value);
      const event = value as { id?: string };
      const existing = [...runs.values()].find((run) => run.deliveryId === event.id);
      if (existing) return { id: existing.id };
      const run = { ...makeRun(routine, false), deliveryId: event.id, event: value as RoutineRun["event"], output: "event output" };
      runs.set(run.id, run);
      return { id: run.id };
    },
    runById: (id: string) => runs.get(id),
  } as unknown as RoutineManager;
  return { manager, runs, events, runNowIds };
}

function cardRow(id: string, threadId: string, fromBotId: string | null, card: Record<string, unknown> | null, at = 10): CardRow {
  return { id, threadId, at, card: card ? JSON.stringify(card) : null, fromBotId, copyOf: null };
}

async function setup(options: {
  canConfine?: boolean;
  included?: boolean;
  claimRequest?: () => () => void;
  runCall?: BotApiRunCall;
  threadState?: BotApiThreadState;
  answerCard?: IntegrationAnswerCard;
  routines?: RoutineManager;
  cards?: CardRow[];
  messages?: Map<string, Message[]>;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-integration-api-"));
  dirs.push(dir);
  let now = 1_700_000_000_000;
  const clock = () => now;
  const bots = new Map<string, Bot>([
    ["b1", { id: "b1", name: "Scout", tasks: [] }],
    ["b2", { id: "b2", name: "Other", tasks: [] }],
  ]);
  const messages = options.messages ?? new Map<string, Message[]>();
  const listeners = new Set<(change: { type: string; botId?: string }) => void>();
  let messageSeq = 0;
  const addMessage = (threadId: string, message: Partial<Message> & { role: Message["role"] }) => {
    const line = { id: `m${++messageSeq}`, at: now, kind: "text", ...message } as Message;
    messages.set(threadId, [...(messages.get(threadId) ?? []), line]);
    return line;
  };
  const addTask = (botId: string, threadId: string, fields: Partial<Task> = {}) => {
    const bot = bots.get(botId);
    if (!bot) return;
    bot.tasks.push({ threadId, title: threadId, ...fields });
  };
  const botByThread = (threadId: string) => [...bots.values()].find((bot) => bot.tasks.some((task) => task.threadId === threadId)) ?? null;
  const store = {
    bot: (id: string) => bots.get(id),
    botByThread,
    tasks: (botId: string) => bots.get(botId)?.tasks ?? [],
    taskByThread: (botId: string, threadId: string) => bots.get(botId)?.tasks.find((task) => task.threadId === threadId),
    messagesFor: (threadId: string) => messages.get(threadId) ?? [],
    activeLeaf: (threadId: string) => messages.get(threadId)?.at(-1)?.id ?? null,
    onChange: (listener: (change: { type: string; botId?: string }) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as unknown as Pick<Store, "bot" | "botByThread" | "tasks" | "taskByThread" | "messagesFor" | "activeLeaf" | "onChange">;
  void listeners;
  const calls: Array<{ botId: string; call: BotApiCall; keyAsOwner: boolean; sendId?: string }> = [];
  const defaultRunCall: BotApiRunCall = async (botId, call, turnStarted, keyAsOwner, _bind, sendId) => {
    calls.push({ botId, call, keyAsOwner, ...(sendId ? { sendId } : {}) });
    let threadId = call.thread;
    if (!threadId) {
      threadId = `t${bots.get(botId)!.tasks.length + 1}`;
      while (botByThread(threadId)) threadId = `${threadId}x`;
      addTask(botId, threadId, { botApi: true });
    }
    addMessage(threadId, { role: "user", kind: "text", text: call.message, via: "api", ...(sendId ? { sendId } : {}) });
    const reply = `reply:${call.message}`;
    addMessage(threadId, { role: "bot", kind: "text", text: reply });
    turnStarted();
    return { status: 200, body: { reply, thread: threadId } };
  };
  const runCall = options.runCall ?? defaultRunCall;
  const defaultThreadState: BotApiThreadState = (_botId, threadId) => {
    const lines = messages.get(threadId) ?? [];
    const latest = lines.findLast((line) => line.role === "bot" && line.kind === "text" && line.text);
    if (latest?.text) return { thread: threadId, reply: latest.text };
    return { thread: threadId, status: "working" };
  };
  const threadState = options.threadState ?? defaultThreadState;
  const answerCalls: IntegrationAnswerCardInput[] = [];
  const answerCard: IntegrationAnswerCard = options.answerCard ?? (async (input) => {
    answerCalls.push(input);
    return { ok: true };
  });
  const routines = options.routines ?? fakeRoutines().manager;
  const cards = options.cards ?? [];
  const recorded: unknown[] = [];
  const manager = new IntegrationTokenManager({ file: join(dir, "integration-tokens.json"), now: clock });
  manager.setEnabled(true);
  const host = createIntegrationTokenHost({
    store,
    manager,
    now: clock,
    botApi: {
      runCall,
      threadState,
      canConfine: () => options.canConfine !== false,
      included: () => options.included !== false,
      ...(options.claimRequest ? { claimRequest: options.claimRequest } : {}),
    },
    answerCard,
    routines: () => routines,
    openCards: () => cards as never,
    record: (_auth, row) => { recorded.push(row); },
  } as IntegrationTokenHostDeps);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!(await host.handle(req, res, url))) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = (overrides: { botIds?: string[]; actions?: IntegrationAction[]; rateLimitPerMinute?: number; expiresAt?: number } = {}) =>
    manager.create({ name: "Test token", botIds: overrides.botIds ?? ["b1"], actions: overrides.actions ?? ["send", "read", "routines", "approvals"], ...(overrides.rateLimitPerMinute === undefined ? {} : { rateLimitPerMinute: overrides.rateLimitPerMinute }), ...(overrides.expiresAt === undefined ? {} : { expiresAt: overrides.expiresAt }) }).secret;
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    options: { token?: string; headers?: Record<string, string>; rawBody?: string } = {},
  ) => {
    const headers: Record<string, string> = {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.rawBody !== undefined || body !== undefined ? { "content-type": "application/json" } : {}),
      ...options.headers,
    };
    const response = await fetch(base + path, {
      method, headers,
      ...(options.rawBody !== undefined ? { body: options.rawBody } : body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, headers: response.headers, body: parsed as Record<string, any> };
  };
  return {
    manager, host, call, token, calls, answerCalls, answerCard, routines, cards, recorded,
    store, bots, messages, addMessage, addTask, botByThread,
    now: () => now,
    tick: (ms: number) => { now += ms; },
    close: async () => {
      host.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const index = servers.indexOf(server);
      if (index >= 0) servers.splice(index, 1);
    },
  };
}

describe("versioned integration REST API", () => {
  it("sends a message with a one-time idempotency key and stays within the token's bot and action scope", async () => {
    const h = await setup();
    try {
      const secret = h.token({ actions: ["send", "read"] });
      const sent = await h.call("POST", "/v1/bots/b1/messages", { message: "Hello", waitSeconds: 2 }, {
        token: secret, headers: { "idempotency-key": "key-1" },
      });
      expect(sent.status).toBe(200);
      expect(sent.body).toEqual({ threadId: "t1", status: "completed", reply: "reply:Hello" });
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]).toMatchObject({
        botId: "b1", keyAsOwner: false, call: { message: "Hello", wait: 2 },
      });
      expect(h.calls[0]!.sendId).toMatch(/^int_[A-Za-z0-9_-]{43}$/);

      const retried = await h.call("POST", "/v1/bots/b1/messages", { message: "Hello", waitSeconds: 2 }, {
        token: secret, headers: { "idempotency-key": "key-1" },
      });
      expect(retried).toMatchObject({ status: 200, body: sent.body });
      expect(h.calls).toHaveLength(1);

      expect(await h.call("POST", "/v1/bots/b1/messages", { message: "Different" }, {
        token: secret, headers: { "idempotency-key": "key-1" },
      })).toMatchObject({ status: 409, body: { code: "idempotency_conflict" } });
      expect(h.calls).toHaveLength(1);

      expect(await h.call("POST", "/v1/bots/b2/messages", { message: "Hello" }, { token: secret }))
        .toMatchObject({ status: 403, body: { code: "forbidden_scope" } });
      expect(await h.call("POST", "/v1/bots/b1/messages", { message: "Hello" }))
        .toMatchObject({ status: 401, body: { code: "invalid_token" } });
      expect(await h.call("POST", "/v1/bots/b1/messages", { message: "Hello" }, { token: h.token({ actions: ["read"] }) }))
        .toMatchObject({ status: 403, body: { code: "forbidden_scope" } });

      expect(await h.call("POST", "/v1/bots/b1/messages", { message: " " }, { token: secret }))
        .toMatchObject({ status: 400, body: { code: "invalid_request" } });
      expect(await h.call("POST", "/v1/bots/b1/messages", undefined, { token: secret, rawBody: "{" }))
        .toMatchObject({ status: 400, body: { code: "invalid_request" } });
      expect(await h.call("POST", "/v1/bots/b1/messages", { message: "Hello" }, {
        token: secret, headers: { "content-type": "text/plain" },
      })).toMatchObject({ status: 415, body: { code: "unsupported_media_type" } });
      expect(await h.call("POST", "/v1/bots/b1/messages", undefined, {
        token: secret, rawBody: JSON.stringify({ message: "Hello", idempotencyKey: "body-key" }),
        headers: { "idempotency-key": "header-key" },
      })).toMatchObject({ status: 400, body: { code: "idempotency_key_mismatch" } });

      const sendToken = h.manager.list().find((token) => token.actions.includes("send"))!;
      const audit = h.manager.listAudit({ tokenId: sendToken.id });
      expect(audit.some((entry) => entry.path === "/v1/bots/b1/messages" && entry.statusCode === 200 && entry.outcome === "accepted")).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("maps a busy thread, a bot that cannot confine the API, plan gating and maintenance claims", async () => {
    const busy = await setup({ runCall: async () => ({ status: 409, body: { thread: "t9", status: "working" } }) });
    try {
      expect(await busy.call("POST", "/v1/bots/b1/messages", { message: "Hi" }, { token: busy.token() }))
        .toMatchObject({ status: 409, body: { threadId: "t9", status: "working", code: "thread_busy" } });
    } finally { await busy.close(); }
    const confined = await setup({ canConfine: false });
    try {
      expect(await confined.call("POST", "/v1/bots/b1/messages", { message: "Hi" }, { token: confined.token() }))
        .toMatchObject({ status: 403, body: { code: "cannot_confine" } });
    } finally { await confined.close(); }
    const gated = await setup({ included: false });
    try {
      expect(await gated.call("POST", "/v1/bots/b1/messages", { message: "Hi" }, { token: gated.token() }))
        .toMatchObject({ status: 403, body: { code: "upgrade_required" } });
      expect(gated.calls).toHaveLength(0);
    } finally { await gated.close(); }
    let claims = 0;
    let releases = 0;
    const claimed = await setup({
      claimRequest: () => {
        claims += 1;
        return () => { releases += 1; };
      },
    });
    try {
      expect((await claimed.call("POST", "/v1/bots/b1/messages", { message: "Hi" }, { token: claimed.token() })).status).toBe(200);
      expect({ claims, releases }).toEqual({ claims: 1, releases: 1 });
    } finally { await claimed.close(); }
  });

  it("reads thread state and pages only the API-owned transcript segments", async () => {
    const messages = new Map<string, Message[]>([
      ["t1", [
        { id: "a1", at: 1, role: "user", kind: "text", text: "first", via: "api" },
        { id: "a2", at: 2, role: "bot", kind: "text", text: "reply one" },
        { id: "p1", at: 3, role: "user", kind: "text", text: "private person line" },
        { id: "p2", at: 4, role: "bot", kind: "text", text: "private reply" },
        { id: "b1", at: 5, role: "user", kind: "text", text: "second", via: "api" },
        { id: "b2", at: 6, role: "bot", kind: "text", text: "reply two" },
      ] as Message[]],
      ["t2", [{ id: "x1", at: 1, role: "user", kind: "text", text: "person thread" }] as Message[]],
    ]);
    const h = await setup({ messages });
    h.addTask("b1", "t1", { botApi: true });
    h.addTask("b1", "t2");
    h.addTask("b1", "t3", { botApi: true });
    h.addTask("b2", "t4", { botApi: true });
    try {
      const secret = h.token({ actions: ["read"] });
      expect(await h.call("GET", "/v1/bots/b1/threads/t1", undefined, { token: secret })).toMatchObject({
        status: 200, body: { threadId: "t1", status: "completed", reply: "reply two" },
      });
      expect(await h.call("GET", "/v1/bots/b1/threads/t2", undefined, { token: secret }))
        .toMatchObject({ status: 404, body: { code: "thread_not_found" } });
      expect(await h.call("GET", "/v1/bots/b1/threads/t4", undefined, { token: secret }))
        .toMatchObject({ status: 404, body: { code: "thread_not_found" } });
      expect(await h.call("GET", "/v1/bots/b1/threads/t1", undefined, { token: h.token({ actions: ["send"] }) }))
        .toMatchObject({ status: 403, body: { code: "forbidden_scope" } });

      const latest = await h.call("GET", "/v1/bots/b1/threads/t1/messages?limit=2", undefined, { token: secret });
      expect(latest.status).toBe(200);
      expect(latest.body).toMatchObject({ threadId: "t1", hasMore: true, nextBefore: "b1", activeLeafId: "b2" });
      expect(latest.body.messages.map((message: { id: string }) => message.id)).toEqual(["b1", "b2"]);
      expect(JSON.stringify(latest.body)).not.toContain("private person line");
      const older = await h.call("GET", "/v1/bots/b1/threads/t1/messages?limit=2&before=b1", undefined, { token: secret });
      expect(older.body).toMatchObject({ hasMore: false, nextBefore: null });
      expect(older.body.messages.map((message: { id: string }) => message.id)).toEqual(["a1", "a2"]);
      expect(await h.call("GET", "/v1/bots/b1/threads/t1/messages?limit=0", undefined, { token: secret }))
        .toMatchObject({ status: 400, body: { code: "invalid_limit" } });
      expect(await h.call("GET", "/v1/bots/b1/threads/t1/messages?before=nope", undefined, { token: secret }))
        .toMatchObject({ status: 404, body: { code: "invalid_cursor" } });
    } finally {
      await h.close();
    }
  });

  it("lists pending approval and question cards for a bot and answers them", async () => {
    const cards = [
      cardRow("m1", "t1", "b1", { requestId: "req-1", requestType: "permission", title: "Run command", subtitle: "npm test", options: ["Allow", "Deny"], tool: "Bash" }),
      { ...cardRow("m5", "t1", "b1", { requestId: "req-1", requestType: "permission", title: "Run command", subtitle: "npm test", options: ["Allow", "Deny"], tool: "Bash" }, 20), copyOf: "m1" },
      cardRow("m2", "t2", null, { requestId: "req-2", requestType: "question", title: "Which?", subtitle: "Choose", options: ["A", "B"] }),
      cardRow("m3", "t3", "b2", { requestId: "req-3", title: "Other bot", subtitle: "No", options: ["Allow"] }),
      cardRow("m4", "t4", "b1", null),
    ];
    const h = await setup({ cards });
    h.addTask("b1", "t2", { botApi: true });
    try {
      const secret = h.token({ actions: ["approvals"] });
      const listed = await h.call("GET", "/v1/bots/b1/approvals", undefined, { token: secret });
      expect(listed.status).toBe(200);
      expect(listed.body.approvals).toEqual([
        { id: "m1", threadId: "t1", requestId: "req-1", kind: "approval", title: "Run command", subtitle: "npm test", options: ["Allow", "Deny"], tool: "Bash", createdAt: 10 },
        { id: "m2", threadId: "t2", requestId: "req-2", kind: "question", title: "Which?", subtitle: "Choose", options: ["A", "B"], createdAt: 10 },
      ]);
      expect((await h.call("POST", "/v1/bots/b1/approvals/req-1/respond", { behavior: "allow" }, { token: secret })).status).toBe(200);
      expect(h.answerCalls[0]).toMatchObject({ threadId: "t1", requestId: "req-1", behavior: "allow", auth: { kind: "loopback" } });
      expect((await h.call("POST", "/v1/bots/b1/approvals/req-2/respond", { behavior: "answer", message: "A" }, { token: secret })).status).toBe(200);
      expect(h.answerCalls[1]).toMatchObject({ threadId: "t2", requestId: "req-2", behavior: "answer", message: "A" });
      expect(await h.call("POST", "/v1/bots/b1/approvals/req-3/respond", { behavior: "allow" }, { token: secret }))
        .toMatchObject({ status: 404, body: { code: "approval_not_found" } });
      expect(await h.call("POST", "/v1/bots/b1/approvals/req-1/respond", { behavior: "maybe" }, { token: secret }))
        .toMatchObject({ status: 400, body: { code: "invalid_request" } });
      expect(await h.call("GET", "/v1/bots/b1/approvals", undefined, { token: h.token({ actions: ["read"] }) }))
        .toMatchObject({ status: 403, body: { code: "forbidden_scope" } });
    } finally {
      await h.close();
    }
    const failed = await setup({
      cards,
      answerCard: async () => ({ ok: false, status: 409, error: "The request is no longer open." }),
    });
    try {
      expect(await failed.call("POST", "/v1/bots/b1/approvals/req-1/respond", { behavior: "deny" }, { token: failed.token({ actions: ["approvals"] }) }))
        .toMatchObject({ status: 409, body: { error: "The request is no longer open.", code: "approval_failed" } });
    } finally {
      await failed.close();
    }
  });

  it("lists routines, triggers event and scheduled runs, and reads run status/output", async () => {
    const routineSeed = [
      fakeRoutine("r1", "b1"),
      fakeRoutine("r2", "b1", { schedule: { type: "event" } }),
      fakeRoutine("r3", "b1", { botIds: ["b1", "b2"] }),
      fakeRoutine("r4", "b1", { target: "room-goal", groupId: "g1" }),
      fakeRoutine("r5", "b2"),
    ];
    const fake = fakeRoutines(routineSeed);
    const h = await setup({ routines: fake.manager });
    try {
      const secret = h.token({ actions: ["routines"] });
      const listed = await h.call("GET", "/v1/bots/b1/routines", undefined, { token: secret });
      expect(listed.status).toBe(200);
      expect(listed.body.routines.map((routine: { id: string }) => routine.id)).toEqual(["r1", "r2"]);

      const scheduled = await h.call("POST", "/v1/bots/b1/routines/r1/run", {}, { token: secret });
      expect(scheduled).toMatchObject({ status: 201, body: { run: { id: "run-1", routineId: "r1", status: "queued" } } });
      expect(fake.runNowIds).toEqual(["r1"]);
      expect(await h.call("POST", "/v1/bots/b1/routines/r1/run", { payload: { x: 1 } }, { token: secret }))
        .toMatchObject({ status: 400, body: { code: "payload_not_supported" } });

      const event = await h.call("POST", "/v1/bots/b1/routines/r2/run", { payload: { type: "order.created", data: { id: 5 } } }, {
        token: secret, headers: { "idempotency-key": "evt-1" },
      });
      expect(event.status).toBe(202);
      expect(event.body.run).toMatchObject({ routineId: "r2", status: "queued", output: "event output" });
      expect(fake.events[0]).toMatchObject({ type: "order.created", data: { id: 5 } });
      const firstEventId = (fake.events[0] as { id: string }).id;
      expect(firstEventId).toMatch(/^int-/);
      const repeated = await h.call("POST", "/v1/bots/b1/routines/r2/run", { payload: { id: "client-id", type: "order.created", data: { id: 9 } } }, {
        token: secret, headers: { "idempotency-key": "evt-1" },
      });
      expect((fake.events[1] as { id: string }).id).toBe(firstEventId);
      expect(repeated.body.run.id).toBe(event.body.run.id);

      const customPayload = await h.call("POST", "/v1/bots/b1/routines/r2/run", { payload: { orderId: 7 } }, { token: secret });
      expect(customPayload.status).toBe(202);
      expect(fake.events.at(-1)).toMatchObject({ type: "integration.event", data: { orderId: 7 } });

      const status = await h.call("GET", `/v1/bots/b1/routine-runs/${event.body.run.id}`, undefined, { token: secret });
      expect(status).toMatchObject({ status: 200, body: { run: { id: event.body.run.id, output: "event output" } } });
      expect(await h.call("GET", "/v1/bots/b1/routine-runs/run-1", undefined, { token: secret }))
        .toMatchObject({ status: 200, body: { run: { id: "run-1", status: "running" } } });
      expect(await h.call("GET", "/v1/bots/b1/routine-runs/nope", undefined, { token: secret }))
        .toMatchObject({ status: 404, body: { code: "run_not_found" } });
      expect(await h.call("POST", "/v1/bots/b1/routines/r5/run", {}, { token: secret }))
        .toMatchObject({ status: 404, body: { code: "routine_not_found" } });
      expect(await h.call("GET", "/v1/bots/b1/routines", undefined, { token: h.token({ actions: ["read"] }) }))
        .toMatchObject({ status: 403, body: { code: "forbidden_scope" } });
    } finally {
      await h.close();
    }
  });
});
