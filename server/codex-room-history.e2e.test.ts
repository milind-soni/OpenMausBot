// The Codex and ChatGPT apps list saved threads as the person's history. Room turns stay ephemeral, with or without
// warm room-session reuse; a one-to-one chat keeps one saved thread and resumes it.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fake = join(root, "server", "testing", "fake-codex-app-server.ts");
const port = workerPort(19800, 10_000);
const base = `http://127.0.0.1:${port}`;
let home: string;
let callLog: string;
let compactOnFile: string;
let child: ChildProcess;
let stderr = "";

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method, headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() as any };
};

type Call = { pid: number; method: string; params: any };

const calls = (): Call[] => existsSync(callLog)
  ? readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const turnText = (call: Call | undefined): string => (call?.params?.input ?? []).map((item: { text?: string }) => item.text ?? "").join("\n");

async function until(done: () => Promise<boolean>, what: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() <= deadline) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${what} did not happen: ${stderr.slice(-2000)}`);
}

beforeAll(async () => {
  chmodSync(fake, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-codex-room-history-"));
  const dataDir = join(home, ".openmausbot");
  mkdirSync(dataDir);
  callLog = join(home, "codex-calls.jsonl");
  compactOnFile = join(home, "compact-on-next-turn");
  const browser = join(home, "agent-browser");
  writeFileSync(browser, `#!/bin/sh\nprintf '%s\\n' '{"success":true,"data":{"sessions":[]}}'\n`, { mode: 0o755 });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: {
    codex: { driver: "codex", environment: { FAKE_CODEX_MODE: "resume", FAKE_CODEX_USER_AGENT: "codex_cli_rs/0.177.4", FAKE_CODEX_CALL_LOG: callLog, FAKE_CODEX_THREAD_IDS: "distinct", FAKE_CODEX_COMPACT_ON_FILE: compactOnFile }, config: { cli: fake, fullAuto: false } },
  } }));
  child = spawn(process.execPath, [join(root, "server", "index.ts")], {
    cwd: root,
    env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: dataDir, CODEX_HOME: join(home, ".codex"), OMB_PORT: String(port), OMB_ROOM_SESSIONS: "", OMB_AGENT_BROWSER_PATH: browser },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (data) => { stderr += data; });
  await until(async () => {
    if (child.exitCode !== null) throw new Error(`server exited: ${stderr.slice(-2000)}`);
    try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
  }, "server start");
}, 30_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

it("keeps room turns out of Codex's saved history and a one-to-one chat in one saved thread", async () => {
  const created = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model: "fake-model" } })).status).toBe(200);
  const bot = async () => (await api("GET", "/api/bots")).body.bots.find((item: any) => item.id === created.id);
  const replies = (messages: any[]) => messages.filter((message) => message.kind === "text" && message.text === "done from fake codex").length;

  for (const [n, text] of ["first chat message", "second chat message"].entries()) {
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text })).status).toBe(202);
    await until(async () => { const state = await bot(); return !state.busy && replies(state.messages) === n + 1; }, `chat reply ${n + 1}`);
  }
  // One saved thread, which the second message goes on in (from a kept app-server or by thread/resume).
  const chat = calls();
  expect(chat.filter((call) => call.method === "thread/start").map((call) => call.params?.ephemeral)).toEqual([false]);
  const chatThreads = chat.filter((call) => call.method === "turn/start").map((call) => call.params?.threadId);
  expect(chatThreads).toHaveLength(2);
  expect(new Set(chatThreads).size).toBe(1);

  const before = chat.length;
  const { group } = (await api("POST", "/api/groups", {
    name: "Planning room", memberIds: [created.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
  })).body;
  const roomReplies = async () => replies((await api("GET", `/api/threads/${group.threadId}/messages`)).body.messages);
  for (const [n, text] of ["first room message", "second room message"].entries()) {
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId })).status).toBe(202);
    await until(async () => await roomReplies() === n + 1 && !(await bot()).busy, `room reply ${n + 1}`);
  }
  // Every room turn starts a thread Codex never writes down.
  const room = calls().slice(before);
  expect(room.filter((call) => call.method === "thread/resume")).toEqual([]);
  expect(room.filter((call) => call.method === "thread/start").map((call) => call.params?.ephemeral)).toEqual([true, true]);
}, 60_000);

it("reuses a warm ephemeral room session and rebuilds cold or compacted sessions from the whole window", async () => {
  const created = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model: "fake-model" } })).status).toBe(200);
  expect((await api("PATCH", "/api/config", { context: { roomSessions: true } })).status).toBe(200);
  const { group } = (await api("POST", "/api/groups", {
    name: "Warm room", memberIds: [created.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
  })).body;
  let answerCount = 0;
  const send = async (text: string) => {
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId })).status).toBe(202);
    answerCount += 1;
    await until(async () => {
      const messages = (await api("GET", `/api/threads/${group.threadId}/messages`)).body.messages;
      const state = (await api("GET", "/api/bots")).body.bots.find((item: any) => item.id === created.id);
      const replies = messages.filter((message: any) => message.kind === "text" && message.text === "done from fake codex").length;
      return !state.busy && replies === answerCount;
    }, text);
  };

  const beforeWarm = calls().length;
  await send("first warm message ROOM_ONE");
  await send("second warm message ROOM_TWO");
  const warm = calls().slice(beforeWarm);
  expect(warm.filter((call) => call.method === "thread/start").map((call) => call.params?.ephemeral)).toEqual([true]);
  expect(warm.filter((call) => call.method === "thread/resume")).toEqual([]);
  const warmTurns = warm.filter((call) => call.method === "turn/start");
  expect(warmTurns).toHaveLength(2);
  expect(warmTurns[1]!.pid).toBe(warmTurns[0]!.pid);
  expect(warmTurns[1]!.params.threadId).toBe(warmTurns[0]!.params.threadId);
  expect(turnText(warmTurns[1])).toContain("ROOM_TWO");
  expect(turnText(warmTurns[1])).not.toContain("ROOM_ONE");

  const warmPid = warmTurns[0]!.pid;
  process.kill(warmPid, "SIGTERM");
  await until(async () => {
    try { process.kill(warmPid, 0); return false; } catch { return true; }
  }, "warm Codex stop");
  const beforeCold = calls().length;
  await send("cold message ROOM_THREE");
  const cold = calls().slice(beforeCold);
  expect(cold.filter((call) => call.method === "thread/resume")).toEqual([]);
  expect(cold.filter((call) => call.method === "thread/start").map((call) => call.params?.ephemeral)).toEqual([true]);
  const coldTurn = cold.find((call) => call.method === "turn/start")!;
  expect(coldTurn.pid).not.toBe(warmPid);
  for (const marker of ["ROOM_ONE", "ROOM_TWO", "ROOM_THREE"]) expect(turnText(coldTurn)).toContain(marker);

  writeFileSync(compactOnFile, "compact");
  const beforeCompact = calls().length;
  await send("turn that compacts ROOM_FOUR");
  const compacted = calls().slice(beforeCompact);
  expect(compacted.filter((call) => call.method === "thread/start")).toEqual([]);
  expect(compacted.filter((call) => call.method === "thread/resume")).toEqual([]);
  const compactedTurn = compacted.find((call) => call.method === "turn/start")!;
  expect(compactedTurn.params.threadId).toBe(coldTurn.params.threadId);
  expect(turnText(compactedTurn)).toContain("ROOM_FOUR");
  expect(turnText(compactedTurn)).not.toContain("ROOM_ONE");
  rmSync(compactOnFile);

  const afterCompact = calls().length;
  await send("after compaction ROOM_FIVE");
  const rebuilt = calls().slice(afterCompact);
  expect(rebuilt.filter((call) => call.method === "thread/resume")).toEqual([]);
  expect(rebuilt.filter((call) => call.method === "thread/start").map((call) => call.params?.ephemeral)).toEqual([true]);
  const rebuiltTurn = rebuilt.find((call) => call.method === "turn/start")!;
  expect(rebuiltTurn.params.threadId).not.toBe(coldTurn.params.threadId);
  for (const marker of ["ROOM_ONE", "ROOM_TWO", "ROOM_THREE", "ROOM_FOUR", "ROOM_FIVE"]) expect(turnText(rebuiltTurn)).toContain(marker);

  const messages = (await api("GET", `/api/threads/${group.threadId}/messages`)).body.messages;
  expect(messages.filter((message: any) => message.kind === "activity").map((message: any) => message.tool?.name ?? ""))
    .not.toContainEqual(expect.stringContaining("could not reopen"));
}, 90_000);

it("reuses a Codex room for skill updates but starts fresh for profile, rule and team memory changes", async () => {
  const created = (await api("POST", "/api/bots", { section: "Shared" })).body.bot;
  expect((await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model: "fake-model" } })).status).toBe(200);
  expect((await api("PATCH", "/api/config", { context: { roomSessions: true } })).status).toBe(200);
  expect((await api("POST", `/api/bots/${created.id}/skill-template`, { name: "alpha-room-skill", description: "First skill", source: "test", text: "---\nname: alpha-room-skill\ndescription: First skill\n---\n\nFollow alpha-room-skill.\n", enabled: true })).status).toBe(201);
  const { group } = (await api("POST", "/api/groups", {
    name: "Skills room", memberIds: [created.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
  })).body;
  let answerCount = 0;
  const send = async (text: string) => {
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId })).status).toBe(202);
    answerCount += 1;
    await until(async () => {
      const messages = (await api("GET", `/api/threads/${group.threadId}/messages`)).body.messages as Array<{ kind?: string; text?: string }>;
      const state = ((await api("GET", "/api/bots")).body.bots as Array<{ id: string; busy?: boolean }>).find((item) => item.id === created.id);
      const replies = messages.filter((message) => message.kind === "text" && message.text === "done from fake codex").length;
      return !state?.busy && replies === answerCount;
    }, text);
  };

  const before = calls().length;
  await send("first skills message ROOM_SKILL_ALPHA");
  const first = calls().slice(before);
  const firstStart = first.find((call) => call.method === "thread/start")!;
  const firstTurn = first.find((call) => call.method === "turn/start")!;
  expect(firstStart.params.developerInstructions).not.toContain("alpha-room-skill");
  expect(firstTurn.params.additionalContext.skills.value).toContain("alpha-room-skill");
  expect(turnText(firstTurn)).toContain("ROOM_SKILL_ALPHA");

  expect((await api("DELETE", `/api/bots/${created.id}/skills/alpha-room-skill`)).status).toBe(200);
  expect((await api("POST", `/api/bots/${created.id}/skill-template`, { name: "beta-room-skill", description: "Second skill", source: "test", text: "---\nname: beta-room-skill\ndescription: Second skill\n---\n\nFollow beta-room-skill.\n", enabled: true })).status).toBe(201);

  const after = calls().length;
  writeFileSync(compactOnFile, "compact");
  try {
    await send("second skills message ROOM_SKILL_BETA");
  } finally {
    rmSync(compactOnFile);
  }
  const second = calls().slice(after);
  expect(second.filter((call) => call.method === "thread/start")).toEqual([]);
  expect(second.filter((call) => call.method === "thread/resume")).toEqual([]);
  const secondTurn = second.find((call) => call.method === "turn/start")!;
  expect(secondTurn.pid).toBe(firstTurn.pid);
  expect(secondTurn.params.threadId).toBe(firstTurn.params.threadId);
  expect(turnText(secondTurn)).toContain("ROOM_SKILL_BETA");
  expect(turnText(secondTurn)).not.toContain("ROOM_SKILL_ALPHA");
  expect(secondTurn.params.additionalContext.skills).toMatchObject({ kind: "application", value: expect.stringContaining("beta-room-skill") });
  expect(secondTurn.params.additionalContext.skills.value).not.toContain("alpha-room-skill");
  expect(second.some((call) => call.method === "thread/inject_items")).toBe(false);
  await send("rebuild after compaction");
  expect((await api("DELETE", `/api/bots/${created.id}/skills/beta-room-skill`)).status).toBe(200);
  const beforeRemoval = calls().length;
  await send("without skills");
  const removal = calls().slice(beforeRemoval);
  expect(removal.some((call) => call.method === "thread/start")).toBe(false);
  expect(removal.find((call) => call.method === "turn/start")!.params.additionalContext.skills.value).not.toContain("beta-room-skill");

  expect((await api("PATCH", "/api/config", { profile: { aboutMe: "ROOM_NEW_PROFILE" } })).status).toBe(200);
  const beforeProfile = calls().length;
  await send("new profile");
  const profileStart = calls().slice(beforeProfile).find((call) => call.method === "thread/start")!;
  expect(profileStart.params.developerInstructions).toContain("ROOM_NEW_PROFILE");

  expect((await api("PATCH", `/api/bots/${created.id}`, { soul: "ROOM_RULE_V1" })).status).toBe(200);
  await send("apply standing rule");
  expect((await api("PATCH", `/api/bots/${created.id}`, { soul: "ROOM_RULE_V2" })).status).toBe(200);
  const beforeRule = calls().length;
  await send("replace standing rule");
  const ruleStart = calls().slice(beforeRule).find((call) => call.method === "thread/start")!;
  expect(ruleStart.params.developerInstructions).toContain("ROOM_RULE_V2");
  expect(ruleStart.params.developerInstructions).not.toContain("ROOM_RULE_V1");

  const added = await api("POST", "/api/team-memory?section=Shared", { kind: "decision", name: "Colour", detail: "ROOM_FORGOTTEN_COLOUR", key: "project/colour" });
  expect(added.status).toBe(201);
  const [note] = added.body.entries;
  const beforeNote = calls().length;
  await send("use team memory");
  const withNote = calls().slice(beforeNote).find((call) => call.method === "thread/start")!;
  expect(withNote.params.developerInstructions).toContain("ROOM_FORGOTTEN_COLOUR");

  expect((await api("DELETE", `/api/team-memory/${note.id}?section=Shared&revision=${note.revision}`)).status).toBe(200);
  const beforeForget = calls().length;
  await send("after removal");
  const afterForget = calls().slice(beforeForget).find((call) => call.method === "thread/start")!;
  expect(afterForget.params.developerInstructions).not.toContain("ROOM_FORGOTTEN_COLOUR");
}, 90_000);

it("drops saved login metadata when a warm room loses access to a login", async () => {
  expect((await api("PATCH", "/api/config", { features: { browser: true }, context: { roomSessions: true } })).status).toBe(200);
  const created = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model: "fake-model" } })).status).toBe(200);
  const { group } = (await api("POST", "/api/groups", {
    name: "Browser room", memberIds: [created.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
  })).body;
  let count = 0;
  const send = async (text: string) => {
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId })).status).toBe(202);
    count++;
    await until(async () => {
      const messages = (await api("GET", `/api/threads/${group.threadId}/messages`)).body.messages as Array<{ text?: string }>;
      const bots = (await api("GET", "/api/bots")).body.bots as Array<{ id: string; busy?: boolean }>;
      return !bots.find((bot) => bot.id === created.id)?.busy && messages.filter((message) => message.text === "done from fake codex").length === count;
    }, text);
  };
  expect((await api("PATCH", `/api/bots/${created.id}`, { computer: "browser", browser: true })).status).toBe(200);
  const login = await api("POST", "/api/logins", { site: "example.com", username: "room-test-user", password: "fixture-only", bots: [created.id] });
  expect(login.status).toBe(201);
  const beforeLogin = calls().length;
  await send("with saved login");
  expect(calls().slice(beforeLogin).find((call) => call.method === "thread/start")!.params.developerInstructions).toContain("room-test-user");
  await send("same login");
  expect(calls().slice(beforeLogin).filter((call) => call.method === "thread/start")).toHaveLength(1);
  expect((await api("DELETE", `/api/logins/${login.body.login.id}`)).status).toBe(200);
  const beforeWithdrawal = calls().length;
  await send("after login removal");
  const fresh = calls().slice(beforeWithdrawal).find((call) => call.method === "thread/start")!;
  expect(fresh.params.developerInstructions).not.toContain("room-test-user");
}, 90_000);
