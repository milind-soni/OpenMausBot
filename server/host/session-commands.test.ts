import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeEvent, SessionSlashCommand } from "../../shared/runtime-events.ts";
import type { AppConfig } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotSkillsRoutes } from "../routes/bot-skills.ts";
import { dispatchRoutes } from "../routes/table.ts";
import type { Store } from "../store.ts";
import { createSessionCommands } from "./session-commands.ts";

const base = (threadId: string, providerInstanceId = "ag-1") => ({
  eventId: "e-1",
  provider: "antigravity",
  providerInstanceId,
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
      sessionCommands: (_botId, threadId) => tracker.get(threadId, instanceId),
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

  it("returns sessionCommands only for an owned threadId matching the bot's active instance", async () => {
    const tracker = createSessionCommands();
    const cmds: SessionSlashCommand[] = [{ name: "boost", description: "Deep mode", input: { hint: "task" } }];
    tracker.observe({ ...base("sub-thread", "ag-1"), type: "session.commands", commands: cmds });
    tracker.observe({ ...base("other-bot-thread", "ag-1"), type: "session.commands", commands: cmds });

    const baseUrl = await serve(tracker, "ag-1");

    const owned = await (await fetch(`${baseUrl}/api/bots/bot-1/skills?threadId=sub-thread`)).json() as { sessionCommands?: SessionSlashCommand[] };
    expect(owned.sessionCommands).toEqual(cmds);

    const noThread = await (await fetch(`${baseUrl}/api/bots/bot-1/skills`)).json() as { sessionCommands?: SessionSlashCommand[] };
    expect(noThread.sessionCommands).toBeUndefined();

    const foreignThread = await (await fetch(`${baseUrl}/api/bots/bot-1/skills?threadId=other-bot-thread`)).json() as { sessionCommands?: SessionSlashCommand[] };
    expect(foreignThread.sessionCommands).toBeUndefined();

    const switchedUrl = await serve(tracker, "claude-1");
    const switched = await (await fetch(`${switchedUrl}/api/bots/bot-1/skills?threadId=sub-thread`)).json() as { sessionCommands?: SessionSlashCommand[] };
    expect(switched.sessionCommands).toEqual([]);
  });
});
