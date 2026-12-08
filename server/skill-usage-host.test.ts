import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { workflowSchema } from "../shared/skill-burger/format.ts";
import type { AppConfig } from "./config.ts";
import { json, readBody } from "./harness/http.ts";
import { startSkillUsageHost } from "./host/skill-usage-host.ts";
import type { RequestAuth } from "./request-auth.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createSkillBurgerRuns, type BurgerTurn } from "./skill-burger/runs.ts";
import { saveWorkflowSkill } from "./skill-burger/store.ts";
import { librarySkillFilePath, skillsLibraryRoot } from "./skill-library.ts";
import { skillUsageFor } from "./skill-usage.ts";
import type { Message, Store } from "./store.ts";

const workflow = workflowSchema.parse({
  version: 1, summary: "Post the weekly numbers", args: {},
  steps: [{ id: "s1", kind: "shell", run: "echo hi", label: "Say hi" }],
});

let unique = 0;
const nameFor = (prefix: string) => `${prefix}-${process.pid}-${(unique += 1)}`;

function saveBurger(name: string, root: string): void {
  const saved = saveWorkflowSkill({ workflow, name, origin: "maker", botIds: [], root });
  if ("error" in saved) throw new Error(saved.error);
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function runRoute(root: string) {
  const ran: Array<{ name: string; botId: string; threadId: string }> = [];
  const runs = createSkillBurgerRuns({
    dataDir: root, root, ran: (use) => ran.push(use),
    executors: () => ({
      app: async () => ({ ok: true, output: "" }), shell: async () => ({ ok: true, output: "hi" }),
      browser: async () => ({ ok: true, output: "" }), file: async () => ({ ok: true, output: "" }),
    }),
  });
  let turn = { botId: "chat-bot", threadId: "chat-thread" };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const calling: BurgerTurn = { ...turn, cwd: root, mayEditBurgers: true, internal: async () => ({ ok: false, body: {} }), publish: () => {} };
    if (!await dispatchRoutes([runs.internalRoutes(calling)], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: {} as RequestAuth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (as: { botId: string; threadId: string }, body: unknown, path = "/api/internal/skill-burgers/run") => {
    turn = as;
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  return { run, ran };
}

const CHAT = { botId: "chat-bot", threadId: "chat-thread" };
const ROUTINE = { botId: "routine-bot", threadId: "routine-run-thread" };
const HANDOFF = { botId: "teammate-bot", threadId: "handoff-thread" };

describe("a saved workflow run", () => {
  it("is reported for the bot and thread that started it, from a chat, a routine and a hand-off", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "omb-skill-usage-")), "skills-library");
    const name = nameFor("weekly");
    saveBurger(name, root);
    const route = await runRoute(root);
    for (const turn of [CHAT, ROUTINE, HANDOFF]) expect((await route.run(turn, { name })).body).toMatchObject({ ok: true, status: "ok" });
    expect(route.ran).toEqual([CHAT, ROUTINE, HANDOFF].map((turn) => ({ name, ...turn })));
  });
});

describe("skill use counts", () => {
  function usageHost() {
    const listeners: Array<(event: RuntimeEvent) => void> = [];
    const messages = new Map<string, Message[]>();
    const rooms = new Set<string>();
    const threadBots = new Map<string, string>();
    const store = {
      activePath: (threadId: string) => messages.get(threadId) ?? [],
      botByThread: (threadId: string) => (threadBots.has(threadId) ? { id: threadBots.get(threadId) } : undefined),
      groupByThread: (threadId: string) => (rooms.has(threadId) ? { id: "room" } : undefined),
    } as unknown as Pick<Store, "activePath" | "botByThread" | "groupByThread">;
    const usage = startSkillUsageHost({
      bus: { subscribe: (listener) => listeners.push(listener) },
      store, cfg: () => ({ features: { skillsLibrary: true } }) as AppConfig, ignore: () => false,
    });
    const finish = async (threadId: string, turnId: string, tools: Array<{ name: string; input: string; botId?: string }>) => {
      messages.set(threadId, tools.map((tool, index) => ({
        id: `${turnId}-${index}`, kind: "activity", turnId, tool: { name: tool.name, input: tool.input },
        ...(tool.botId ? { from: { botId: tool.botId } } : {}),
      }) as unknown as Message));
      for (const listener of listeners) listener({ type: "turn.completed", threadId, turnId } as RuntimeEvent);
      await new Promise((done) => setImmediate(done));
    };
    return { usage, finish, threadBots, rooms };
  }
  const readOf = (name: string) => ({ name: "Read", input: JSON.stringify({ file_path: librarySkillFilePath(name) }) });

  it("counts a saved workflow run once per bot per turn in a chat, a routine's thread and a hand-off in a room", async () => {
    const h = usageHost();
    const name = nameFor("counted");
    saveBurger(name, skillsLibraryRoot());
    h.threadBots.set(CHAT.threadId, CHAT.botId);
    h.threadBots.set(ROUTINE.threadId, ROUTINE.botId);
    h.rooms.add(HANDOFF.threadId);

    h.usage.ran({ name, ...CHAT });
    await h.finish(CHAT.threadId, "turn-1", [readOf(name)]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 1, lastBotId: CHAT.botId });

    h.usage.ran({ name, ...ROUTINE });
    h.usage.ran({ name, ...ROUTINE });
    await h.finish(ROUTINE.threadId, "turn-2", []);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 2, lastBotId: ROUTINE.botId });

    h.usage.ran({ name, ...HANDOFF });
    await h.finish(HANDOFF.threadId, "turn-3", [{ ...readOf(name), botId: HANDOFF.botId }]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 3, lastBotId: HANDOFF.botId });

    await h.finish(CHAT.threadId, "turn-4", [readOf(name)]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 4, lastBotId: CHAT.botId });
  });
});
