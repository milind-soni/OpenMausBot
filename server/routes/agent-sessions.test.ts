import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotRecord, TaskRecord } from "../store.ts";
import type { AgentSessionProvider } from "../agent-sessions/provider.ts";
import { createDefaultAgentSessionRegistry } from "../agent-sessions/providers/built-in.ts";
import { AgentSessionSearch } from "../agent-sessions/search-index.ts";
import { PASS } from "./pass.ts";
import { createAgentSessionRoutes, type AgentSessionRouteDeps, type AgentSessionSource } from "./agent-sessions.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const ADMIN = { kind: "loopback", trust: "owner", scopes: ["admin", "client"] };
const CLIENT = { kind: "session", session: { id: "s", email: "person@example.com" }, scopes: ["client"] };
const ADMIN_SESSION = { kind: "session", session: { id: "s", email: "person@example.com" }, scopes: ["admin", "client"] };
const bot = { id: "bot-1", name: "Probe", threadId: "thread-0", modelSelection: { instanceId: "claude", model: "m" } } as unknown as BotRecord;

let root: string;
let configDir: string;
let codexHome: string;
let codexTarget: string;
let project: string;
let taken: Set<string>;
let source: AgentSessionSource | { refusal: string };
let handler: ReturnType<typeof createAgentSessionRoutes>;
let search: AgentSessionSearch | undefined;
let store: Record<"bot" | "createTask" | "importTranscript" | "patchTask" | "deleteTask", ReturnType<typeof vi.fn>>;
let deps: AgentSessionRouteDeps;

const row = (uuid: string, parentUuid: string | null, text: string) =>
  ({ uuid, parentUuid, type: "user", cwd: project, timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: text } });

function seedClaude(): void {
  const folder = join(configDir, "projects", "-fixture-project");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${SESSION}.jsonl`), [
    row("u1", null, "Plan the launch"),
    { uuid: "a1", parentUuid: "u1", type: "assistant", cwd: project, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Here is the plan." }] } },
    { type: "last-prompt", leafUuid: "a1" },
  ].map((line) => JSON.stringify(line)).join("\n"));
}

const at = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

function seedCodex(): void {
  const folder = join(codexHome, "sessions", "2026", "11", "01");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `rollout-2026-11-01T10-00-00-${SESSION}.jsonl`), [
    { timestamp: at(0), type: "session_meta", payload: { id: SESSION, session_id: SESSION, timestamp: at(0), cwd: project } },
    { timestamp: at(0), type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: project } },
    { timestamp: at(1), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Plan the Codex launch" }] } } },
    { timestamp: at(2), type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "pnpm test" }), call_id: "call-1" } },
    { timestamp: at(2), type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "call-1", command: ["/bin/zsh", "-lc", "pnpm test"], aggregated_output: "ok", exit_code: 0, status: "completed" } } },
    { timestamp: at(3), type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "a1", content: [{ type: "Text", text: "The plan is ready." }] } } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  writeFileSync(join(codexHome, "session_index.jsonl"), `${JSON.stringify({ id: SESSION, thread_name: "Plan the Codex launch", updated_at: at(4) })}\n`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-agent-sessions-route-"));
  configDir = join(root, ".claude");
  codexHome = join(root, ".codex");
  codexTarget = join(root, "codex-target");
  project = join(root, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(join(configDir, "projects"), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  taken = new Set();
  source = { agent: "claude", instanceId: "claude", home: configDir, native: true };
  const task = { threadId: "thread-1", title: "Plan the launch", cwd: project, modelSelection: bot.modelSelection } as unknown as TaskRecord;
  store = {
    bot: vi.fn((id: string) => (id === bot.id ? bot : null)),
    createTask: vi.fn(() => task),
    importTranscript: vi.fn(),
    patchTask: vi.fn(),
    deleteTask: vi.fn(),
  };
  deps = {
    store: store as unknown as AgentSessionRouteDeps["store"],
    source: (_bot, agent) => {
      if (agent === undefined || ("agent" in source && source.agent === agent)) return source;
      return agent === "codex"
        ? { agent: "codex", home: codexHome, native: false, nonNativeReason: "cross-agent" }
        : { agent: "claude", home: configDir, native: false, nonNativeReason: "cross-agent" };
    },
    taken: () => taken,
    publicBot: ((record: BotRecord) => ({ id: record.id, threadId: "thread-1" })) as unknown as AgentSessionRouteDeps["publicBot"],
    wireTask: ((record: TaskRecord) => ({ threadId: record.threadId })) as unknown as AgentSessionRouteDeps["wireTask"],
  };
  handler = createAgentSessionRoutes(deps);
});

afterEach(() => {
  search?.close();
  search = undefined;
  rmSync(root, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown, auth: unknown = ADMIN) {
  let status = 0;
  let payload: any;
  const url = new URL(`http://fixture${path}`);
  const out = await handler({
    req: {} as never, res: {} as never, url, path: url.pathname, method,
    auth: auth as never,
    json: ((_res: never, code: number, value: unknown) => { status = code; payload = value; }) as never,
    readBody: async () => body,
  } as never);
  return { out, status, body: payload };
}

function useSearch(): AgentSessionSearch {
  search = new AgentSessionSearch(join(root, "agent-session-search.db"));
  deps = {
    ...deps,
    searchSessions: (agent, home, query, options) => search!.search(agent, home, query, options),
    warmSessionSearch: (agent, home) => search!.warm(agent, home),
  };
  handler = createAgentSessionRoutes(deps);
  return search;
}

describe("GET /api/bots/:id/agent-sessions", () => {
  it("lists the computer's Claude sessions for an admin and refuses someone who is not", async () => {
    seedClaude();
    const listed = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude`);
    expect(listed.status).toBe(200);
    expect(listed.body.sessions).toEqual([expect.objectContaining({ agent: "claude", id: SESSION, title: "Plan the launch", cwd: project })]);
    expect(listed.body.more).toBe(false);
    expect(listed.body.nextCursor).toBeNull();
    expect(listed.body.total).toBe(1);
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude`, undefined, CLIENT)).status).toBe(403);
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude`, undefined, ADMIN_SESSION)).status).toBe(403);
    expect((await call("GET", "/api/bots/missing/agent-sessions?agent=claude")).status).toBe(404);
  });

  it("pages and searches the whole list", async () => {
    const second = "22222222-2222-4222-8222-222222222222";
    const third = "33333333-3333-4333-8333-333333333333";
    const folder = join(configDir, "projects", "-fixture-project");
    mkdirSync(folder, { recursive: true });
    const put = (id: string, text: string, iso: string) => {
      const file = join(folder, `${id}.jsonl`);
      writeFileSync(file, JSON.stringify({ ...row("u1", null, text), timestamp: iso }));
      utimesSync(file, new Date(iso), new Date(iso));
    };
    put(SESSION, "Plan the launch", "2026-11-03T10:00:00Z");
    put(second, "Bravo", "2026-11-02T10:00:00Z");
    put(third, "Charlie", "2026-11-01T10:00:00Z");

    const first = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&limit=1`);
    expect(first.body.sessions.map((session: any) => session.id)).toEqual([SESSION]);
    expect(first.body.more).toBe(true);
    expect(first.body.total).toBe(3);
    const next = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    expect(next.body.sessions.map((session: any) => session.id)).toEqual([second]);
    const searched = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&q=charlie`);
    expect(searched.body.sessions.map((session: any) => session.id)).toEqual([third]);
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&cursor=nonsense`)).status).toBe(400);
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&limit=0`)).status).toBe(400);
  });

  it("searches conversation text through the local index and pages with an fts cursor", async () => {
    const ids = [SESSION, "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
    const folder = join(configDir, "projects", "-fixture-project");
    mkdirSync(folder, { recursive: true });
    ids.forEach((id, index) => {
      const file = join(folder, `${id}.jsonl`);
      const iso = `2026-11-0${index + 1}T10:00:00Z`;
      writeFileSync(file, [
        row("u1", null, `Session ${index + 1}`),
        { uuid: "a1", parentUuid: "u1", type: "assistant", cwd: project, timestamp: iso, message: { role: "assistant", content: [{ type: "text", text: `The body says COMMONBODY ${index + 1}` }] } },
        { type: "last-prompt", leafUuid: "a1" },
      ].map((line) => JSON.stringify(line)).join("\n"));
      utimesSync(file, new Date(iso), new Date(iso));
    });
    useSearch();
    const first = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&q=COMMONBODY&limit=1`);
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(3);
    expect(first.body.sessions[0].snippet).toContain("[COMMONBODY]");
    expect(first.body.nextCursor).toMatch(/^fts:\d+$/);
    const second = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&q=COMMONBODY&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    expect(second.status).toBe(200);
    expect(second.body.sessions[0].id).not.toBe(first.body.sessions[0].id);
    taken.add(first.body.sessions[0].id);
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&q=COMMONBODY`)).body.total).toBe(2);
  });

  it("keeps the metadata search when the index cannot answer, and starts indexing only after the page", async () => {
    seedClaude();
    const warm = vi.fn();
    deps = { ...deps, searchSessions: async () => null, warmSessionSearch: warm };
    handler = createAgentSessionRoutes(deps);
    const found = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&q=launch`);
    expect(found.status).toBe(200);
    expect(found.body.sessions[0].snippet).toBeUndefined();
    await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude`);
    expect(warm).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warm).toHaveBeenCalledWith("claude", configDir);
  });

  it("lists another agent's sessions and refuses a bot with no supported engine", async () => {
    seedClaude();
    const cross = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=codex`);
    expect(cross.status).toBe(200);
    expect(cross.body.sessions).toEqual([]);
    source = { refusal: "Probe doesn't run on Claude Code or Codex." };
    handler = createAgentSessionRoutes(deps);
    const refused = await call("GET", `/api/bots/${bot.id}/agent-sessions`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("doesn't run on Claude Code or Codex");
  });

  it("counts the messages of the sessions it is showing", async () => {
    seedClaude();
    const counts = await call("GET", `/api/bots/${bot.id}/agent-sessions/counts?agent=claude&ids=${SESSION}`);
    expect(counts.status).toBe(200);
    expect(counts.body).toEqual({ counts: { [SESSION]: 2 } });
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions/counts?agent=claude&ids=nope`)).status).toBe(400);
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions/counts?agent=claude&ids=${SESSION}`, undefined, CLIENT)).status).toBe(403);
  });

  it("supports multi-select agent queries, shared folder grouping, multi-agent pagination, and empty cleared selections", async () => {
    seedClaude();
    seedCodex();
    const multi = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude,codex&limit=1`);
    expect(multi.status).toBe(200);
    expect(multi.body.total).toBe(2);
    expect(multi.body.more).toBe(true);
    expect(multi.body.nextCursor).toMatch(/^c:/);
    expect(multi.body.native).toBe(false);
    expect(multi.body.nonNativeReason).toBe("cross-agent");
    expect(multi.body.agentMeta).toEqual({
      claude: { native: true },
      codex: { native: false, nonNativeReason: "cross-agent" },
    });
    expect(multi.body.sessions[0].projectKey).toBe(project);
    expect(multi.body.sessions[0].projectSessions).toBe(2);

    const page2 = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude,codex&limit=1&cursor=${encodeURIComponent(multi.body.nextCursor)}`);
    expect(page2.status).toBe(200);
    expect(page2.body.more).toBe(false);
    expect([multi.body.sessions[0].agent, page2.body.sessions[0].agent].sort()).toEqual(["claude", "codex"]);

    const cleared = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=`);
    expect(cleared.status).toBe(200);
    expect(cleared.body.sessions).toEqual([]);
    expect(cleared.body.total).toBe(0);
    expect(cleared.body.agents.map((entry: any) => entry.id)).toEqual([
      "claude", "codex", "pi", "antigravity", "muse", "deepseek", "grok", "hermes", "opencode", "opencode2", "openclaw",
    ]);

    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude,gemini`)).status).toBe(400);
  });

  it("returns 503 for an FTS continuation cursor when the search index is unavailable", async () => {
    seedClaude();
    deps = { ...deps, searchSessions: async () => null };
    handler = createAgentSessionRoutes(deps);
    expect((await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&q=launch&cursor=fts:250`)).status).toBe(503);
  });
});

describe("POST /api/bots/:id/agent-sessions/import", () => {
  it("imports a Claude session, points the next turn at it and keeps the tool call", async () => {
    seedClaude();
    const folder = join(configDir, "projects", "-fixture-project");
    writeFileSync(join(folder, `${SESSION}.jsonl`), [
      row("u1", null, "Run the tests"),
      { uuid: "a1", parentUuid: "u1", type: "assistant", cwd: project, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "assistant", content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
        { type: "text", text: "Tests pass." },
      ] } },
      { uuid: "u2", parentUuid: "a1", type: "user", cwd: project, timestamp: "2026-11-01T10:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
      { type: "last-prompt", leafUuid: "u2" },
    ].map((line) => JSON.stringify(line)).join("\n"));
    const imported = await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "claude", sessionId: SESSION });
    expect(imported.status).toBe(201);
    expect(store.createTask).toHaveBeenCalledWith(bot.id, "Run the tests", true, undefined, undefined, undefined, undefined, project);
    const [threadId, messages, leaf] = store.importTranscript.mock.calls[0]!;
    expect(threadId).toBe("thread-1");
    expect(messages.map((message: any) => [message.kind, message.role, message.text, message.tool?.name, message.tool?.output])).toEqual([
      ["text", "user", "Run the tests", undefined, undefined],
      ["activity", "bot", undefined, "Bash", "ok"],
      ["text", "bot", "Tests pass.", undefined, undefined],
    ]);
    expect(leaf).toBe(messages.at(-1).id);
    expect(store.patchTask).toHaveBeenCalledWith(bot.id, "thread-1", { importedSession: SESSION, importedSessionAgent: "claude", resumeCursors: { claude: SESSION } });
  });

  it("imports a Codex session, copies its rollout into the bot's Codex home and points the next turn at it", async () => {
    seedCodex();
    source = { agent: "codex", instanceId: "codex", home: codexHome, targetHome: codexTarget, native: true };
    handler = createAgentSessionRoutes(deps);
    const imported = await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "codex", sessionId: SESSION });
    expect(imported.status).toBe(201);
    expect(store.createTask).toHaveBeenCalledWith(bot.id, "Plan the Codex launch", true, undefined, undefined, undefined, undefined, project);
    const [, messages] = store.importTranscript.mock.calls[0]!;
    expect(messages.map((message: any) => [message.kind, message.role, message.text, message.tool?.name, message.tool?.output])).toEqual([
      ["text", "user", "Plan the Codex launch", undefined, undefined],
      ["activity", "bot", undefined, "exec_command", "ok"],
      ["text", "bot", "The plan is ready.", undefined, undefined],
    ]);
    expect(store.patchTask).toHaveBeenCalledWith(bot.id, "thread-1", { importedSession: SESSION, importedSessionAgent: "codex", resumeCursors: { codex: SESSION } });
    const copied = join(codexTarget, "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-00-${SESSION}.jsonl`);
    expect(statSync(copied).size).toBeGreaterThan(0);
    expect(readFileSync(copied, "utf8")).toContain("Plan the Codex launch");
  });

  it("imports a Codex session from the same home without copying it again", async () => {
    seedCodex();
    source = { agent: "codex", instanceId: "codex", home: codexHome, targetHome: codexHome, native: true };
    handler = createAgentSessionRoutes(deps);
    expect((await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "codex", sessionId: SESSION })).status).toBe(201);
    expect(store.patchTask).toHaveBeenCalledWith(bot.id, "thread-1", { importedSession: SESSION, importedSessionAgent: "codex", resumeCursors: { codex: SESSION } });
  });

  it("imports a Pi session natively, staging its file into pi-sessions and recording the staged cursor path", async () => {
    const piHome = join(root, ".pi", "agent");
    const piDataDir = join(root, "pi-data");
    const piFolder = join(piHome, "sessions", "--project--");
    mkdirSync(piFolder, { recursive: true });
    mkdirSync(piDataDir, { recursive: true });
    writeFileSync(join(piFolder, `2026-11-01T10-00-00-000Z_${SESSION}.jsonl`), [
      { type: "session", version: 3, id: SESSION, timestamp: "2026-11-01T10:00:00.000Z", cwd: project },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "user", content: "Stage Pi session" } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Staged." }] } },
    ].map((line) => JSON.stringify(line)).join("\n"));

    source = { agent: "pi", instanceId: "pi", home: piHome, dataDir: piDataDir, native: true };
    handler = createAgentSessionRoutes(deps);
    const imported = await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "pi", sessionId: SESSION });
    expect(imported.status).toBe(201);
    const patchArg = store.patchTask.mock.calls[0]?.[2] as { importedSession: string; importedSessionAgent: string; resumeCursors?: { pi?: string } };
    expect(patchArg.importedSession).toBe(SESSION);
    expect(patchArg.importedSessionAgent).toBe("pi");
    expect(patchArg.resumeCursors?.pi).toContain(join(piDataDir, "pi-sessions"));
    expect(statSync(patchArg.resumeCursors!.pi!).size).toBeGreaterThan(0);
  });

  it("imports another agent's session as a transcript replay", async () => {
    seedCodex();
    source = { agent: "claude", instanceId: "claude", home: configDir, native: true };
    handler = createAgentSessionRoutes(deps);
    const imported = await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "codex", sessionId: SESSION });
    expect(imported.status).toBe(201);
    expect(store.patchTask).toHaveBeenCalledWith(bot.id, "thread-1", { importedSession: SESSION, importedSessionAgent: "codex" });
    expect(store.patchTask.mock.calls[0]![2]).not.toHaveProperty("resumeCursors");
  });

  it("refuses a session another conversation owns, an unknown id, an unsupported agent and a folder that is gone", async () => {
    seedClaude();
    taken.add(SESSION);
    expect((await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "claude", sessionId: SESSION })).status).toBe(409);
    taken.clear();
    expect((await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "claude", sessionId: "22222222-2222-4222-8222-222222222222" })).status).toBe(404);
    expect((await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "claude", sessionId: "not-an-id" })).status).toBe(400);
    expect((await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "gemini", sessionId: SESSION })).status).toBe(400);
    expect((await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, {} as never)).status).toBe(400);
    const folder = join(configDir, "projects", "-fixture-project");
    writeFileSync(join(folder, `${SESSION}.jsonl`), JSON.stringify(row("u1", null, "gone"), (key, value) => key === "cwd" ? join(root, "missing-folder") : value));
    expect((await call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "claude", sessionId: SESSION })).status).toBe(400);
  });

  it("returns PASS for another module's path", async () => {
    expect((await call("GET", "/api/bots/bot-1/tasks")).out).toBe(PASS);
  });

  it("blocks concurrent duplicate imports of the same session and rolls back task creation on transcript write error", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const registry = createDefaultAgentSessionRegistry();
    const slowProvider: AgentSessionProvider<{ path: string }> = {
      id: "custom-slow",
      displayName: "Custom Slow",
      nativeDriverKinds: ["customSlow"],
      isValidSessionId: (id) => /^[a-z0-9:/-]+$/i.test(id),
      normalizeSessionId: (id) => id.trim().toLowerCase(),
      resolveSource: () => ({ agent: "custom-slow", home: root, native: true, instanceId: "custom-slow" }),
      discover: async () => [
        { id: "custom:alpha/1", updatedAt: 2000, size: 100, sidecarStamp: "", locator: { path: "alpha" } },
        { id: "custom:beta/2", updatedAt: 1000, size: 100, sidecarStamp: "", locator: { path: "beta" } },
      ],
      readSummary: async (_home, entry) => ({
        id: entry.id,
        title: `Title ${entry.locator.path}`,
        preview: "Hello",
        previewRole: "user",
        model: "custom-1",
        cwd: project,
        folderName: "project",
        projectKey: project,
        updatedAt: entry.updatedAt,
        createdAt: entry.updatedAt,
      }),
      readTranscript: async (_home, sessionId) => {
        await gate;
        return {
          ok: true,
          session: {
            agent: "custom-slow",
            id: sessionId,
            title: "Slow session",
            cwd: project,
            model: "custom-1",
            createdAt: 1000,
            messages: [{ at: 1000, role: "user", kind: "text", text: "Hello custom" }],
            truncated: false,
          },
        };
      },
    };
    registry.register(slowProvider);

    deps = {
      ...deps,
      registry,
      source: (_bot, agent) => agent === "custom-slow"
        ? { agent: "custom-slow", home: root, native: true, instanceId: "custom-slow" }
        : source,
    };
    handler = createAgentSessionRoutes(deps);

    const page1 = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=custom-slow&limit=1`);
    expect(page1.status).toBe(200);
    expect(page1.body.agents).toEqual([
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
      { id: "custom-slow", label: "Custom Slow" },
    ]);
    expect(page1.body.sessions.map((session: any) => session.id)).toEqual(["custom:alpha/1"]);
    expect(page1.body.nextCursor).toMatch(/^c:/);
    const page2 = await call("GET", `/api/bots/${bot.id}/agent-sessions?agent=custom-slow&limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`);
    expect(page2.status).toBe(200);
    expect(page2.body.sessions.map((session: any) => session.id)).toEqual(["custom:beta/2"]);

    const first = call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "custom-slow", sessionId: "custom:alpha/1" });
    const second = call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "custom-slow", sessionId: "custom:alpha/1" });
    expect((await second).status).toBe(409);
    release();
    expect((await first).status).toBe(201);

    store.importTranscript.mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(call("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "custom-slow", sessionId: "custom:beta/2" })).rejects.toThrow("disk full");
    expect(store.deleteTask).toHaveBeenCalledWith(bot.id, "thread-1");
  });
});
