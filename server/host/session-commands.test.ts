import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events.ts";
import type { AppConfig } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotSkillsRoutes } from "../routes/bot-skills.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createTaskRoutes, type TaskRouteDeps } from "../routes/tasks.ts";
import type { Store } from "../store.ts";
import { createSessionCommands } from "./session-commands.ts";

const base = (threadId: string, providerInstanceId: string | null = "ag-1") => ({
  eventId: "e-1",
  provider: "antigravity",
  ...(providerInstanceId !== null ? { providerInstanceId } : {}),
  threadId,
  createdAt: "2026-12-19T21:00:00.000Z",
});

describe("createSessionCommands", () => {
  it("tracks commands per thread/instance, ignores session.started, and clears on empty or session.exited", () => {
    const tracker = createSessionCommands();
    const cmds: SessionSlashCommand[] = [
      { name: "boost", description: "Deep reasoning", input: { hint: "task" } },
      { name: "plan", description: "Step-by-step plan" },
    ];

    tracker.observe({ ...base("t-1", "ag-1"), type: "session.commands", commands: cmds });
    expect(tracker.get("t-1", "ag-1")).toEqual(cmds);
    expect(tracker.get("t-1", "claude-1")).toEqual([]);

    // CRITICAL TIMING: session.started often arrives after available_commands_update and must NEVER clear.
    tracker.observe({ ...base("t-1", "ag-1"), type: "session.started", sessionId: "s-1" });
    expect(tracker.get("t-1", "ag-1")).toEqual(cmds);

    // Clearing via empty list removes commands.
    tracker.observe({ ...base("t-1", "ag-1"), type: "session.commands", commands: [] });
    expect(tracker.get("t-1", "ag-1")).toEqual([]);

    // Re-populate then clear via session.exited.
    tracker.observe({ ...base("t-1", "ag-1"), type: "session.commands", commands: cmds });
    expect(tracker.get("t-1", "ag-1")).toEqual(cmds);
    tracker.observe({ ...base("t-1", "ag-1"), type: "session.exited", reason: "idle" });
    expect(tracker.get("t-1", "ag-1")).toEqual([]);
  });

  it("bounds tracked threads by evicting the oldest entry", () => {
    const tracker = createSessionCommands(2);
    const cmd = (name: string): SessionSlashCommand[] => [{ name, description: name }];
    tracker.observe({ ...base("t-1"), type: "session.commands", commands: cmd("one") } as RuntimeEvent);
    tracker.observe({ ...base("t-2"), type: "session.commands", commands: cmd("two") } as RuntimeEvent);
    tracker.observe({ ...base("t-3"), type: "session.commands", commands: cmd("three") } as RuntimeEvent);
    expect(tracker.get("t-1", "ag-1")).toEqual([]);
    expect(tracker.get("t-2", "ag-1")).toEqual(cmd("two"));
    expect(tracker.get("t-3", "ag-1")).toEqual(cmd("three"));
  });

  it("scopes session.exited and empty session.commands by providerInstanceId", () => {
    const tracker = createSessionCommands();
    const engineACmds: SessionSlashCommand[] = [{ name: "boost", description: "Engine A" }];
    const engineBCmds: SessionSlashCommand[] = [{ name: "review", description: "Engine B" }];

    tracker.observe({ ...base("t-1", "engine-b"), type: "session.commands", commands: engineBCmds });
    // Nonempty update from idle engine A retains both instances without overwriting engine B.
    tracker.observe({ ...base("t-1", "engine-a"), type: "session.commands", commands: engineACmds });
    expect(tracker.get("t-1", "engine-b")).toEqual(engineBCmds);
    expect(tracker.get("t-1", "engine-a")).toEqual(engineACmds);

    // Delayed teardown from engine A clears only engine A and preserves engine B.
    tracker.observe({ ...base("t-1", "engine-a"), type: "session.exited", reason: "switched" });
    tracker.observe({ ...base("t-1", "engine-a"), type: "session.commands", commands: [] });
    expect(tracker.get("t-1", "engine-a")).toEqual([]);
    expect(tracker.get("t-1", "engine-b")).toEqual(engineBCmds);

    // Matching engine B exit clears commands.
    tracker.observe({ ...base("t-1", "engine-b"), type: "session.exited", reason: "idle" });
    expect(tracker.get("t-1", "engine-b")).toEqual([]);

    // Unscoped exit (no providerInstanceId) clears every instance on that thread.
    tracker.observe({ ...base("t-1", "engine-a"), type: "session.commands", commands: engineACmds });
    tracker.observe({ ...base("t-1", "engine-b"), type: "session.commands", commands: engineBCmds });
    tracker.observe({ ...base("t-1", null), type: "session.exited", reason: "shutdown" });
    expect(tracker.get("t-1", "engine-a")).toEqual([]);
    expect(tracker.get("t-1", "engine-b")).toEqual([]);

    // clear(threadId) clears every instance on that thread.
    tracker.observe({ ...base("t-1", "engine-a"), type: "session.commands", commands: engineACmds });
    tracker.observe({ ...base("t-1", "engine-b"), type: "session.commands", commands: engineBCmds });
    tracker.clear("t-1");
    expect(tracker.get("t-1", "engine-a")).toEqual([]);
    expect(tracker.get("t-1", "engine-b")).toEqual([]);
  });

  it("clears thread session commands on task deletion and guards server wiring", () => {
    const tracker = createSessionCommands();
    const cmds: SessionSlashCommand[] = [{ name: "boost", description: "Deep mode" }];
    tracker.observe({ ...base("t-del", "ag-1"), type: "session.commands", commands: cmds });
    tracker.observe({ ...base("t-keep", "ag-1"), type: "session.commands", commands: cmds });

    const taskRoutes = createTaskRoutes({
      store: { deleteTasks: (_botId: string, threadIds: string[]) => ({ deleted: threadIds, remaining: [], bot: {} }) },
      coordinator: { cancelDirect: () => {} },
      handoffs: { forget: () => {} },
      skillReview: { dropThread: () => {} },
      directTurnGenerationByThread: new Map(),
      clearTurnDigestState: () => {},
      clearSessionCommands: tracker.clear,
      revokeInternalCapabilitiesForThread: () => {},
      stagedSkillCleanupsForThread: () => [],
      rejectDeletedThreadSkillStages: () => {},
      settleDirectFollowup: () => {},
    } as unknown as TaskRouteDeps);

    taskRoutes.deleteTasks("bot-1", ["t-del"]);
    expect(tracker.get("t-del", "ag-1")).toEqual([]);
    expect(tracker.get("t-keep", "ag-1")).toEqual(cmds);

    const serverIndex = readFileSync(join(import.meta.dirname, "../index.ts"), "utf8");
    expect(serverIndex).toContain("if (!shouldIgnoreProviderEvent(event)) sessionCommands.observe(event);");
    expect(serverIndex).toContain("clearSessionCommands: sessionCommands.clear");
    expect(serverIndex).toContain("sessionCommands.clear(task.threadId);");
  });
});

describe("GET /api/bots/:botId/skills sessionCommands hydration", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  });

  async function serve(tracker: ReturnType<typeof createSessionCommands>, instanceId = "ag-1") {
    const store = {
      bot: (id: string) => (id === "bot-1" ? { id: "bot-1", threadId: "main-thread", modelSelection: { instanceId, model: "m" } } : undefined),
      bots: [],
      taskByThread: (id: string, threadId: string) => (id === "bot-1" && (threadId === "main-thread" || threadId === "sub-thread") ? { threadId } : undefined),
    } as unknown as Store;
    const routes = [createBotSkillsRoutes({
      store,
      cfg: {} as AppConfig,
      listBotSkills: () => [],
      readBotSkillFile: () => null,
      toggleWorkspaceSkill: () => null,
      stagedSkillListing: (staged) => staged,
      sessionCommands: (_botId, threadId, askedInstanceId) => {
        const resolved = askedInstanceId || instanceId;
        return { instanceId: resolved, commands: tracker.get(threadId, resolved) };
      },
      team: false,
    })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
      if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("returns sessionCommands only for an owned threadId matching the requested or active instance", async () => {
    const tracker = createSessionCommands();
    const cmds: SessionSlashCommand[] = [{ name: "boost", description: "Deep mode", input: { hint: "task" } }];
    const claudeCmds: SessionSlashCommand[] = [{ name: "review", description: "Code review" }];
    tracker.observe({ ...base("sub-thread", "ag-1"), type: "session.commands", commands: cmds });
    tracker.observe({ ...base("other-bot-thread", "ag-1"), type: "session.commands", commands: cmds });

    const baseUrl = await serve(tracker, "ag-1");

    const owned = await (await fetch(`${baseUrl}/api/bots/bot-1/skills?threadId=sub-thread`)).json() as { sessionCommands?: SessionSlashCommand[]; sessionCommandsInstanceId?: string };
    expect(owned.sessionCommands).toEqual(cmds);
    expect(owned.sessionCommandsInstanceId).toBe("ag-1");

    const requestedOther = await (await fetch(`${baseUrl}/api/bots/bot-1/skills?threadId=sub-thread&instanceId=claude-1`)).json() as { sessionCommands?: SessionSlashCommand[]; sessionCommandsInstanceId?: string };
    expect(requestedOther.sessionCommands).toEqual([]);
    expect(requestedOther.sessionCommandsInstanceId).toBe("claude-1");

    tracker.observe({ ...base("sub-thread", "claude-1"), type: "session.commands", commands: claudeCmds });
    const requestedClaude = await (await fetch(`${baseUrl}/api/bots/bot-1/skills?threadId=sub-thread&instanceId=claude-1`)).json() as { sessionCommands?: SessionSlashCommand[]; sessionCommandsInstanceId?: string };
    expect(requestedClaude.sessionCommands).toEqual(claudeCmds);
    expect(requestedClaude.sessionCommandsInstanceId).toBe("claude-1");

    const noThread = await (await fetch(`${baseUrl}/api/bots/bot-1/skills`)).json() as { sessionCommands?: SessionSlashCommand[]; sessionCommandsInstanceId?: string };
    expect(noThread.sessionCommands).toBeUndefined();
    expect(noThread.sessionCommandsInstanceId).toBeUndefined();

    const foreignThread = await (await fetch(`${baseUrl}/api/bots/bot-1/skills?threadId=other-bot-thread&instanceId=ag-1`)).json() as { sessionCommands?: SessionSlashCommand[]; sessionCommandsInstanceId?: string };
    expect(foreignThread.sessionCommands).toBeUndefined();
    expect(foreignThread.sessionCommandsInstanceId).toBeUndefined();

    const switchedUrl = await serve(tracker, "other-empty");
    const switched = await (await fetch(`${switchedUrl}/api/bots/bot-1/skills?threadId=sub-thread`)).json() as { sessionCommands?: SessionSlashCommand[]; sessionCommandsInstanceId?: string };
    expect(switched.sessionCommands).toEqual([]);
    expect(switched.sessionCommandsInstanceId).toBe("other-empty");
  });
});
