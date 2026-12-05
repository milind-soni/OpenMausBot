import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { workflowSchema } from "../shared/skill-burger/format.ts";
import type { AppConfig } from "./config.ts";
import { json, readBody } from "./harness/http.ts";
import { startSkillCuratorHost } from "./host/skill-curator-host.ts";
import { createSkillsLibraryHost } from "./host/skills-library.ts";
import type { RequestAuth } from "./request-auth.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createSkillBurgerRuns, type BurgerTurn } from "./skill-burger/runs.ts";
import { findWorkflowSkill, saveWorkflowSkill, workflowSkillsPrompt } from "./skill-burger/store.ts";
import { recordSkillUse, restoreSkill, runCuratorPass, skillsCalledBy, skillUsageFor } from "./skill-curator.ts";
import { archivedSkillRefusal, curatorArchivedSkills, installLibrarySkill, librarySkillFilePath, readSkillLibraryIndex, retireLibrarySkill, setLibrarySkillEveryBot, skillsLibraryRoot } from "./skill-library.ts";
import type { BotRecord, Message, Store } from "./store.ts";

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

function installPlain(name: string, root: string): void {
  const installed = installLibrarySkill({ name, instructions: `---\nname: ${name}\ndescription: ${name} skill\n---\nDo ${name}.`, source: "test", reviewState: "approved", root });
  if ("error" in installed) throw new Error(installed.error);
  setLibrarySkillEveryBot(name, true, root);
}

/** Marks one skill archived the way a curator pass leaves it. */
function archive(name: string, root: string): void {
  recordSkillUse(name, "someone", Date.now(), root);
  const path = join(root, "usage.json");
  const usage = JSON.parse(readFileSync(path, "utf8"));
  usage.skills[name] = { ...usage.skills[name], state: "archived", archivedAt: Date.now(), installedAt: readSkillLibraryIndex(root)[name]!.importedAt };
  writeFileSync(path, JSON.stringify(usage));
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

describe("an archived saved workflow", () => {
  it("is refused with one sentence on the run route from a chat, a routine and a hand-off, and none of those count", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "omb-archive-")), "skills-library");
    const name = nameFor("weekly");
    saveBurger(name, root);
    archive(name, root);
    const route = await runRoute(root);
    for (const turn of [CHAT, ROUTINE, HANDOFF]) {
      const refused = await route.run(turn, { name });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe(archivedSkillRefusal(name));
    }
    expect(archivedSkillRefusal(name)).toMatch(/^"[^"]+" is archived because no bot used it for a month; to run it again, restore it in Settings → You and your bots → Skills library → Archived\.$/);
    expect(route.ran).toEqual([]);
  });

  it("runs again after Restore, and each run is reported for the bot and thread that started it", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "omb-archive-")), "skills-library");
    const name = nameFor("weekly");
    saveBurger(name, root);
    archive(name, root);
    expect(restoreSkill(name, Date.now(), root)).toEqual({ ok: true });
    const route = await runRoute(root);
    for (const turn of [CHAT, ROUTINE, HANDOFF]) expect((await route.run(turn, { name })).body).toMatchObject({ ok: true, status: "ok" });
    expect(route.ran).toEqual([CHAT, ROUTINE, HANDOFF].map((turn) => ({ name, ...turn })));
  });

  it("refuses to resume a run paused before the archive, and keeps it so it resumes after Restore", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "omb-archive-")), "skills-library");
    const name = nameFor("ask");
    const asks = workflowSchema.parse({ version: 1, summary: "Ask then say", args: {}, steps: [
      { id: "s1", kind: "ai", deterministic: false, label: "Write it", prompt: "Write one line." },
      { id: "s2", kind: "shell", run: "echo done", label: "Say done" },
    ] });
    const saved = saveWorkflowSkill({ workflow: asks, name, origin: "maker", botIds: [], root });
    if ("error" in saved) throw new Error(saved.error);
    const route = await runRoute(root);
    const paused = await route.run(CHAT, { name });
    expect(paused.body).toMatchObject({ status: "needs_input" });
    archive(name, root);
    const refused = await route.run(CHAT, { run: paused.body.run, response: "x" }, "/api/internal/skill-burgers/resume");
    expect(refused).toEqual({ status: 409, body: { error: archivedSkillRefusal(name) } });
    restoreSkill(name, Date.now(), root);
    expect((await route.run(CHAT, { run: paused.body.run, response: "x" }, "/api/internal/skill-burgers/resume")).body).toMatchObject({ ok: true, status: "ok" });
  });

  it("is left out of the bots' list of saved workflows, and a bot's own copy of the same name still runs", () => {
    const root = join(mkdtempSync(join(tmpdir(), "omb-archive-")), "skills-library");
    const name = nameFor("listed");
    saveBurger(name, root);
    expect(workflowSkillsPrompt("any-bot", root)).toContain(`- ${name}:`);
    archive(name, root);
    expect(workflowSkillsPrompt("any-bot", root)).not.toContain(`- ${name}:`);
    expect(findWorkflowSkill("any-bot", name, root)).toEqual({ archived: archivedSkillRefusal(name) });
    expect(findWorkflowSkill("any-bot", nameFor("missing"), root)).toBeNull();
  });

  it("is a new skill again once removed and saved anew under the same name", () => {
    const root = join(mkdtempSync(join(tmpdir(), "omb-archive-")), "skills-library");
    const name = nameFor("again");
    installPlain(name, root);
    archive(name, root);
    expect(curatorArchivedSkills(root).has(name)).toBe(true);
    const retired = retireLibrarySkill(name, readSkillLibraryIndex(root)[name]!.sha256, root);
    expect(retired).toHaveProperty("retired");
    installPlain(name, root);
    expect(curatorArchivedSkills(root).has(name)).toBe(false);
  });
});

describe("calling an archived skill by its /name", () => {
  const bot = { id: "slash-bot", assignedSkills: [] as string[] } as BotRecord;
  const host = createSkillsLibraryHost({
    store: { bot: () => bot, bots: [bot], messagesFor: () => [], taskByThread: () => undefined } as unknown as Store,
    cfg: { features: { skillsLibrary: true } } as AppConfig,
    appendSkillRequestCard: () => ({ requestId: "", summary: "" }),
  });

  it("tells the bot to say it is archived instead of running a saved workflow, typed or started by a routine", () => {
    const name = nameFor("burger");
    saveBurger(name, skillsLibraryRoot());
    expect(host.expandSkillCommand(bot, "thread", `/${name}`, undefined, [], true)).toContain(JSON.stringify(librarySkillFilePath(name)));
    archive(name, skillsLibraryRoot());
    const text = host.expandSkillCommand(bot, "thread", `/${name}`, undefined, [], true);
    expect(text).not.toContain("run_workflow");
    expect(text).toContain(`Tell the person: ${archivedSkillRefusal(name)}`);
  });

  it("does the same for an archived library skill that is not a workflow", () => {
    const name = nameFor("plain");
    installPlain(name, skillsLibraryRoot());
    bot.assignedSkills = [name];
    expect(host.expandSkillCommand(bot, "thread", `/${name}`, undefined, [], true)).toContain(JSON.stringify(librarySkillFilePath(name)));
    archive(name, skillsLibraryRoot());
    const text = host.expandSkillCommand(bot, "thread", `/${name}`, undefined, [], true);
    expect(text).not.toContain(JSON.stringify(librarySkillFilePath(name)));
    expect(text).toContain(`Tell the person: ${archivedSkillRefusal(name)}`);
  });
});

describe("skill use counts", () => {
  function curatorHost() {
    const listeners: Array<(event: RuntimeEvent) => void> = [];
    const messages = new Map<string, Message[]>();
    const rooms = new Set<string>();
    const threadBots = new Map<string, string>();
    const store = {
      activePath: (threadId: string) => messages.get(threadId) ?? [],
      botByThread: (threadId: string) => (threadBots.has(threadId) ? { id: threadBots.get(threadId) } : undefined),
      groupByThread: (threadId: string) => (rooms.has(threadId) ? { id: "room" } : undefined),
      bots: [],
    } as unknown as Pick<Store, "activePath" | "botByThread" | "groupByThread" | "bots">;
    const curator = startSkillCuratorHost({
      bus: { subscribe: (listener) => listeners.push(listener) },
      store, cfg: () => ({ features: { skillsLibrary: true } }) as AppConfig, ignore: () => false, busy: () => false, inUse: () => new Set(),
    });
    const finish = async (threadId: string, turnId: string, tools: Array<{ name: string; input: string; botId?: string }>) => {
      messages.set(threadId, tools.map((tool, index) => ({
        id: `${turnId}-${index}`, kind: "activity", turnId, tool: { name: tool.name, input: tool.input },
        ...(tool.botId ? { from: { botId: tool.botId } } : {}),
      }) as unknown as Message));
      for (const listener of listeners) listener({ type: "turn.completed", threadId, turnId } as RuntimeEvent);
      await new Promise((done) => setImmediate(done));
    };
    return { curator, finish, threadBots, rooms };
  }
  const readOf = (name: string) => ({ name: "Read", input: JSON.stringify({ file_path: librarySkillFilePath(name) }) });

  it("counts a saved workflow run once per bot per turn in a chat, a routine's thread and a hand-off in a room", async () => {
    const h = curatorHost();
    const name = nameFor("counted");
    saveBurger(name, skillsLibraryRoot());
    h.threadBots.set(CHAT.threadId, CHAT.botId);
    h.threadBots.set(ROUTINE.threadId, ROUTINE.botId);
    h.rooms.add(HANDOFF.threadId);

    h.curator.ran({ name, ...CHAT });
    await h.finish(CHAT.threadId, "turn-1", [readOf(name)]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 1, lastBotId: CHAT.botId });

    h.curator.ran({ name, ...ROUTINE });
    h.curator.ran({ name, ...ROUTINE });
    await h.finish(ROUTINE.threadId, "turn-2", []);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 2, lastBotId: ROUTINE.botId });

    h.curator.ran({ name, ...HANDOFF });
    await h.finish(HANDOFF.threadId, "turn-3", [{ ...readOf(name), botId: HANDOFF.botId }]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 3, lastBotId: HANDOFF.botId });

    await h.finish(CHAT.threadId, "turn-4", [readOf(name)]);
    expect(skillUsageFor()[name]).toMatchObject({ uses: 4, lastBotId: CHAT.botId });
  });

  it("does not count a read of an archived skill's file", async () => {
    const h = curatorHost();
    const name = nameFor("shelved");
    installPlain(name, skillsLibraryRoot());
    archive(name, skillsLibraryRoot());
    const before = skillUsageFor()[name]!.uses;
    h.threadBots.set("quiet-thread", "quiet-bot");
    await h.finish("quiet-thread", "turn-5", [readOf(name)]);
    expect(skillUsageFor()[name]!.uses).toBe(before);
    expect(skillUsageFor()[name]!.state).toBe("archived");
  });
});

describe("a skill a routine calls", () => {
  const DAY = 24 * 60 * 60 * 1000;
  function idleLibrary() {
    const root = join(mkdtempSync(join(tmpdir(), "omb-archive-")), "skills-library");
    const name = nameFor("weekly");
    saveBurger(name, root);
    const t0 = Date.now() + DAY;
    runCuratorPass(t0, root);
    return { root, name, later: t0 + 40 * DAY };
  }

  it("names the skills a routine prompt calls the way its run resolves them: a leading /name", () => {
    expect([...skillsCalledBy(["/weekly-numbers for last week", "Post the numbers, then /not-leading", "plain prompt"])]).toEqual(["weekly-numbers"]);
  });

  it("keeps an idle saved workflow a routine calls, and archives the same workflow when no routine does", () => {
    const kept = idleLibrary();
    expect(runCuratorPass(kept.later, kept.root, skillsCalledBy([`/${kept.name}`]))).toMatchObject({ archived: 0 });
    expect(skillUsageFor(kept.root)[kept.name]).toMatchObject({ state: "active" });

    const idle = idleLibrary();
    expect(runCuratorPass(idle.later, idle.root, skillsCalledBy(["Post the weekly numbers."]))).toMatchObject({ archived: 1 });
    expect(skillUsageFor(idle.root)[idle.name]).toMatchObject({ state: "archived" });
  });
});
