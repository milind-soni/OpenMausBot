import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import { SIDE_ANSWER_MAX_TOKENS, SIDE_QUESTION_MAX_EXCHANGES, type SideContextRow } from "../../shared/side-question.ts";
import type { TextGenerationOptions } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createSideConversations, type SideConversation } from "../side-conversations.ts";
import { createSideJobs, type SideJobBot, type SideJobInstance } from "../side-jobs.ts";
import { createSideQuestionRoutes, sideQuestionOwnerName, type SideQuestionDeps } from "./side-question.ts";
import { PASS, type RouteContext } from "./table.ts";

const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const rows: SideContextRow[] = [
  { id: "u1", role: "user", kind: "text", text: "Migrate the billing tables" },
  { id: "s1", role: "bot", kind: "activity" },
  { id: "b1", role: "bot", kind: "text", text: "Running the migration on staging first" },
];

function request(body: unknown, path = "/api/side-question", method = "POST") {
  const sent: { status?: number; body?: unknown } = {};
  const res = Object.assign(new EventEmitter(), { writableFinished: false, writableEnded: false, destroyed: false });
  const context = { req: {} as RouteContext["req"], res: res as unknown as RouteContext["res"], url: new URL(`http://x${path}`), path, method, auth,
    json: ((_res: unknown, status: number, value: unknown) => { sent.status = status; sent.body = value; res.writableEnded = true; res.writableFinished = true; }) as unknown as RouteContext["json"],
    readBody: (async () => body) as unknown as RouteContext["readBody"] } as RouteContext;
  return { context, sent, res };
}

type Call = { prompt: string; options?: TextGenerationOptions; via: "text" | "background" };

function engine(instanceId: string, driverKind: string, own: { text?: boolean; background?: boolean } = { text: true }, answer = "Staging is the test copy of the database.") {
  const calls: Call[] = [];
  const instance: SideJobInstance = {
    instanceId, driverKind, enabled: true, models: { default: "own", options: [] }, adapter: { capabilities: { agentsMcp: true } },
    ...(own.text ? { generateText: async (prompt: string, options?: TextGenerationOptions) => { calls.push({ prompt, options, via: "text" }); return answer; } } : {}),
    ...(own.background ? { generateMemoryText: async (prompt: string, options?: TextGenerationOptions) => { calls.push({ prompt, options, via: "background" }); return answer; } } : {}),
  };
  return { instance, calls };
}

function sideJobs(instances: SideJobInstance[]) {
  const bots = new Map<string, SideJobBot>(instances.map((one) => [one.instanceId, { id: one.instanceId, name: one.instanceId, threadId: "t", modelSelection: { instanceId: one.instanceId, model: "own" } }]));
  return createSideJobs({
    bot: (id) => bots.get(id), instance: (id) => instances.find((one) => one.instanceId === id), refusal: () => undefined,
    helper: () => null, smallModels: { refused: () => new Set(), remember: () => {} }, assertWithinBudget: () => {}, book: () => {},
  });
}

function deps(writerBot: string, jobs: ReturnType<typeof sideJobs>, over: Partial<SideQuestionDeps> = {}): SideQuestionDeps {
  return {
    ownerName: () => "Atlas", sees: () => true, mayChat: () => true, actor: () => "loopback", messages: () => rows, refusal: () => null,
    writer: () => jobs.text("side-question", writerBot), conversations: createSideConversations(), ...over,
  };
}

const ask = (text: string, sideId?: string) => ({ botId: "claude", threadId: "main", text, ...(sideId ? { sideId } : {}) });

describe("POST /api/side-question", () => {
  it("answers on the bot's own one-off text call with the chat's recent messages, and stores nothing in the chat", async () => {
    const claude = engine("claude", "claudeAgent");
    const routes = deps("claude", sideJobs([claude.instance]));
    const route = createSideQuestionRoutes(routes);
    const { context, sent } = request(ask("What is staging?"));
    await route(context);
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ sideId: expect.any(String), text: "Staging is the test copy of the database." });
    expect(claude.calls).toHaveLength(1);
    expect(claude.calls[0]!.prompt).toContain("Running the migration on staging first");
    expect(claude.calls[0]!.prompt).toContain("<side-question>\nWhat is staging?\n</side-question>");
    const side = routes.conversations.get((sent.body as { sideId: string }).sideId, { botId: "claude", threadId: "main", actor: "loopback" });
    expect(side).toMatchObject({ anchorId: "b1", turns: [{ role: "user", text: "What is staging?" }, { role: "bot", text: "Staging is the test copy of the database." }] });
  });

  it("carries a follow-up's earlier turns, at the anchor the conversation started from", async () => {
    const claude = engine("claude", "claudeAgent");
    const path = [...rows];
    const routes = deps("claude", sideJobs([claude.instance]), { messages: () => path });
    const route = createSideQuestionRoutes(routes);
    const first = request(ask("What is staging?"));
    await route(first.context);
    path.push({ id: "b2", role: "bot", kind: "text", text: "LATER-MAIN-REPLY" });
    const followUp = request(ask("Is it safe?", (first.sent.body as { sideId: string }).sideId));
    await route(followUp.context);
    expect(followUp.sent.status).toBe(200);
    expect((followUp.sent.body as { sideId: string }).sideId).toBe((first.sent.body as { sideId: string }).sideId);
    expect(claude.calls[1]!.prompt).toContain("<side-conversation>\n<person>\nWhat is staging?");
    expect(claude.calls[1]!.prompt).not.toContain("LATER-MAIN-REPLY");
  });

  it("uses the background one-off call on an engine that has only that one, and is never queued", async () => {
    const codex = engine("codex", "codex", { background: true });
    const route = createSideQuestionRoutes(deps("codex", sideJobs([codex.instance])));
    const { context, sent } = request(ask("Quick one"));
    await route(context);
    expect(sent.status).toBe(200);
    expect(codex.calls.map((call) => call.via)).toEqual(["background"]);
  });

  it("says when the bot's AI cannot answer one", async () => {
    const pi: SideJobInstance = { instanceId: "pi", driverKind: "piAgent", enabled: true, models: { default: "", options: [] }, adapter: { capabilities: { agentsMcp: true } } };
    const route = createSideQuestionRoutes(deps("pi", sideJobs([pi])));
    const { context, sent } = request(ask("Hello"));
    await route(context);
    expect(sent).toMatchObject({ status: 409, body: { errorKey: "serverError.sideQuestion.unavailable" } });
  });

  it("refuses a conversation the person cannot see or write to, and a follow-up to a side conversation that ended", async () => {
    const claude = engine("claude", "claudeAgent");
    const jobs = sideJobs([claude.instance]);
    for (const over of [{ ownerName: () => null }, { sees: () => false }, { mayChat: () => false }] satisfies Array<Partial<SideQuestionDeps>>) {
      const { context, sent } = request(ask("Hello"));
      await createSideQuestionRoutes(deps("claude", jobs, over))(context);
      expect(sent.status).toBe(404);
    }
    const { context, sent } = request(ask("Hello", "ended-side"));
    await createSideQuestionRoutes(deps("claude", jobs))(context);
    expect(sent).toMatchObject({ status: 404, body: { errorKey: "serverError.sideQuestion.ended" } });
    expect(claude.calls).toHaveLength(0);
  });

  it("keeps another person's side conversation out of reach", async () => {
    const claude = engine("claude", "claudeAgent");
    const routes = deps("claude", sideJobs([claude.instance]));
    const first = request(ask("Mine"));
    await createSideQuestionRoutes(routes)(first.context);
    const { context, sent } = request(ask("Theirs", (first.sent.body as { sideId: string }).sideId));
    await createSideQuestionRoutes({ ...routes, actor: () => "session:someone-else" })(context);
    expect(sent.status).toBe(404);
  });

  it("refuses bad input, and an empty chat", async () => {
    const claude = engine("claude", "claudeAgent");
    const route = createSideQuestionRoutes(deps("claude", sideJobs([claude.instance]), { messages: () => [] }));
    for (const body of [{}, { ...ask("   ") }, { ...ask("x".repeat(4_001)) }, { ...ask("ok"), extra: 1 }, { ...ask("ok"), sideId: "../x" }]) {
      const { context, sent } = request(body);
      await route(context);
      expect(sent.status).toBe(400);
    }
    const { context, sent } = request(ask("ok"));
    await route(context);
    expect(sent).toMatchObject({ status: 409, body: { errorKey: "serverError.sideQuestion.noText" } });
  });

  it("answers a failed call with a line to retry, and keeps nothing of it", async () => {
    const failing: SideJobInstance = { ...engine("claude", "claudeAgent").instance, generateText: async () => { throw new Error("socket hang up"); } };
    const routes = deps("claude", sideJobs([failing]));
    const { context, sent } = request(ask("Hello"));
    await createSideQuestionRoutes(routes)(context);
    expect(sent).toMatchObject({ status: 502, body: { errorKey: "serverError.sideQuestion.failed" } });
  });

  it("caps the answer's length, and refuses a full conversation before paying for another answer", async () => {
    const claude = engine("claude", "claudeAgent");
    const routes = deps("claude", sideJobs([claude.instance]));
    const route = createSideQuestionRoutes(routes);
    const first = request(ask("Question 0"));
    await route(first.context);
    expect(claude.calls[0]!.options?.maxOutputTokens).toBe(SIDE_ANSWER_MAX_TOKENS);
    const sideId = (first.sent.body as { sideId: string }).sideId;
    for (let index = 1; index < SIDE_QUESTION_MAX_EXCHANGES; index++) await route(request(ask(`Question ${index}`, sideId)).context);
    expect(claude.calls).toHaveLength(SIDE_QUESTION_MAX_EXCHANGES);
    const { context, sent } = request(ask("One more", sideId));
    await route(context);
    expect(sent).toMatchObject({ status: 409, body: { errorKey: "serverError.sideQuestion.full" } });
    expect(claude.calls).toHaveLength(SIDE_QUESTION_MAX_EXCHANGES);
  });

  it("ends a side conversation whose starting point an edit took off the chat, rather than reading what came after", async () => {
    const claude = engine("claude", "claudeAgent");
    let path = [...rows];
    const routes = deps("claude", sideJobs([claude.instance]), { messages: () => path });
    const route = createSideQuestionRoutes(routes);
    const first = request(ask("What is staging?"));
    await route(first.context);
    path = [{ id: "u9", role: "user", kind: "text", text: "An edited question" }];
    const { context, sent } = request(ask("And then?", (first.sent.body as { sideId: string }).sideId));
    await route(context);
    expect(sent).toMatchObject({ status: 404, body: { errorKey: "serverError.sideQuestion.ended" } });
    expect(claude.calls).toHaveLength(1);
  });

  it("answers nothing for a bot a chat turn could not run on (held, paused, past a cap)", async () => {
    const claude = engine("claude", "claudeAgent");
    const route = createSideQuestionRoutes(deps("claude", sideJobs([claude.instance]), { refusal: () => "Atlas is paused." }));
    const { context, sent } = request(ask("Quick one"));
    await route(context);
    expect(sent).toMatchObject({ status: 409, body: { error: "Atlas is paused." } });
    expect(claude.calls).toHaveLength(0);
  });

  it("answers one follow-up at a time in a side conversation", async () => {
    let release!: (text: string) => void;
    const slow: SideJobInstance = { ...engine("claude", "claudeAgent").instance, generateText: () => new Promise<string>((resolve) => { release = resolve; }) };
    const routes = deps("claude", sideJobs([slow]));
    const owner = { botId: "claude", threadId: "main", actor: "loopback" };
    const side = routes.conversations.add(undefined, owner, "b1", "q", "a") as SideConversation;
    const route = createSideQuestionRoutes(routes);
    const first = request(ask("First", side.id));
    const answering = route(first.context);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = request(ask("Second", side.id));
    await route(second.context);
    expect(second.sent).toMatchObject({ status: 409, body: { errorKey: "serverError.sideQuestion.busy" } });
    release("One");
    await answering;
    expect(first.sent.status).toBe(200);
  });

  it("stops the call when the person goes away", async () => {
    let signal: AbortSignal | undefined;
    const slow: SideJobInstance = { ...engine("claude", "claudeAgent").instance, generateText: (_prompt, options) => new Promise((_resolve, reject) => {
      signal = options?.signal;
      options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }) };
    const { context, sent, res } = request(ask("Hello"));
    const answered = createSideQuestionRoutes(deps("claude", sideJobs([slow])))(context);
    await new Promise((resolve) => setTimeout(resolve, 0));
    res.destroyed = true;
    res.emit("close");
    await answered;
    expect(signal?.aborted).toBe(true);
    expect(sent.status).toBeUndefined();
  });
});

describe("who may answer a side question", () => {
  const bots: Record<string, { name: string; threadId: string; hidden?: boolean }> = {
    atlas: { name: "Atlas", threadId: "atlas-main" }, quill: { name: "Quill", threadId: "quill-main" }, ghost: { name: "Ghost", threadId: "ghost-main", hidden: true },
  };
  const rooms: Record<string, { dm?: boolean; memberIds: string[] }> = {
    "room-thread": { memberIds: ["atlas", "ghost"] }, "room-task": { memberIds: ["atlas", "ghost"] }, "pair-thread": { dm: true, memberIds: ["atlas", "quill"] },
  };
  const store = {
    bot: (id: string) => bots[id],
    taskByThread: (botId: string, threadId: string) => (botId === "atlas" && threadId === "atlas-task" ? {} : undefined),
    groupByThread: (threadId: string) => rooms[threadId],
  };

  it("is the bot in its own conversations", () => {
    expect(sideQuestionOwnerName(store, "atlas", "atlas-main")).toBe("Atlas");
    expect(sideQuestionOwnerName(store, "atlas", "atlas-task")).toBe("Atlas");
    expect(sideQuestionOwnerName(store, "quill", "atlas-main")).toBeNull();
    expect(sideQuestionOwnerName(store, "nobody", "atlas-main")).toBeNull();
  });

  it("is a member in a room's threads, not a bot outside it, a hidden member or a bot-to-bot channel", () => {
    expect(sideQuestionOwnerName(store, "atlas", "room-thread")).toBe("Atlas");
    expect(sideQuestionOwnerName(store, "atlas", "room-task")).toBe("Atlas");
    expect(sideQuestionOwnerName(store, "quill", "room-thread")).toBeNull();
    expect(sideQuestionOwnerName(store, "ghost", "room-thread")).toBeNull();
    expect(sideQuestionOwnerName(store, "atlas", "pair-thread")).toBeNull();
  });

  it("answers in a room with the other members' lines named as theirs", async () => {
    const claude = engine("claude", "claudeAgent");
    const room: SideContextRow[] = [
      { id: "u1", role: "user", kind: "text", text: "Plan the launch" },
      { id: "b1", role: "bot", kind: "text", text: "Ship on Friday", from: { botId: "claude", name: "Atlas" } },
      { id: "b2", role: "bot", kind: "text", text: "Docs are ready", from: { botId: "quill", name: "Quill" } },
    ];
    const route = createSideQuestionRoutes(deps("claude", sideJobs([claude.instance]), { messages: () => room }));
    const { context, sent } = request({ botId: "claude", threadId: "room-thread", text: "Who wrote the docs?" });
    await route(context);
    expect(sent.status).toBe(200);
    expect(claude.calls[0]!.prompt).toContain("<assistant>\nShip on Friday\n</assistant>");
    expect(claude.calls[0]!.prompt).toContain("<other-bot>\nQuill: Docs are ready\n</other-bot>");
  });
});

describe("DELETE /api/side-question/<id>", () => {
  it("ends the person's own side conversation", async () => {
    const claude = engine("claude", "claudeAgent");
    const routes = deps("claude", sideJobs([claude.instance]));
    const route = createSideQuestionRoutes(routes);
    const first = request(ask("Hello"));
    await route(first.context);
    const sideId = (first.sent.body as { sideId: string }).sideId;
    const owner = { botId: "claude", threadId: "main", actor: "loopback" };
    const { context, sent } = request({ botId: "claude", threadId: "main" }, `/api/side-question/${sideId}`, "DELETE");
    await route(context);
    expect(sent.status).toBe(200);
    expect(routes.conversations.get(sideId, owner)).toBeNull();
  });

  it("passes other paths on", async () => {
    const route = createSideQuestionRoutes(deps("claude", sideJobs([])));
    expect(await route(request({}, "/api/suggested-reply").context)).toBe(PASS);
  });
});
