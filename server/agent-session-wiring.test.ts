import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AppConfig } from "./config.ts";
import { ownCodexAccountHome } from "./drivers/codex-shared-home.ts";
import type { BotRecord, TaskRecord } from "./store.ts";
import type { AgentSessionProvider } from "./agent-sessions/provider.ts";
import { createDefaultAgentSessionRegistry } from "./agent-sessions/providers/built-in.ts";
import { AgentSessionRegistry } from "./agent-sessions/registry.ts";
import { createAgentSessionRoutesFor, sessionImportField, type ManagedAgentSessionRoutes } from "./agent-sessions/wiring.ts";

const CLAUDE_SESSION = "11111111-1111-4111-8111-111111111111";
const CODEX_SESSION = "22222222-2222-4222-8222-222222222222";
const ADMIN = { kind: "loopback", trust: "owner", scopes: ["admin", "client"] };

let root: string;
let configDir: string;
let codexHome: string;
let dataDir: string;
let previousConfigDir: string | undefined;
let previousCodexHome: string | undefined;
let openHandlers: ManagedAgentSessionRoutes[] = [];

const bot = (id: string, instanceId: string) => ({
  id, name: "Ember", threadId: "thread-0", modelSelection: { instanceId, model: "claude-sonnet-5-5" },
}) as unknown as BotRecord;

function routesFor(
  instanceId: string,
  cfg: AppConfig = {} as AppConfig,
  extra: { bots?: BotRecord[]; registry?: AgentSessionRegistry } = {},
) {
  const createdTask = { threadId: "thread-1", title: "Imported", resumeCursors: {} } as unknown as TaskRecord;
  const handler = createAgentSessionRoutesFor({
    store: {
      bot: (id: string) => (id === "bot-1" ? bot("bot-1", instanceId) : null),
      bots: extra.bots ?? [],
      createTask: () => createdTask,
      importTranscript: () => {},
      patchTask: () => {},
    } as never,
    cfg,
    dataDir,
    cloudHome: false,
    hosted: false,
    publicBot: (() => ({ id: "bot-1" })) as never,
    wireTask: ((task: TaskRecord) => ({ threadId: task.threadId })) as never,
    registry: extra.registry,
  });
  openHandlers.push(handler);
  return handler;
}

async function call(handler: ReturnType<typeof routesFor>, path: string, method = "GET", body?: unknown) {
  let status = 0;
  let payload: any;
  const url = new URL(`http://fixture${path}`);
  const out = await handler({
    req: {} as never, res: {} as never, url, path: url.pathname, method,
    auth: ADMIN as never,
    json: ((_res: never, code: number, value: unknown) => { status = code; payload = value; }) as never,
    readBody: async () => body,
  } as never);
  return { out, status, body: payload };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-agent-session-wiring-"));
  configDir = join(root, ".claude");
  codexHome = join(root, ".codex");
  dataDir = join(root, "data");
  mkdirSync(dataDir);
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  previousCodexHome = process.env.CODEX_HOME;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.CODEX_HOME = codexHome;
  const project = join(root, "project");
  mkdirSync(project);
  const folder = join(configDir, "projects", "-fixture");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${CLAUDE_SESSION}.jsonl`), [
    { uuid: "u1", parentUuid: null, type: "user", cwd: project, timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: "Plan the launch" } },
    { type: "last-prompt", leafUuid: "u1" },
  ].map((row) => JSON.stringify(row)).join("\n"));
  const codexFolder = join(codexHome, "sessions", "2026", "11", "01");
  mkdirSync(codexFolder, { recursive: true });
  writeFileSync(join(codexFolder, `rollout-2026-11-01T10-00-00-${CODEX_SESSION}.jsonl`), [
    { timestamp: "2026-11-01T10:00:00.000Z", type: "session_meta", payload: { id: CODEX_SESSION, session_id: CODEX_SESSION, timestamp: "2026-11-01T10:00:00.000Z", cwd: project } },
    { timestamp: "2026-11-01T10:00:00.000Z", type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: project } },
    { timestamp: "2026-11-01T10:00:01.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Plan the Codex launch" }] } } },
  ].map((row) => JSON.stringify(row)).join("\n"));
  writeFileSync(join(codexHome, "session_index.jsonl"), `${JSON.stringify({ id: CODEX_SESSION, thread_name: "Plan the Codex launch", updated_at: "2026-11-01T10:00:02.000Z" })}\n`);
});

afterEach(() => {
  for (const handler of openHandlers) handler.close();
  openHandlers = [];
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  rmSync(root, { recursive: true, force: true });
});

describe("createAgentSessionRoutesFor", () => {
  it("finds the default Claude engine when the saved config has no instances", async () => {
    const listed = await call(routesFor("claude"), "/api/bots/bot-1/agent-sessions?agent=claude");
    expect(listed.status).toBe(200);
    expect(listed.body.sessions).toEqual([expect.objectContaining({ agent: "claude", id: CLAUDE_SESSION, title: "Plan the launch" })]);
  });

  it("finds the default Codex engine and lists the person's Codex home", async () => {
    const listed = await call(routesFor("chatgpt"), "/api/bots/bot-1/agent-sessions?agent=codex");
    expect(listed.status).toBe(200);
    expect(listed.body.sessions).toEqual([expect.objectContaining({ agent: "codex", id: CODEX_SESSION, title: "Plan the Codex launch" })]);
  });

  it("refuses a bot whose engine has no registered session provider", async () => {
    const listed = await call(routesFor("openaiCompat"), "/api/bots/bot-1/agent-sessions");
    expect(listed.status).toBe(400);
    expect(listed.body.error).toContain("doesn't run on Claude Code, Codex, Pi, Antigravity, Muse Code, DeepSeek Harness, Grok, Hermes, OpenCode, OpenCode 2, or OpenClaw");
  });

  it("maps every registered driver kind through sessionImportField, treats both opencode and opencode2 as native for opencodeGo, and keeps grokBuild/openclaw non-native", async () => {
    const registry = createDefaultAgentSessionRegistry();
    expect(sessionImportField(registry, "claudeAgent")).toEqual({ sessionImportAgent: "claude" });
    expect(sessionImportField(registry, "codex")).toEqual({ sessionImportAgent: "codex" });
    expect(sessionImportField(registry, "piAgent")).toEqual({ sessionImportAgent: "pi" });
    expect(sessionImportField(registry, "antigravityAgent")).toEqual({ sessionImportAgent: "antigravity" });
    expect(sessionImportField(registry, "museCode")).toEqual({ sessionImportAgent: "muse" });
    expect(sessionImportField(registry, "deepseekAgent")).toEqual({ sessionImportAgent: "deepseek" });
    expect(sessionImportField(registry, "grokAgent")).toEqual({ sessionImportAgent: "grok" });
    expect(sessionImportField(registry, "grokBuild")).toEqual({ sessionImportAgent: "grok" });
    expect(sessionImportField(registry, "hermesAgent")).toEqual({ sessionImportAgent: "hermes" });
    expect(sessionImportField(registry, "opencodeGo")).toEqual({ sessionImportAgent: "opencode" });
    expect(sessionImportField(registry, "openai-compat")).toEqual({});

    const cfg = {
      instances: {
        grokBuild: { driver: "grokBuild" },
        opencodeGo: { driver: "opencodeGo" },
        hermes: { driver: "hermesAgent" },
      },
    } as unknown as AppConfig;
    const listed = await call(routesFor("grokBuild", cfg), "/api/bots/bot-1/agent-sessions?agent=grok");
    expect(listed.status).toBe(200);
    expect(listed.body.native).toBe(false);
    expect(listed.body.nonNativeReason).toBe("cross-agent");

    const ocCombined = await call(routesFor("opencodeGo", cfg), "/api/bots/bot-1/agent-sessions?agent=opencode,opencode2");
    expect(ocCombined.status).toBe(200);
    expect(ocCombined.body.native).toBe(true);
    expect(ocCombined.body.agentMeta).toEqual({ opencode: { native: true }, opencode2: { native: true } });

    const clawOnClaude = await call(routesFor("claude"), "/api/bots/bot-1/agent-sessions?agent=openclaw");
    expect(clawOnClaude.status).toBe(200);
    expect(clawOnClaude.body.native).toBe(false);
    expect(clawOnClaude.body.nonNativeReason).toBe("cross-agent");
  });

  it("lists the other agent's sessions for a native bot with cross-agent reason and registered agent descriptors", async () => {
    const listed = await call(routesFor("claude"), "/api/bots/bot-1/agent-sessions?agent=codex");
    expect(listed.status).toBe(200);
    expect(listed.body.native).toBe(false);
    expect(listed.body.nonNativeReason).toBe("cross-agent");
    expect(listed.body.agents).toEqual([
      { id: "claude", label: "Claude Code" },
      { id: "codex", label: "Codex" },
      { id: "pi", label: "Pi" },
      { id: "antigravity", label: "Antigravity" },
      { id: "muse", label: "Muse Code" },
      { id: "deepseek", label: "DeepSeek Harness" },
      { id: "grok", label: "Grok" },
      { id: "hermes", label: "Hermes" },
      { id: "opencode", label: "OpenCode" },
      { id: "opencode2", label: "OpenCode 2" },
      { id: "openclaw", label: "OpenClaw" },
    ]);
    expect(listed.body.sessions).toEqual([expect.objectContaining({ agent: "codex", id: CODEX_SESSION, title: "Plan the Codex launch" })]);
  });

  it("formats refusal messages dynamically from registered providers and isolates taken session IDs per agent", async () => {
    const makeStub = (id: string, displayName: string, driver: string, ids: string[]): AgentSessionProvider<null> => ({
      id,
      displayName,
      nativeDriverKinds: [driver],
      isValidSessionId: (value) => /^[\w-]+$/.test(value),
      normalizeSessionId: (value) => value.trim(),
      resolveSource: (ctx) => ({ agent: id, home: root, native: ctx.isNative, ...(ctx.isNative ? { instanceId: ctx.instanceId } : { nonNativeReason: "cross-agent" }) }),
      discover: async () => ids.map((sessionId, index) => ({ id: sessionId, updatedAt: 2000 - index, size: 10, sidecarStamp: "", locator: null })),
      readSummary: async (_home, entry) => ({
        id: entry.id, title: `${displayName} ${entry.id}`, preview: "Hello", previewRole: "user",
        model: null, cwd: join(root, "project"), folderName: "project", projectKey: join(root, "project"),
        updatedAt: entry.updatedAt, createdAt: entry.updatedAt,
      }),
      readTranscript: async (_home, sessionId) => ({
        ok: true,
        session: {
          agent: id, id: sessionId, title: `${displayName} ${sessionId}`, cwd: join(root, "project"), model: null,
          createdAt: 1000, messages: [{ at: 1000, role: "user", kind: "text", text: "Hello" }], truncated: false,
        },
      }),
    });
    const registry = createDefaultAgentSessionRegistry();
    registry.register(makeStub("agent-a", "Agent A", "driverA", ["session-1", "session-2", "legacy-1"]));
    registry.register(makeStub("agent-b", "Agent B", "driverB", ["session-1", "legacy-1"]));
    const cfg = {
      instances: {
        instA: { driver: "driverA" },
        instB: { driver: "driverB" },
        openaiCompat: { driver: "openai-compat" },
      },
    } as unknown as AppConfig;
    const existingBot = {
      id: "other-bot",
      name: "Other",
      threadId: "t-0",
      modelSelection: { instanceId: "instA", model: "m" },
      resumeCursors: { instA: "session-2" },
      tasks: [
        { threadId: "t-1", importedSession: "session-1", importedSessionAgent: "agent-a", resumeCursors: {} },
        { threadId: "t-2", importedSession: "legacy-1", resumeCursors: {} },
      ],
    } as unknown as BotRecord;

    const refused = await call(routesFor("openaiCompat", cfg, { registry }), "/api/bots/bot-1/agent-sessions");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("Claude Code, Codex, Pi, Antigravity, Muse Code, DeepSeek Harness, Grok, Hermes, OpenCode, OpenCode 2, OpenClaw, Agent A, or Agent B");

    const handler = routesFor("instA", cfg, { bots: [existingBot], registry });
    const listA = await call(handler, "/api/bots/bot-1/agent-sessions?agent=agent-a");
    expect(listA.status).toBe(200);
    expect(listA.body.sessions.map((session: any) => session.id)).toEqual([]);

    const listB = await call(handler, "/api/bots/bot-1/agent-sessions?agent=agent-b");
    expect(listB.status).toBe(200);
    expect(listB.body.sessions.map((session: any) => session.id)).toEqual(["session-1"]);
  });

  it("lists managed and custom-endpoint Codex accounts as non-native with accurate reasons", async () => {
    const cfg = {
      instances: {
        managedCodex: { driver: "codex", config: { managed: true } },
        endpointCodex: { driver: "codex", config: { endpoint: { baseUrl: "https://example.test/v1" } } },
      },
    } as unknown as AppConfig;
    const managed = await call(routesFor("managedCodex", cfg), "/api/bots/bot-1/agent-sessions?agent=codex");
    expect(managed.status).toBe(200);
    expect(managed.body.native).toBe(false);
    expect(managed.body.nonNativeReason).toBe("managed");
    expect(managed.body.sessions).toEqual([expect.objectContaining({ agent: "codex", id: CODEX_SESSION })]);

    const endpoint = await call(routesFor("endpointCodex", cfg), "/api/bots/bot-1/agent-sessions?agent=codex");
    expect(endpoint.status).toBe(200);
    expect(endpoint.body.native).toBe(false);
    expect(endpoint.body.nonNativeReason).toBe("custom-endpoint");
    expect(endpoint.body.sessions).toEqual([expect.objectContaining({ agent: "codex", id: CODEX_SESSION })]);
  });

  it("copies an own-login Codex rollout into MausBot's isolated codex-own home when auth.json is shared", async () => {
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "test" } }));
    const handler = routesFor("codex");
    const listed = await call(handler, "/api/bots/bot-1/agent-sessions?agent=codex");
    expect(listed.status).toBe(200);
    expect(listed.body.native).toBe(true);
    const imported = await call(handler, "/api/bots/bot-1/agent-sessions/import", "POST", { agent: "codex", sessionId: CODEX_SESSION });
    expect(imported.status).toBe(201);
    const copied = join(ownCodexAccountHome("codex", dataDir), "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-00-${CODEX_SESSION}.jsonl`);
    expect(existsSync(copied)).toBe(true);
  });

  it("reads the terminal Claude home for managed and custom-endpoint Claude accounts instead of their isolated configDir", async () => {
    const isolated = join(root, "isolated-claude-endpoint");
    mkdirSync(isolated, { recursive: true });
    const cfg = {
      instances: {
        customClaude: { driver: "claudeAgent", config: { configDir: isolated, endpointModels: ["deepseek-chat"] } },
        managedClaude: { driver: "claudeAgent", config: { configDir: isolated, managed: true } },
      },
    } as unknown as AppConfig;
    const expectedReasons: Record<string, string> = { customClaude: "custom-endpoint", managedClaude: "managed" };
    for (const id of ["customClaude", "managedClaude"]) {
      const listed = await call(routesFor(id, cfg), "/api/bots/bot-1/agent-sessions?agent=claude");
      expect(listed.status).toBe(200);
      expect(listed.body.native).toBe(false);
      expect(listed.body.nonNativeReason).toBe(expectedReasons[id]);
      expect(listed.body.sessions).toEqual([expect.objectContaining({ agent: "claude", id: CLAUDE_SESSION, title: "Plan the launch" })]);
    }
  });

  it("runs background indexing on local servers via provider defaultHome and disables it on cloud/hosted homes", async () => {
    let localDiscoveries = 0;
    let cloudDiscoveries = 0;
    const makeBgProvider = (onDiscover: () => void): AgentSessionProvider<null> => ({
      id: "bg-agent",
      displayName: "BG Agent",
      nativeDriverKinds: ["bg"],
      defaultHome: () => root,
      isValidSessionId: (value) => /^[\w-]+$/.test(value),
      normalizeSessionId: (value) => value,
      resolveSource: (ctx) => ({ agent: "bg-agent", home: root, native: ctx.isNative, instanceId: ctx.instanceId }),
      discover: async () => {
        onDiscover();
        return [{ id: "bg-1", updatedAt: 2000, size: 42, sidecarStamp: "", locator: null }];
      },
      readSummary: async () => null,
      readTranscript: async () => ({
        ok: true,
        session: {
          agent: "bg-agent",
          id: "bg-1",
          title: "Background indexed",
          cwd: join(root, "project"),
          model: "bg-1",
          createdAt: 1000,
          messages: [{ at: 1000, role: "user", kind: "text", text: "Background pass payload" }],
          truncated: false,
        },
      }),
    });

    const localBgDir = join(root, "local-bg");
    const cloudBgDir = join(root, "cloud-bg");
    mkdirSync(localBgDir, { recursive: true });
    mkdirSync(cloudBgDir, { recursive: true });

    const localRegistry = new AgentSessionRegistry([makeBgProvider(() => { localDiscoveries += 1; })]);
    const localHandler = createAgentSessionRoutesFor({
      store: { bot: () => null, bots: [], createTask: () => ({} as never), importTranscript: () => {}, patchTask: () => {} } as never,
      cfg: {} as AppConfig,
      dataDir: localBgDir,
      cloudHome: false,
      hosted: false,
      publicBot: (() => ({})) as never,
      wireTask: (() => ({})) as never,
      registry: localRegistry,
      backgroundSync: { startupDelayMs: 5, activeIntervalMs: 60_000, idleIntervalMs: 60_000 },
    });
    openHandlers.push(localHandler);

    const cloudRegistry = new AgentSessionRegistry([makeBgProvider(() => { cloudDiscoveries += 1; })]);
    const cloudHandler = createAgentSessionRoutesFor({
      store: { bot: () => null, bots: [], createTask: () => ({} as never), importTranscript: () => {}, patchTask: () => {} } as never,
      cfg: {} as AppConfig,
      dataDir: cloudBgDir,
      cloudHome: true,
      hosted: false,
      publicBot: (() => ({})) as never,
      wireTask: (() => ({})) as never,
      registry: cloudRegistry,
      backgroundSync: { startupDelayMs: 5, activeIntervalMs: 60_000, idleIntervalMs: 60_000 },
    });
    openHandlers.push(cloudHandler);

    await expect.poll(() => localDiscoveries, { timeout: 2_000 }).toBeGreaterThanOrEqual(1);
    expect(cloudDiscoveries).toBe(0);
    localHandler.close();
    cloudHandler.close();
  });
});
