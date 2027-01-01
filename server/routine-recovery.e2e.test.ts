// Unattended routine runs that recover by themselves: the real server and Claude driver, with the fake engine's mode
// read from a file at each launch, the stall watchdog's twenty minutes brought forward by a marker file, and a run's
// automatic second start a second away instead of 15 (server/testing/retry-clock-hooks.mjs).
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const STALLED = "No activity for 20 minutes — the routine was stopped";
const SIGN_IN = "This bot's AI is signed out. Sign in again in Settings → AI.";
const ROUTINE_HEADER = '[Routine "Inbox brief" — do this now:]';
const DEAD_TOOL_SERVER = "MCP server could not start; check its command and installation";

let fixture: VerificationServer | undefined;
let restarted: ChildProcess | undefined;
let events: SseRecorder | undefined;
afterEach(async () => {
  events?.close();
  await waitForExit(restarted, { signal: "SIGTERM" });
  await fixture?.close();
  fixture = restarted = events = undefined;
});

const RETRY_CLOCK = { OMB_TEST_RETRY_CLOCK: "1" };

async function server(env: NodeJS.ProcessEnv = {}, providers: "codex"[] = []) {
  fixture = await launchVerificationServer({ ...process.env, ...RETRY_CLOCK, ...env }, undefined, undefined, undefined, undefined, undefined, providers);
  const { url, dataDir, logPath } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
    return value;
  };
  const dump = join(dataDir, "claude-turn.json");
  /** `signedOutBot`: the one bot the engine refuses, whatever its mode for the others. */
  const engine = (mode: string, extra: Record<string, string> = {}, signedOutBot?: string) =>
    writeFileSync(join(dataDir, "engine.json"), JSON.stringify({ env: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_DUMP: dump, ...extra }, signedOutBot }));
  const wrapper = join(dataDir, "claude-scripted.mjs");
  writeFileSync(wrapper, [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    'import { basename } from "node:path";',
    `const { env, signedOutBot } = JSON.parse(readFileSync(${JSON.stringify(join(dataDir, "engine.json"))}, "utf8"));`,
    'Object.assign(process.env, env, basename(process.cwd()) === signedOutBot ? { FAKE_CLAUDE_MODE: "not-logged-in" } : {});',
    `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href)});`,
  ].join("\n"), { mode: 0o700 });
  engine("happy");
  await api("PATCH", "/api/instances/claude", { cli: wrapper });
  // Chief first makes the starter its team's Chief, which answers a teammate's failed run with a Problems to look at turn of
  // its own on the same engine. Stepped down, what these runs tell the owner is theirs alone.
  const starter = (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.chiefOfStaff);
  await api("PATCH", `/api/bots/${starter.id}`, { chiefOfStaff: false });
  const bot = (await runControlOmb(["new-bot", "--name", "Inbox bot", "--url", url]) as any).bot;
  events = await openSse(`${url}/api/events`, { origin: url });
  const routine = async (name = "Inbox brief") => (await api("POST", "/api/routines", {
    name, prompt: "Summarise my inbox.", botId: bot.id, enabled: false, schedule: { type: "cron", expression: "0 7 * * *", timeZone: "Europe/London" },
  })).routine;
  const runs = async () => {
    try { return (await api("GET", "/api/routines")).runs as any[]; } catch { return []; }
  };
  const run = async (id: string) => (await runs()).find((candidate) => candidate.id === id);
  const runNow = async (routineId: string) => (await api("POST", `/api/routines/${routineId}/run`)).run;
  const notified = () => events!.frames.filter((frame) => frame.kind === "notify").map((frame) => frame.notification as { kind: string; title: string; body: string });
  /** The engine has the turn, so the stall marker can find it watched; with `text`, the turn whose prompt says it. */
  const engineHas = (text = "Summarise my inbox.") => expect.poll(() => {
    try { return JSON.stringify(JSON.parse(readFileSync(dump, "utf8")).prompt).includes(text); } catch { return false; }
  }, { timeout: hostTimeout(30_000) }).toBe(true);
  /** The server has read the engine's announcement of its `turns`th turn in this thread: a hanging turn sends nothing
   * after it, and a frame read once the stall marker exists starts that turn's stall window over. */
  const engineAnnounced = (threadId: string, turns: number) => expect.poll(() => {
    try {
      return readFileSync(join(dataDir, "native", `${threadId}.ndjson`), "utf8").split("\n")
        .filter((line) => line.includes('"dir":"in"') && line.includes('"subtype":"init"')).length;
    } catch { return 0; }
  }, { timeout: hostTimeout(30_000) }).toBeGreaterThanOrEqual(turns);
  const prompts = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[])
    .filter((message) => message.role === "user").map((message) => String(message.text ?? ""));
  return { url, dataDir, logPath, api, starter, bot, engine, dump, engineHas, engineAnnounced, routine, runs, run, runNow, notified, prompts };
}

it("never starts a routine again that the turn watchdog stopped as stalled: it fails at once, and its owner hears once", async () => {
  const s = await server({ OMB_TEST_STALL_CLOCK: "1" });
  s.engine("hang");
  const { id } = await s.runNow((await s.routine()).id);
  await s.engineHas();
  const { threadId } = await s.run(id);
  // The marker stalls only the turns already watched, and quiet, when it is written.
  await s.engineAnnounced(threadId, 1);
  writeFileSync(join(s.dataDir, "stall-turns"), "");

  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(30_000) }).toBe("failed");
  const failed = await s.run(id);
  expect(failed).toMatchObject({ error: STALLED });
  expect(failed.retried).toBeUndefined();
  await expect.poll(() => s.notified().filter((notification) => notification.kind === "routine-failed"), { timeout: hostTimeout(15_000) })
    .toEqual([expect.objectContaining({ title: "Inbox bot's routine failed", body: `Inbox brief: ${STALLED}` })]);
  expect((await s.prompts(threadId)).filter((text) => text.includes(ROUTINE_HEADER))).toHaveLength(1);
}, hostTimeout(120_000));

it("starts a routine that crashed again once, and it completes in the same conversation", async () => {
  const s = await server();
  s.engine("exit-early");
  const { id } = await s.runNow((await s.routine()).id);
  await expect.poll(async () => (await s.run(id))?.retried, { timeout: hostTimeout(30_000) }).toBe("failed");
  const { threadId } = await s.run(id);
  expect(await s.run(id)).toMatchObject({ status: "queued" });
  s.engine("happy");

  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(60_000) }).toBe("completed");
  expect(await s.run(id)).toMatchObject({ retried: "failed", threadId });
  const second = JSON.stringify(JSON.parse(readFileSync(s.dump, "utf8")).prompt);
  expect(second).toContain("this run's first start failed before it finished");
  expect(second).toContain("The routine's instructions are in the message above and are not repeated here.");
  // The crashed start left no session to resume, so the conversation is replayed: the instructions arrive once, not twice.
  expect(second.split("Summarise my inbox.")).toHaveLength(2);
  expect((await s.prompts(threadId)).filter((text) => text.includes(ROUTINE_HEADER))).toHaveLength(1);
  expect(s.notified().filter((notification) => notification.kind === "routine-failed")).toEqual([]);
}, hostTimeout(120_000));

it("fails a routine that crashes again on its retry, says so, and never retries it a second time", async () => {
  const s = await server();
  s.engine("exit-early");
  const { id } = await s.runNow((await s.routine()).id);
  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(90_000) }).toBe("failed");
  const failed = await s.run(id);
  expect(failed).toMatchObject({ retried: "failed", error: expect.stringMatching(/^Failed after one automatic retry: /) });
  await expect.poll(() => s.notified().filter((notification) => notification.kind === "routine-failed"), { timeout: hostTimeout(15_000) })
    .toEqual([expect.objectContaining({ title: "Inbox bot's routine failed", body: `Inbox brief: ${failed.error}` })]);
  expect((await s.prompts(failed.threadId)).filter((text) => text.includes(ROUTINE_HEADER))).toHaveLength(1);
  expect(await s.runs()).toHaveLength(1);
}, hostTimeout(150_000));

it("starts a routine whose tool server is dead once, not twice: one request to the AI, and the run row says why it failed", async () => {
  const s = await server();
  const requests = join(s.dataDir, "claude-requests.ndjson");
  const sent = () => { try { return readFileSync(requests, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  s.engine("api-error", { FAKE_CLAUDE_API_ERROR: DEAD_TOOL_SERVER, FAKE_CLAUDE_PROMPTS: requests });
  const { id } = await s.runNow((await s.routine()).id);
  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(30_000) }).toBe("failed");
  const failed = await s.run(id);
  expect(failed.error).toContain(DEAD_TOOL_SERVER);
  expect(failed.retried).toBeUndefined();
  // Well past the second a second start would have waited under the retry clock.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  expect(await s.run(id)).toMatchObject({ status: "failed" });
  expect(sent()).toBe(1);
  expect((await s.prompts(failed.threadId)).filter((text) => text.includes(ROUTINE_HEADER))).toHaveLength(1);

  s.engine("api-error", { FAKE_CLAUDE_PROMPTS: requests });
  const passing = await s.runNow((await s.routine("Calendar check")).id);
  await expect.poll(async () => (await s.run(passing.id))?.status, { timeout: hostTimeout(90_000) }).toBe("failed");
  expect(await s.run(passing.id)).toMatchObject({ retried: "provider" });
  expect(sent()).toBe(3);
}, hostTimeout(180_000));

it("picks a run that a restart cut off up again once on the next start, and never runs it twice", async () => {
  const s = await server();
  // Exiting slowly, as taskkill does on Windows, the engine ends its turn while the server is still shutting down.
  s.engine("hang", { FAKE_CLAUDE_EXIT_DELAY_MS: "1500" });
  const { id } = await s.runNow((await s.routine()).id);
  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(15_000) }).toBe("running");
  const { threadId } = await s.run(id);

  await waitForExit(fixture!.child, { signal: "SIGTERM" });
  expect(JSON.parse(readFileSync(join(s.dataDir, "routines.json"), "utf8")).runs).toMatchObject([{ id, status: "running" }]);
  s.engine("happy");
  const log = openSync(s.logPath, "a", 0o600);
  const env = verificationServerEnvironment(RETRY_CLOCK, s.dataDir, Number(new URL(s.url).port));
  restarted = spawn(process.execPath, verificationServerArgs(env), { cwd: process.cwd(), env, stdio: ["ignore", log, log] });
  closeSync(log);

  await expect.poll(async () => (await s.run(id))?.retried, { timeout: hostTimeout(20_000) }).toBe("restarted");
  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(60_000) }).toBe("completed");
  expect(await s.runs()).toMatchObject([{ id, threadId, retried: "restarted", status: "completed" }]);
  expect(JSON.stringify(JSON.parse(readFileSync(s.dump, "utf8")).prompt)).toContain("this run's first start was cut off when OpenMausBot restarted");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const sent = await s.prompts(threadId);
  expect(sent.filter((text) => text.includes(ROUTINE_HEADER))).toHaveLength(1);
  expect(sent.join("\n")).not.toContain("restarted while your previous turn here was running");
  expect(await s.runs()).toHaveLength(1);
  // The cut turn's own job is closed, so nothing can take it up again beside the second start.
  const roots = readHandoffs(s.dataDir).filter((node) => node.threadId === threadId && !node.parentId);
  expect(roots.map((node) => node.status)).toEqual(["cancelled", "completed"]);
}, hostTimeout(120_000));

it("keeps an ACP engine's run that a graceful shutdown cut off, and starts it once more on the next start", async () => {
  fixture = await launchVerificationServer(RETRY_CLOCK, undefined, undefined, undefined, undefined, undefined, ["cline"]);
  const { url, dataDir, logPath } = fixture.info;
  const configPath = join(dataDir, "config.json");
  const acpMode = (mode: string) => {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.cline.environment.FAKE_ACP_MODE = mode;
    writeFileSync(configPath, JSON.stringify(config));
  };
  const restart = async () => {
    const env = verificationServerEnvironment(RETRY_CLOCK, dataDir, Number(new URL(url).port));
    const log = openSync(logPath, "a", 0o600);
    restarted = spawn(process.execPath, verificationServerArgs(env), { cwd: process.cwd(), env, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(async () => { try { return (await fetch(`${url}/api/health`)).ok; } catch { return false; } }, { timeout: hostTimeout(30_000) }).toBe(true);
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown) => (await fetch(url + path, {
    method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).json() as Promise<any>;
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  acpMode("hang");
  await restart();
  const { bot } = await cli("new-bot", "--name", "Inbox bot");
  await cli("set-model", "--bot", bot.id, "--instance", "cline", "--model", "cline-default");
  const { routine } = await api("POST", "/api/routines", { name: "Inbox brief", prompt: "Summarise my inbox.", botId: bot.id, enabled: false,
    schedule: { type: "cron", expression: "0 7 * * *", timeZone: "Europe/London" } });
  const { run } = await api("POST", `/api/routines/${routine.id}/run`);
  const read = async () => ((await api("GET", "/api/routines").catch(() => ({ runs: [] }))).runs as any[]).find((candidate) => candidate.id === run.id);
  await expect.poll(async () => (await read())?.status, { timeout: hostTimeout(15_000) }).toBe("running");
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  await waitForExit(restarted, { signal: "SIGTERM" });
  expect(JSON.parse(readFileSync(join(dataDir, "routines.json"), "utf8")).runs).toMatchObject([{ id: run.id, status: "running" }]);
  acpMode("happy");
  await restart();
  await expect.poll(async () => (await read())?.status, { timeout: hostTimeout(60_000) }).toBe("completed");
  expect(await read()).toMatchObject({ retried: "restarted" });
}, hostTimeout(120_000));

it("waits for the conversation it joins to be free instead of failing, then runs there", async () => {
  const s = await server();
  s.engine("hang", { FAKE_CLAUDE_RELEASE: join(s.dataDir, "release") });
  await runControlOmb(["send", "--bot", s.bot.id, "--task", s.bot.activeTaskId, "--text", "Draft the weekly update.", "--url", s.url]);
  await expect.poll(async () => (await s.api("GET", "/api/bots")).bots.find((bot: any) => bot.id === s.bot.id)?.busy, { timeout: hostTimeout(15_000) }).toBe(true);

  const { routine } = await s.api("POST", "/api/routines", {
    name: "Inbox brief", prompt: "Summarise my inbox.", botId: s.bot.id, schedule: { type: "limit_reset", engine: "claude" },
  });
  const { id } = await s.runNow(routine.id);
  await expect.poll(() => s.run(id), { timeout: hostTimeout(15_000) }).toMatchObject({
    status: "queued", threadId: s.bot.activeTaskId, deferredAt: expect.any(Number),
    attention: "Waiting to start: this thread is already working — interrupt it first",
  });
  writeFileSync(join(s.dataDir, "release"), "");

  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(60_000) }).toBe("completed");
  const done = await s.run(id);
  expect(done).toMatchObject({ threadId: s.bot.activeTaskId, output: "released" });
  expect(done.retried).toBeUndefined();
  expect(s.notified().filter((notification) => notification.kind === "routine-failed")).toEqual([]);
}, hostTimeout(120_000));

it("never retries a signed-out engine, and tells the owner exactly once what to do", async () => {
  const s = await server();
  s.engine("not-logged-in");
  const first = await s.runNow((await s.routine()).id);
  await expect.poll(async () => (await s.run(first.id))?.status, { timeout: hostTimeout(15_000) }).toBe("failed");
  const second = await s.runNow((await s.routine("Calendar check")).id);
  await expect.poll(async () => (await s.run(second.id))?.status, { timeout: hostTimeout(15_000) }).toBe("failed");
  await new Promise((resolve) => setTimeout(resolve, 3_000));

  for (const id of [first.id, second.id]) {
    const run = await s.run(id);
    expect(run.error).toBe(`${SIGN_IN} The AI said: “Not logged in · Please run /login”`);
    expect(run.retried).toBeUndefined();
  }
  expect(s.notified()).toEqual([
    expect.objectContaining({ kind: "routine-failed", title: "Inbox bot's routine failed", body: `Inbox brief: ${SIGN_IN}` }),
  ]);
  expect((await s.prompts(first.threadId ?? (await s.run(first.id)).threadId)).filter((text) => text.includes(ROUTINE_HEADER))).toHaveLength(1);
}, hostTimeout(90_000));

it.each(["room-message", "room-goal", "bot's own goal"] as const)("fails a %s of a signed-out bot on one start, tells the owner once, and runs again once it is signed in", async (kind) => {
  const s = await server();
  const requests = join(s.dataDir, "claude-requests.ndjson");
  const sent = () => { try { return readFileSync(requests, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  const { group } = await s.api("POST", "/api/groups", { name: "Standup", memberIds: [s.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: s.bot.id } } });
  const { routine } = await s.api("POST", "/api/routines", { name: "Inbox brief", prompt: "Summarise my inbox.", botId: s.bot.id, enabled: false,
    target: kind === "room-message" ? kind : "room-goal", ...(kind === "bot's own goal" ? {} : { groupId: group.id }),
    schedule: { type: "cron", expression: "0 7 * * *", timeZone: "Europe/London" } });
  const ended = async () => {
    const { id } = await s.runNow(routine.id);
    await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(30_000) }).toMatch(/^(failed|completed)$/);
    return s.run(id);
  };
  s.engine("not-logged-in", { FAKE_CLAUDE_PROMPTS: requests });
  for (const starts of [1, 2, 3, 4]) {
    const run = await ended();
    expect(run).toMatchObject({ status: "failed", ownerCause: "signed_out", error: `${SIGN_IN} The AI said: “Not logged in · Please run /login”` });
    expect(sent()).toBe(starts);
  }
  expect(s.notified()).toEqual([
    expect.objectContaining({ kind: "routine-failed", title: "Inbox bot's routine failed", body: "Inbox brief: Inbox bot's AI is signed out. Sign in again in Settings → AI." }),
  ]);
  s.engine("happy", { FAKE_CLAUDE_REPLIES: JSON.stringify(['Done.\n<openmaus-goal>{"status":"completed","detail":"Done."}</openmaus-goal>']) });
  expect(await ended()).toMatchObject({ status: "completed" });
}, hostTimeout(120_000));

it.each(["usage-limit", "not-logged-in"])("carries a room goal on with its bot's own backup in the run that meets %s", async (refusal) => {
  const s = await server({}, ["codex"]);
  const script = join(s.dataDir, "codex-script.json"), cli = join(s.dataDir, "codex-scripted.mjs");
  writeFileSync(script, JSON.stringify({ "Summarise my inbox.": [{ say: 'Two need a reply.\n<openmaus-goal>{"status":"completed","detail":"Two need a reply."}</openmaus-goal>' }] }));
  writeFileSync(cli, ["#!/usr/bin/env node", `Object.assign(process.env, { FAKE_STREAM_SCRIPT: ${JSON.stringify(script)}, FAKE_STREAM_CADENCE: "400:1" });`,
    `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-codex-app-server.ts")).href)});`].join("\n"), { mode: 0o700 });
  await s.api("PATCH", "/api/instances/codex", { cli });
  const codex = async () => (await s.api("GET", "/api/instances")).instances.find((instance: any) => instance.instanceId === "codex");
  await expect.poll(async () => (await codex())?.models.options.length, { timeout: hostTimeout(30_000) }).toBeGreaterThan(0);
  await s.api("PATCH", `/api/bots/${s.bot.id}`, { fallback: [{ instanceId: "codex", model: (await codex()).models.default }] });
  const { group } = await s.api("POST", "/api/groups", { name: "Standup", memberIds: [s.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: s.bot.id } } });
  const { routine } = await s.api("POST", "/api/routines", { name: "Inbox brief", prompt: "Summarise my inbox.", botId: s.bot.id, enabled: false,
    target: "room-goal", groupId: group.id, schedule: { type: "cron", expression: "0 7 * * *", timeZone: "Europe/London" } });
  s.engine(refusal, { FAKE_CLAUDE_RATE_LIMIT: JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3 * 3600 }) });
  const { id } = await s.runNow(routine.id);
  await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(30_000) }).toMatch(/^(failed|completed)$/);
  expect(await s.run(id)).toMatchObject({ status: "completed", output: "Two need a reply." });
  expect(s.notified().filter((notification) => notification.kind === "routine-failed")).toEqual([]);
}, hostTimeout(120_000));

it.each(["", ", for a routine made in a chat"])("tells the routine's owner once which bot of the room is signed out, that bot's notifications being off%s", async (made) => {
  const s = await server();
  const { bot: member } = await runControlOmb(["new-bot", "--name", "Numbers bot", "--url", s.url]) as any;
  await s.api("PATCH", `/api/bots/${member.id}`, { notifications: false });
  const { group } = await s.api("POST", "/api/groups", { name: "Standup", memberIds: [s.bot.id, member.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  const { routine } = await s.api("POST", "/api/routines", { name: "Inbox brief", prompt: "@everyone Summarise my inbox.", botId: s.bot.id, enabled: false,
    target: "room-message", groupId: group.id, schedule: { type: "cron", expression: "0 7 * * *", timeZone: "Europe/London" } });
  if (made) {
    await waitForExit(fixture!.child, { signal: "SIGTERM" });
    const file = join(s.dataDir, "routines.json"), saved = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...saved, routines: saved.routines.map((one: object) => ({ ...one, sourceThreadId: s.bot.activeTaskId })) }));
    const log = openSync(s.logPath, "a", 0o600), env = verificationServerEnvironment(RETRY_CLOCK, s.dataDir, Number(new URL(s.url).port));
    restarted = spawn(process.execPath, verificationServerArgs(env), { cwd: process.cwd(), env, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(() => fetch(`${s.url}/api/health`).then((response) => response.ok, () => false), { timeout: hostTimeout(20_000) }).toBe(true);
    events!.close();
    events = await openSse(`${s.url}/api/events`, { origin: s.url });
  }
  s.engine("happy", {}, member.id);
  const refused = "Numbers bot's AI is signed out. Sign in again in Settings → AI.";
  for (let run = 0; run < 4; run++) {
    const { id } = await s.runNow(routine.id);
    await expect.poll(async () => (await s.run(id))?.status, { timeout: hostTimeout(30_000) }).toBe("failed");
    expect(await s.run(id)).toMatchObject({ ownerCause: "signed_out", error: `${refused} The AI said: “Not logged in · Please run /login”` });
  }
  expect(s.notified().filter((notification) => notification.kind === "routine-failed")).toEqual([
    expect.objectContaining({ title: "Inbox bot's routine failed", body: `Inbox brief: ${refused}` }),
  ]);
}, hostTimeout(120_000));

it("reports a signed-out bot to its Chief once: a later reminder reaches only the owner", async () => {
  const s = await server();
  await s.api("PATCH", `/api/bots/${s.starter.id}`, { chiefOfStaff: true });
  const chiefAsked = async () => {
    const chief = (await s.api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === s.starter.id);
    const problems = chief.tasks.find((task: any) => task.title === "Problems to look at");
    return problems ? (await s.prompts(problems.threadId)).length : 0;
  };
  const told = () => s.notified().filter((notification) => notification.kind === "routine-failed").map((notification) => notification.body);
  s.engine("not-logged-in");
  const { id: routineId } = await s.routine();
  await s.runNow(routineId);
  await expect.poll(chiefAsked, { timeout: hostTimeout(30_000) }).toBe(1);
  expect(told()).toEqual([`Inbox brief: ${SIGN_IN}`]);

  await waitForExit(fixture!.child, { signal: "SIGTERM" });
  const file = join(s.dataDir, "routines.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, ownerNotices: saved.ownerNotices.map((notice: object) => ({ ...notice, remindAt: 0 })) }));
  const log = openSync(s.logPath, "a", 0o600);
  const env = verificationServerEnvironment(RETRY_CLOCK, s.dataDir, Number(new URL(s.url).port));
  restarted = spawn(process.execPath, verificationServerArgs(env), { cwd: process.cwd(), env, stdio: ["ignore", log, log] });
  closeSync(log);
  await expect.poll(() => fetch(`${s.url}/api/health`).then((response) => response.ok, () => false), { timeout: hostTimeout(20_000) }).toBe(true);
  events!.close();
  events = await openSse(`${s.url}/api/events`, { origin: s.url });
  await s.runNow(routineId);
  await expect.poll(told, { timeout: hostTimeout(30_000) }).toEqual([expect.stringMatching(/^Inbox brief: This bot could not run 2 times since /)]);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(await chiefAsked()).toBe(1);
}, hostTimeout(120_000));

it("waits for a usage limit that says when it resets, instead of failing", async () => {
  const s = await server();
  const resetsAt = Math.floor(Date.now() / 1000) + 2 * 60 * 60;
  s.engine("usage-limit", { FAKE_CLAUDE_RATE_LIMIT: JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt }) });
  const { id } = await s.runNow((await s.routine()).id);

  await expect.poll(() => s.run(id), { timeout: hostTimeout(15_000) }).toMatchObject({
    status: "queued", retried: "usage_limit", retryAt: resetsAt * 1000 + 60_000,
    attention: expect.stringMatching(/^Waiting for the AI's usage limit to reset; this run starts again at /),
  });
  await expect.poll(() => s.notified(), { timeout: hostTimeout(15_000) }).toEqual([
    expect.objectContaining({ kind: "routine-deferred", title: "Inbox bot's routine is waiting",
      body: expect.stringMatching(/^Inbox brief: This bot's AI reached its usage limit\. This run starts again at /) }),
  ]);
  expect((await s.run(id)).error).toBeUndefined();
  expect((await s.api("GET", "/api/routines")).routines[0].failureStreak).toBeUndefined();
}, hostTimeout(90_000));
