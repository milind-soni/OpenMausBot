import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { transcriptPath } from "./drivers/claude-transcript-images.ts";
import { chatgptAccountHome } from "./drivers/codex-account-home.ts";
import { storedThread } from "./testing/registry.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const CROSS_SESSION = "33333333-3333-4333-8333-333333333333";

it("imports a terminal session and continues it there", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-claude-import-api-"));
  const launches = join(scratch, "launches.jsonl");
  const fixture = await launchVerificationServer({
    ...process.env,
    FAKE_CLAUDE_HOME_FILES: "1",
    FAKE_CLAUDE_LAUNCHES: launches,
    FAKE_CLAUDE_TEXT_DUMP: join(scratch, "text-dump.json"),
  });
  const evidence: unknown[] = [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = { status: response.status, body: await response.json() as any };
    evidence.push({ method, path, body, result });
    return result;
  };
  const control = async (args: string[]) => {
    const result = await runControlOmb([...args, "--url", fixture.info.url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  try {
    const claude = join(fixture.info.dataDir, ".claude");
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture-token-not-a-credential", expiresAt: Date.now() + 3_600_000 } }));
    const project = join(fixture.info.dataDir, "terminal-project");
    mkdirSync(project);
    const transcript = transcriptPath(claude, project, SESSION);
    mkdirSync(dirname(transcript), { recursive: true });
    const originalTranscript = [
      { uuid: "u1", parentUuid: null, type: "user", cwd: project, timestamp: "2026-11-30T09:00:00.000Z", sessionId: SESSION, message: { role: "user", content: "Remember the word HERON." } },
      { uuid: "a1", parentUuid: "u1", type: "assistant", cwd: project, timestamp: "2026-11-30T09:00:01.000Z", sessionId: SESSION, message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "echo HERON" } }, { type: "text", text: "I will remember HERON. The passphrase is KINGFISHER." }] } },
      { uuid: "u2", parentUuid: "a1", type: "user", cwd: project, timestamp: "2026-11-30T09:00:02.000Z", sessionId: SESSION, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "HERON" }] } },
      { type: "last-prompt", leafUuid: "u2", sessionId: SESSION },
    ].map((row) => JSON.stringify(row)).join("\n");
    writeFileSync(transcript, originalTranscript);

    const signedIn = async () => ((await api("GET", "/api/instances?fresh=1")).body.instances as any[]).find((instance) => instance.instanceId === "claude")?.snapshot.authenticated;
    await expect.poll(signedIn, { timeout: 20_000 }).toBe(true);
    const instances = (await api("GET", "/api/instances")).body.instances as Array<{ instanceId: string; sessionImportAgent?: string }>;
    expect(instances.find((instance) => instance.instanceId === "claude")?.sessionImportAgent).toBe("claude");
    expect(instances.find((instance) => instance.instanceId === "chatgpt")?.sessionImportAgent).toBe("codex");
    const { bot } = (await api("POST", "/api/bots", { name: "Terminal importer" })).body;

    const listed = await api("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude`);
    expect(listed.status).toBe(200);
    expect(listed.body.sessions.find((session: any) => session.id === SESSION)).toMatchObject({ title: "Remember the word HERON.", cwd: project });

    const searched = await api("GET", `/api/bots/${bot.id}/agent-sessions?agent=claude&q=KINGFISHER`);
    expect(searched.status).toBe(200);
    expect(searched.body.total).toBe(1);
    expect(searched.body.sessions[0]).toMatchObject({ id: SESSION });
    expect(searched.body.sessions[0].snippet).toContain("[KINGFISHER]");

    const imported = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "claude", sessionId: SESSION });
    expect(imported.status).toBe(201);
    expect(imported.body.task.cwd).toBe(project);
    expect(imported.body.bot.threadId).toBe(imported.body.task.threadId);
    const threadId = imported.body.task.threadId as string;
    const shown = (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as Array<{ role: string; kind: string; text?: string; tool?: { name: string; output?: string } }>;
    expect(shown.map((message) => [message.role, message.kind, message.text])).toEqual([
      ["user", "text", "Remember the word HERON."],
      ["bot", "activity", undefined],
      ["bot", "text", "I will remember HERON. The passphrase is KINGFISHER."],
    ]);
    expect(shown[1]?.tool).toMatchObject({ name: "Bash", output: "HERON", ok: true });

    expect((await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "claude", sessionId: SESSION })).status).toBe(409);

    await control(["send", "--bot", bot.id, "--task", threadId, "--text", "Which word was it?"]);
    expect((await control(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "30"])).status).toBe("settled");
    const launched = readFileSync(launches, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; cwd: string; prompt?: unknown });
    const firstTurn = launched.find((entry) => entry.argv.includes("--resume") && entry.argv.includes("--fork-session"));
    expect(firstTurn).toBeTruthy();
    const at = firstTurn!.argv.indexOf("--resume");
    expect(firstTurn!.argv[at + 1]).toBe(SESSION);
    expect(firstTurn!.argv).toContain("--fork-session");
    expect(firstTurn!.argv).not.toContain("--session-id");
    expect(realpathSync(firstTurn!.cwd)).toBe(realpathSync(project));
    expect(readFileSync(transcript, "utf8")).toBe(originalTranscript);

    const afterFork = storedThread(fixture.info.dataDir, bot.id, threadId);
    const forkedId = afterFork?.resumeCursors?.claude as string | undefined;
    expect(forkedId).toBeTruthy();
    expect(forkedId).not.toBe(SESSION);
    const forkedFile = transcriptPath(claude, project, forkedId!);
    const forkedLines = readFileSync(forkedFile, "utf8").split("\n").filter(Boolean);
    expect(() => forkedLines.forEach((line) => JSON.parse(line))).not.toThrow();

    await control(["send", "--bot", bot.id, "--task", threadId, "--text", "Say it once more."]);
    expect((await control(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "30"])).status).toBe("settled");
    const afterSecond = storedThread(fixture.info.dataDir, bot.id, threadId);
    expect(afterSecond?.resumeCursors?.claude).toBe(forkedId);
    const secondDump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { prompt: unknown };
    expect(JSON.stringify(secondDump.prompt)).not.toContain("Remember the word HERON.");
  } finally {
    const evidencePath = `${fixture.info.logPath}.agent-session-import.json`;
    writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, evidence }, null, 2));
    console.info(JSON.stringify({ evidencePath, logPath: fixture.info.logPath }));
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);

it("imports a Codex session from the terminal's home into the bot's Codex home", async () => {
  const fixture = await launchVerificationServer({ ...process.env });
  const evidence: unknown[] = [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = { status: response.status, body: await response.json() as any };
    evidence.push({ method, path, body, result });
    return result;
  };
  try {
    const codex = join(fixture.info.dataDir, ".codex");
    const project = join(fixture.info.dataDir, "codex-project");
    mkdirSync(project);
    const folder = join(codex, "sessions", "2026", "11", "30");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `rollout-2026-11-30T09-00-00-${SESSION}.jsonl`);
    writeFileSync(file, [
      { timestamp: "2026-11-30T09:00:00.000Z", type: "session_meta", payload: { id: SESSION, session_id: SESSION, timestamp: "2026-11-30T09:00:00.000Z", cwd: project } },
      { timestamp: "2026-11-30T09:00:00.000Z", type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: project } },
      { timestamp: "2026-11-30T09:00:01.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Remember the word HERON." }] } } },
      { timestamp: "2026-11-30T09:00:01.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "echo HERON" }), call_id: "call-1" } },
      { timestamp: "2026-11-30T09:00:01.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "call-1", command: ["/bin/zsh", "-lc", "echo HERON"], aggregated_output: "HERON", exit_code: 0, status: "completed" } } },
      { timestamp: "2026-11-30T09:00:02.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "a1", content: [{ type: "Text", text: "I will remember HERON. The passphrase is KINGFISHER." }] } } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    writeFileSync(join(codex, "session_index.jsonl"), `${JSON.stringify({ id: SESSION, thread_name: "Remember HERON", updated_at: "2026-11-30T09:00:02.000Z" })}\n`);

    const created = await api("POST", "/api/bots", { name: "Codex importer", modelSelection: { instanceId: "chatgpt", model: "gpt-5.1-codex" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    expect(bot.modelSelection).toMatchObject({ instanceId: "chatgpt" });

    const listed = await api("GET", `/api/bots/${bot.id}/agent-sessions?agent=codex`);
    expect(listed.status).toBe(200);
    expect(listed.body.sessions.find((session: any) => session.id === SESSION)).toMatchObject({ agent: "codex", title: "Remember HERON", cwd: project });

    const imported = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "codex", sessionId: SESSION });
    expect(imported.status).toBe(201);
    expect(imported.body.task.cwd).toBe(project);
    const threadId = imported.body.task.threadId as string;
    const shown = (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as Array<{ role: string; kind: string; text?: string; tool?: { name: string; output?: string } }>;
    expect(shown.map((message) => [message.role, message.kind, message.text])).toEqual([
      ["user", "text", "Remember the word HERON."],
      ["bot", "activity", undefined],
      ["bot", "text", "I will remember HERON. The passphrase is KINGFISHER."],
    ]);
    expect(shown[1]?.tool).toMatchObject({ name: "exec_command", output: "HERON", ok: true });

    const copied = join(chatgptAccountHome("chatgpt", fixture.info.dataDir), "sessions", "2026", "11", "30", `rollout-2026-11-30T09-00-00-${SESSION}.jsonl`);
    expect(existsSync(copied)).toBe(true);
    expect(readFileSync(copied, "utf8")).toContain("Remember the word HERON.");
    expect(storedThread(fixture.info.dataDir, bot.id, threadId)?.resumeCursors?.chatgpt).toBe(SESSION);

    expect((await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "codex", sessionId: SESSION })).status).toBe(409);
  } finally {
    const evidencePath = `${fixture.info.logPath}.agent-session-import-codex.json`;
    writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, evidence }, null, 2));
    console.info(JSON.stringify({ evidencePath, logPath: fixture.info.logPath }));
    await fixture.close();
  }
}, 90_000);

it("resumes an imported Codex thread on its next turn", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-codex-import-"));
  const dumpPath = join(scratch, "codex-dump.json");
  const fixture = await launchVerificationServer({
    ...process.env, FAKE_CODEX_MODE: "resume", FAKE_CODEX_DUMP: dumpPath, FAKE_CODEX_DUMP_TURNS_ONLY: "1",
  }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
  const evidence: unknown[] = [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = { status: response.status, body: await response.json() as any };
    evidence.push({ method, path, body, result });
    return result;
  };
  const control = async (args: string[]) => {
    const result = await runControlOmb([...args, "--url", fixture.info.url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  try {
    const codex = join(fixture.info.dataDir, ".codex");
    const project = join(fixture.info.dataDir, "codex-project");
    mkdirSync(project);
    const folder = join(codex, "sessions", "2026", "11", "30");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `rollout-2026-11-30T09-00-00-${SESSION}.jsonl`), [
      { timestamp: "2026-11-30T09:00:00.000Z", type: "session_meta", payload: { id: SESSION, cwd: project, timestamp: "2026-11-30T09:00:00.000Z" } },
      { timestamp: "2026-11-30T09:00:00.000Z", type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: project } },
      { timestamp: "2026-11-30T09:00:01.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Remember the word HERON." }] } } },
      { timestamp: "2026-11-30T09:00:02.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "a1", content: [{ type: "Text", text: "I will remember HERON." }] } } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    writeFileSync(join(codex, "session_index.jsonl"), `${JSON.stringify({ id: SESSION, thread_name: "Remember HERON", updated_at: "2026-11-30T09:00:02.000Z" })}\n`);

    const created = await api("POST", "/api/bots", { name: "Codex resumer", modelSelection: { instanceId: "codex", model: "gpt-5.1-codex" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const imported = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "codex", sessionId: SESSION });
    expect(imported.status).toBe(201);
    const threadId = imported.body.task.threadId as string;

    await control(["send", "--bot", bot.id, "--task", threadId, "--text", "Which word was it?"]);
    expect((await control(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "30"])).status).toBe("settled");
    const dump = JSON.parse(readFileSync(dumpPath, "utf8")) as { calls: Array<{ method: string; params?: { threadId?: string } }> };
    expect(dump.calls.find((call) => call.method === "thread/resume")?.params?.threadId).toBe(SESSION);
  } finally {
    const evidencePath = `${fixture.info.logPath}.agent-session-import-codex-resume.json`;
    writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, evidence }, null, 2));
    console.info(JSON.stringify({ evidencePath, logPath: fixture.info.logPath }));
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);

it("imports a Codex session into a Claude bot and replays it on the next turn", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-cross-import-api-"));
  const fixture = await launchVerificationServer({
    ...process.env,
    FAKE_CLAUDE_HOME_FILES: "1",
    FAKE_CLAUDE_TEXT_DUMP: join(scratch, "text-dump.json"),
  });
  const evidence: unknown[] = [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = { status: response.status, body: await response.json() as any };
    evidence.push({ method, path, body, result });
    return result;
  };
  const control = async (args: string[]) => {
    const result = await runControlOmb([...args, "--url", fixture.info.url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  try {
    const claude = join(fixture.info.dataDir, ".claude");
    mkdirSync(claude, { recursive: true });
    writeFileSync(join(claude, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture-token-not-a-credential", expiresAt: Date.now() + 3_600_000 } }));
    const project = join(fixture.info.dataDir, "cross-project");
    mkdirSync(project);
    const codex = join(fixture.info.dataDir, ".codex");
    const folder = join(codex, "sessions", "2026", "11", "30");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `rollout-2026-11-30T09-00-00-${CROSS_SESSION}.jsonl`), [
      { timestamp: "2026-11-30T09:00:00.000Z", type: "session_meta", payload: { id: CROSS_SESSION, cwd: project, timestamp: "2026-11-30T09:00:00.000Z" } },
      { timestamp: "2026-11-30T09:00:00.000Z", type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: project } },
      { timestamp: "2026-11-30T09:00:01.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Remember the word HERON." }] } } },
      { timestamp: "2026-11-30T09:00:02.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "a1", content: [{ type: "Text", text: "The passphrase is KINGFISHER." }] } } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    writeFileSync(join(codex, "session_index.jsonl"), `${JSON.stringify({ id: CROSS_SESSION, thread_name: "Cross-agent history", updated_at: "2026-11-30T09:00:02.000Z" })}\n`);

    const signedIn = async () => ((await api("GET", "/api/instances?fresh=1")).body.instances as any[]).find((instance) => instance.instanceId === "claude")?.snapshot.authenticated;
    await expect.poll(signedIn, { timeout: 20_000 }).toBe(true);
    const { bot } = (await api("POST", "/api/bots", { name: "Cross importer" })).body;

    const imported = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "codex", sessionId: CROSS_SESSION });
    expect(imported.status).toBe(201);
    const threadId = imported.body.task.threadId as string;
    const shown = (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as Array<{ role: string; kind: string; text?: string }>;
    expect(shown.map((message) => [message.role, message.kind, message.text])).toEqual([
      ["user", "text", "Remember the word HERON."],
      ["bot", "text", "The passphrase is KINGFISHER."],
    ]);

    await control(["send", "--bot", bot.id, "--task", threadId, "--text", "Which word was it?"]);
    expect((await control(["wait", "--bot", bot.id, "--task", threadId, "--timeout", "30"])).status).toBe("settled");
    const dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { argv: string[]; prompt: unknown };
    expect(dump.argv).not.toContain("--resume");
    expect(JSON.stringify(dump.prompt)).toContain("Remember the word HERON.");
    expect(JSON.stringify(dump.prompt)).toContain("The passphrase is KINGFISHER.");
  } finally {
    const evidencePath = `${fixture.info.logPath}.agent-session-import-cross-agent.json`;
    writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, evidence }, null, 2));
    console.info(JSON.stringify({ evidencePath, logPath: fixture.info.logPath }));
    await fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);

it("lists, searches, and imports Pi, DeepSeek Harness, Hermes, OpenCode 2, and OpenClaw sessions in an isolated fixture", async () => {
  const fixture = await launchVerificationServer({ ...process.env });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    const home = fixture.info.dataDir;
    const project = join(home, "multi-agent-project");
    mkdirSync(project, { recursive: true });

    // Seed Pi session under fixture HOME/.pi/agent/sessions.
    const piDir = join(home, ".pi", "agent", "sessions", "--multi--");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, `2026-11-30T09-00-00-000Z_${SESSION}.jsonl`), [
      { type: "session", version: 3, id: SESSION, timestamp: "2026-11-30T09:00:00.000Z", cwd: project },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-11-30T09:00:01.000Z", message: { role: "user", content: "Pi prompt for PELICAN." } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-30T09:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Pi remembered PELICAN." }] } },
    ].map((r) => JSON.stringify(r)).join("\n"));

    // Seed multi-frame DeepSeek Harness zstd session under fixture HOME/.dsh/sessions.
    const dshDir = join(home, ".dsh", "sessions", "ws-fixture", "dsh-fixture-1");
    mkdirSync(dshDir, { recursive: true });
    writeFileSync(join(dshDir, "session.v4.jsonl.zstd"), Buffer.concat([
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "session", id: "dsh-fixture-1", cwd: project, createdAt: "2026-11-30T09:01:00.000Z" })}\n`)),
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "user/message", time: "2026-11-30T09:01:01.000Z", data: { content: "DeepSeek prompt for PELICAN." } })}\n`)),
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "assistant/message", time: "2026-11-30T09:01:02.000Z", data: { message: { content: "DeepSeek remembered PELICAN." } } })}\n`)),
    ]));

    // Seed Hermes SQLite session under fixture HOME/.hermes/state.db.
    const hermesDir = join(home, ".hermes");
    mkdirSync(hermesDir, { recursive: true });
    const hermesDb = new DatabaseSync(join(hermesDir, "state.db"));
    hermesDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL NOT NULL, source TEXT NOT NULL DEFAULT 'cli', cwd TEXT, title TEXT, model TEXT, last_activity_at REAL, hidden INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0);
    `);
    hermesDb.prepare("INSERT INTO sessions VALUES ('hermes-fixture-1', NULL, 1796029250, 'cli', ?, 'Hermes PELICAN session', 'openrouter:qwen', 1796029260, 0, 0)").run(project);
    hermesDb.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('hermes-fixture-1', 'user', 'Hermes prompt for PELICAN.', 1796029251)").run();
    hermesDb.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('hermes-fixture-1', 'assistant', 'Hermes remembered PELICAN.', 1796029252)").run();
    hermesDb.close();

    // Seed OpenCode 2 (V2 + 2.4 session_part) SQLite session under fixture XDG_DATA_HOME/opencode/opencode.db.
    const ocDir = join(home, ".local", "share", "opencode");
    mkdirSync(ocDir, { recursive: true });
    const ocId = "ses_FixtureBase62Case99";
    const ocDb = new DatabaseSync(join(ocDir, "opencode.db"));
    ocDb.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    ocDb.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, ?, ?)").run(ocId, project, "OpenCode 2 PELICAN session", 1796029300000, 1796029310000);
    ocDb.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("m1", ocId, "user", 1, 1796029301000, 1796029301000, JSON.stringify({ text: "OpenCode 2 prompt for PELICAN." }));
    ocDb.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("m2", ocId, "assistant", 2, 1796029302000, 1796029302000, JSON.stringify({ content: [] }));
    ocDb.prepare("INSERT INTO session_part VALUES (?, ?, 0, 'text', 1796029303000, 1796029303000, ?)").run("m2", ocId, JSON.stringify({ type: "text", text: "OpenCode 2 remembered PELICAN." }));
    ocDb.close();

    // Seed OpenClaw session under fixture HOME/.openclaw/agents/main/sessions.
    const openclawSession = "22222222-2222-4222-8222-222222222222";
    const openclawDir = join(home, ".openclaw", "agents", "main", "sessions");
    mkdirSync(openclawDir, { recursive: true });
    writeFileSync(join(openclawDir, `${openclawSession}.jsonl`), [
      { type: "session", version: 3, id: openclawSession, cwd: project, timestamp: "2026-11-30T09:05:00.000Z" },
      { type: "message", id: "cu1", parentId: null, timestamp: "2026-11-30T09:05:01.000Z", message: { role: "user", content: "OpenClaw prompt for PELICAN." } },
      { type: "message", id: "ca1", parentId: "cu1", timestamp: "2026-11-30T09:05:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "OpenClaw remembered PELICAN." }] } },
    ].map((r) => JSON.stringify(r)).join("\n"));

    const { bot } = (await api("POST", "/api/bots", { name: "Multi-agent importer" })).body;

    const combined = await api("GET", `/api/bots/${bot.id}/agent-sessions?agent=pi,deepseek,hermes,opencode2,openclaw&q=PELICAN`);
    expect(combined.status).toBe(200);
    expect(combined.body.total).toBe(5);
    expect(combined.body.agents.map((a: any) => a.id)).toEqual([
      "claude", "codex", "pi", "antigravity", "muse", "deepseek", "grok", "hermes", "opencode", "opencode2", "openclaw",
    ]);

    const importedDsh = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "deepseek", sessionId: "dsh-fixture-1" });
    expect(importedDsh.status).toBe(201);
    const dshMessages = (await api("GET", `/api/threads/${importedDsh.body.task.threadId}/messages?limit=20`)).body.messages;
    expect(dshMessages.map((m: any) => [m.role, m.kind, m.text])).toEqual([
      ["user", "text", "DeepSeek prompt for PELICAN."],
      ["bot", "text", "DeepSeek remembered PELICAN."],
    ]);
    expect((await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "deepseek", sessionId: "dsh-fixture-1" })).status).toBe(409);

    const importedHermes = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "hermes", sessionId: "hermes-fixture-1" });
    expect(importedHermes.status).toBe(201);
    const hermesMessages = (await api("GET", `/api/threads/${importedHermes.body.task.threadId}/messages?limit=20`)).body.messages;
    expect(hermesMessages.map((m: any) => [m.role, m.kind, m.text])).toEqual([
      ["user", "text", "Hermes prompt for PELICAN."],
      ["bot", "text", "Hermes remembered PELICAN."],
    ]);

    const importedOc2 = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "opencode2", sessionId: ocId });
    expect(importedOc2.status).toBe(201);
    const ocMessages = (await api("GET", `/api/threads/${importedOc2.body.task.threadId}/messages?limit=20`)).body.messages;
    expect(ocMessages.map((m: any) => [m.role, m.kind, m.text])).toEqual([
      ["user", "text", "OpenCode 2 prompt for PELICAN."],
      ["bot", "text", "OpenCode 2 remembered PELICAN."],
    ]);

    const importedClaw = await api("POST", `/api/bots/${bot.id}/agent-sessions/import`, { agent: "openclaw", sessionId: openclawSession });
    expect(importedClaw.status).toBe(201);
    const clawMessages = (await api("GET", `/api/threads/${importedClaw.body.task.threadId}/messages?limit=20`)).body.messages;
    expect(clawMessages.map((m: any) => [m.role, m.kind, m.text])).toEqual([
      ["user", "text", "OpenClaw prompt for PELICAN."],
      ["bot", "text", "OpenClaw remembered PELICAN."],
    ]);
  } finally {
    await fixture.close();
  }
}, 90_000);
