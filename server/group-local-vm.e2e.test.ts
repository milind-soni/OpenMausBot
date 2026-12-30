import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { writeFileAtomic } from "./atomic.ts";
import { cloudHomePrompt } from "./system-prompt.ts";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { CONTROL_HANDED_BACK, CONTROL_REFUSAL_PLAIN, CONTROL_TURN_ENDED, controlRefusal, createControlClient } from "./control-client.ts";
import { freePortBlock } from "./testing/ports.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { appHandsItOver } from "./testing/your-computer.ts";
import { THIS_COMPUTER_NOT_READY } from "../shared/your-computer.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CALL_WAIT_MS = 3_000;
/** The engine of turns that never look at a screen by themselves. */
const NO_SCREEN = { instanceId: "claude_no_screen", model: "claude-sonnet-5" };
let child: ChildProcess;
let startServer: (computerWaitMaxMs?: number) => Promise<void>;
let fixtureHome = "";
let base = "";
let stateFile = "";
let dumpFile = "";
let finishFile = "";
let cuaDescriptor = "";
let stderr = "";
let boatServer: Server;
let boatRow: { id: string; name: string; state: string } | null = null;
let allowBoatCreation = false;
const boatCalls: Array<{ method: string; path: string }> = [];
const boatPrompts: Array<Record<string, unknown>> = [];
const vmState = (state: Record<string, unknown> = {}) => writeFileAtomic(stateFile, JSON.stringify(state));
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await r.json() as any;
  expect(r.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};
async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() >= end) throw new Error(`Fixture wait expired: ${JSON.stringify(value)}\n${stderr}`);
    await new Promise(r => setTimeout(r, 40));
  }
}
// A poll can land mid-write (macOS CI read truncated JSON): a parse error means "not yet".
const dump = () => until(() => {
  if (!existsSync(dumpFile)) return null;
  try { return JSON.parse(readFileSync(dumpFile, "utf8")); } catch { return null; }
}, Boolean);
const activityRows = async (threadId: string, text: string) => (await api("GET", `/api/threads/${threadId}/messages`)).messages
  .filter((message: any) => message.tool?.name?.includes(text)).length;
// The seeded Chief answers a failed run with a Problems to look at turn on this same engine, and that turn writes the dump.
async function stepDownSeededChief() {
  const seeded = (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.chiefOfStaff);
  if (seeded) await api("PATCH", `/api/bots/${seeded.id}`, { chiefOfStaff: false });
}
const idle = (botId: string) => until(() => api("GET", "/api/bots?messages=0"), s => !s.bots.find((b: any) => b.id === botId)?.busy);
const computer = (d: any) => d.mcpConfig.mcpServers.computer;
const gate = (c: any) => fetch(c.env.OMB_CONTROL_URL, { headers: { authorization: `Bearer ${c.env.OMB_CONTROL_TOKEN}` } });
const check = (c: any) => createControlClient({ url: c.env.OMB_CONTROL_URL, token: c.env.OMB_CONTROL_TOKEN }).state(true);
// The runtime outcome of the room's latest coordinated turn, once it has one.
const roomOutcome = (groupId: string) => until(() => readHandoffs(join(fixtureHome, "data")).findLast(node => node.groupId === groupId)?.outcome,
  Boolean);

beforeAll(async () => {
  fixtureHome = realpathSync(mkdtempSync(join(tmpdir(), "omb-group-vm-")));
  stateFile = join(fixtureHome, "vm.json");
  dumpFile = join(fixtureHome, "dump.json");
  finishFile = join(fixtureHome, "finish");
  cuaDescriptor = join(fixtureHome, "user-data", "cua-connection.json");
  vmState();
  const data = join(fixtureHome, "data");
  const ui = join(fixtureHome, "static");
  mkdirSync(data); mkdirSync(join(ui, "assets"), { recursive: true });
  writeFileSync(join(ui, "index.html"), "<title>Isolated VM routing</title>");
  writeFileSync(join(ui, "assets", "test.css"), "body{}");
  boatServer = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://box.fixture").pathname;
    boatCalls.push({ method: req.method ?? "GET", path });
    res.setHeader("content-type", "application/json");
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (path === "/sandboxes" && req.method === "POST") {
      if (!allowBoatCreation) { res.statusCode = 409; return res.end(JSON.stringify({ error: "Unexpected Boat creation in routing fixture" })); }
      boatRow = { id: "bx_23456789", name: body.name ?? "fixture-new-box", state: "idle" };
      return res.end(JSON.stringify({ sandbox: boatRow }));
    }
    if (path === "/sandboxes") return res.end(JSON.stringify({ sandboxes: boatRow ? [boatRow] : [] }));
    if (/^\/sandboxes\/bx_[^/]+$/.test(path)) {
      if (req.method === "DELETE") { boatRow = null; return res.end("{}"); }
      if (!boatRow) res.statusCode = 404;
      else if (req.method === "PATCH" && body.name) boatRow.name = body.name;
      return res.end(JSON.stringify(boatRow ? { sandbox: boatRow } : { error: "missing" }));
    }
    if (path.endsWith("/desktop")) return res.end(JSON.stringify({ desktopUrl: "https://desktop.fixture.invalid/" }));
    if (path.endsWith("/resume") && boatRow) { boatRow.state = "idle"; return res.end("{}"); }
    // Boat's own agent: no turn may ever be handed to it.
    if (path.endsWith("/prompt") && req.method === "POST") {
      boatPrompts.push(body);
      return res.end(JSON.stringify({ promptRun: { id: "fixture-prompt" } }));
    }
    return res.end("{}");
  });
  await new Promise<void>(resolve => boatServer.listen(0, "127.0.0.1", resolve));
  const boatPort = (boatServer.address() as { port: number }).port;
  const environment = { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP: dumpFile, FAKE_CLAUDE_SLOW_FINISH_GATE: finishFile };
  const engine = { driver: "claudeAgent", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } };
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
    // Its first computer call is what creates or wakes the Boat, as with a real model.
    claude: { ...engine, environment: { ...environment, FAKE_CLAUDE_USES_CLOUD_COMPUTER: "1" } },
    [NO_SCREEN.instanceId]: { ...engine, environment },
  } }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  startServer = async (computerWaitMaxMs) => {
    // A server ended outright, as every one is on Windows, leaves its lease on the folder. The next one refuses to start
    // where a busy machine cannot tell it in time that the owner is gone.
    rmSync(join(data, "openmausbot-server.lease"), { force: true });
    // Started as the desktop app starts its own server, which hears the app's driver record over its parent port.
    child = spawn(process.execPath, ["--import", pathToFileURL(join(ROOT, "server/testing/group-local-vm-hooks.mjs")).href,
      "--import", pathToFileURL(join(ROOT, "server/testing/desktop-parent.mjs")).href, join(ROOT, "server/index.ts")], {
      cwd: ROOT, env: {
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), PATH: dirname(process.execPath), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: fixtureHome, USERPROFILE: fixtureHome, OMB_DATA_DIR: data,
        APPDATA: join(fixtureHome, "appdata"), LOCALAPPDATA: join(fixtureHome, "localappdata"),
        TEMP: fixtureHome, TMP: fixtureHome, TMPDIR: fixtureHome,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_STATIC_DIR: ui, OMB_TEST_VM_STATE: stateFile,
        OMB_BOAT_API: `http://127.0.0.1:${boatPort}`,
        ...(computerWaitMaxMs ? { OMB_COMPUTER_WAIT_MAX_MS: String(computerWaitMaxMs) } : {}),
        OMB_COMPUTER_CALL_WAIT_MS: String(CALL_WAIT_MS), OMB_TEST_STALL_RELEASE_MS: "600",
        OMB_USER_DATA: join(fixtureHome, "user-data"), OMB_TEST_DESKTOP_CUA_CONNECTION: cuaDescriptor,
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", () => {});
    child.stderr!.on("data", c => { stderr += c; });
    await until(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(stderr);
      try { return (await fetch(base + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, Boolean, process.platform === "win32" ? 45_000 : 15_000);
    await stepDownSeededChief();
  };
  await startServer();
});
afterAll(async () => {
  if (stateFile) vmState();
  if (finishFile) writeFileSync(finishFile, "finish");
  await waitForExit(child, { signal: "SIGTERM" });
  if (boatServer) await new Promise<void>(resolve => boatServer.close(() => resolve()));
  if (fixtureHome) await removeTempDir(fixtureHome);
});
const rooms = new Map<string, string[]>();
async function cleanupRooms() {
  const pending = [...rooms];
  rooms.clear();
  const errors: unknown[] = [];
  const attempt = async (operation: () => unknown | Promise<unknown>) => {
    try { await operation(); } catch (error) { errors.push(error); }
  };
  // Stop before releasing shared gates, or a cancelled setup dispatches as the next test reuses the files.
  for (const [id] of pending) await attempt(() => stop(id));
  await attempt(() => vmState());
  await attempt(() => writeFileSync(finishFile, "finish"));
  for (const [id, members] of pending) {
    for (const botId of members) await attempt(() => idle(botId));
    await attempt(() => api("DELETE", `/api/groups/${id}`));
    for (const botId of members) await attempt(() => api("DELETE", `/api/bots/${botId}`));
  }
  if (errors.length) throw new AggregateError(errors, "Fixture room cleanup failed");
}
afterEach(cleanupRooms);
async function room() {
  vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
  const bots = [];
  for (const name of ["VM lead", "VM worker"]) {
    const { bot } = await api("POST", "/api/bots", { name });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm" });
    bots.push(bot);
  }
  const { group } = await api("POST", "/api/groups", { name: "Fixture VM room", memberIds: bots.map(b => b.id),
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0].id } } });
  rooms.set(group.id, bots.map(bot => bot.id));
  return { bots, group };
}
const send = (id: string) => api("POST", `/api/groups/${id}/messages`, { text: "Reply once." });
const stop = (id: string) => api("POST", `/api/groups/${id}/interrupt`, {});

describe("Local VM stop and resume", () => {
  it("stops an idle shared VM without deleting it, remembers why across restart, and starts it again", async () => {
    vmState({ containers: ["shared"], idleMs: 300 });
    await api("PATCH", "/api/config", { localVm: { mode: "shared", idleTimeoutMinutes: 5 } });
    const { bot } = await api("POST", "/api/bots", { name: "Resume fixture", computer: "vm" });
    await until(() => api("GET", "/api/local-computer"), s => s.container === "stopped");
    expect((await api("GET", "/api/local-computer")).stop_reason).toBe("idle");
    const stopped = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(stopped.containers).toEqual(["shared"]);
    expect(stopped.actions).toEqual([{ action: "stop", target: "shared" }]);
    vmState({ ...stopped, idleMs: 60_000 });
    await waitForExit(child, { signal: "SIGTERM" });
    await startServer();
    expect((await api("GET", `/api/bots/${bot.id}/local-computer`)).stop_reason).toBe("idle");
    const started = await api("POST", "/api/local-computer/start", {});
    expect(started.ready).toBe(true);
    expect((await api("GET", "/api/local-computer")).stop_reason).toBeNull();
    expect(JSON.parse(readFileSync(stateFile, "utf8")).actions).toEqual([
      { action: "stop", target: "shared" }, { action: "start", target: "shared" },
    ]);
    await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("resumes an existing per-bot VM even at the instance cap", async () => {
    vmState({ containers: [] });
    await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 1 } });
    const { bot } = await api("POST", "/api/bots", { name: "Per-bot resume", computer: "vm" });
    await api("POST", `/api/bots/${bot.id}/local-computer/run`, {});
    await api("POST", `/api/bots/${bot.id}/local-computer/stop`, {});
    expect((await api("POST", `/api/bots/${bot.id}/local-computer/start`, {})).ready).toBe(true);
    await api("POST", `/api/bots/${bot.id}/local-computer/stop`, {});
    await api("PATCH", `/api/bots/${bot.id}`, { computer: null, browser: false });
    rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the existing computer." });
    expect(computer(await dump())).toBeTruthy();
    writeFileSync(finishFile, "finish");
    await idle(bot.id);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).actions.map((entry: any) => entry.action)).toEqual([
      "run", "stop", "start", "stop", "start",
    ]);
    await api("DELETE", `/api/bots/${bot.id}`);
    await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
  });
});

describe("scheduled Auto Local VM", () => {
  it.each(["stopped", "missing", "start failed", "image busy"])("defers a scheduled Auto desktop when %s until the first command", async initial => {
    for (const path of [dumpFile, finishFile]) rmSync(path, { force: true });
    const { bot } = await api("POST", "/api/bots", { name: "Scheduled Auto", useDefaults: false, modelSelection: NO_SCREEN, settings: { browser: false } });
    const stopped = initial !== "missing";
    rmSync(stateFile + ".booting", { force: true });
    vmState({ booting: initial === "stopped", failStart: initial === "start failed", containers: stopped ? ["shared"] : [], stopped: stopped ? ["shared"] : [] });
    const actions = () => JSON.parse(readFileSync(stateFile, "utf8")).actions ?? [];
    let routineId: string | undefined;
    try {
      const { routine } = await api("POST", "/api/routines", { name: "Auto fixture", prompt: "Return a summary.",
        botId: bot.id, runOn: "maus", schedule: { type: "once", at: Date.now() + 1_000 } });
      routineId = routine.id;
      const run = async () => (await api("GET", "/api/routines")).runs.find((row: any) => row.routineId === routineId);
      const started = await until(run, row => Boolean(row?.threadId));
      expect(started).toMatchObject({ triggerSource: "schedule", manual: false });
      const mounted: any = await dump();
      expect(computer(mounted)).toBeTruthy();
      expect(actions()).toEqual([]);
      const token = mounted.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const label = `Fixture ${initial}`;
      await api("POST", "/api/vault/secrets", { name: label, value: "inert-placeholder", bots: [bot.id] });
      const file = await fetch(base + "/api/internal/request-credential", { method: "POST", headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: started.threadId, label, reason: "Fixture only", delivery: "file" }) });
      expect(file.status).toBe(200);
      const result = await file.json() as { text: string };
      const path = result.text.match(/to the file (.+?)\. Read/)?.[1];
      if (!path) throw new Error("Missing file path in credential response");
      expect(readFileSync(path, "utf8") === "inert-placeholder").toBe(true);
      expect(actions()).toEqual([]);
      expect(mounted.cwd.startsWith(fixtureHome)).toBe(true);
      const report = join(mounted.cwd, "host-report.txt");
      writeFileSync(report, "scheduled report");
      const attach = (path: string) => fetch(base + "/api/internal/attach-file", { method: "POST", headers, body: JSON.stringify({ path }) });
      const outside = join(fixtureHome, "outside.txt");
      writeFileSync(outside, "unrelated");
      expect((await attach(outside)).status).toBe(403);
      const host = await attach(report);
      expect(host.status, await host.text()).toBe(200);
      const encoded = join(mounted.cwd, "host report #2.txt");
      writeFileSync(encoded, "another report");
      expect((await attach(pathToFileURL(encoded).href)).status).toBe(200);
      expect((await attach(pathToFileURL(outside).href)).status).toBe(403);
      expect(actions()).toEqual([]);
      if (initial === "image busy") {
        rmSync(stateFile + ".pull", { force: true });
        vmState({ containers: ["shared"], holdPull: true });
        const pulling = api("POST", "/api/local-computer/pull", {});
        try {
          await until(() => existsSync(stateFile + ".pull"), Boolean);
          expect((await check(computer(mounted))).blockedReason).toContain("wait for setup to finish");
        } finally {
          vmState({ containers: ["shared"] });
          await pulling;
        }
        const { bot: next } = await api("POST", "/api/bots", { name: "Second desktop user", modelSelection: NO_SCREEN });
        try {
          rmSync(dumpFile, { force: true });
          await api("PATCH", `/api/bots/${next.id}`, { computer: "vm" });
          await api("POST", `/api/bots/${next.id}/messages`, { text: "Use the desktop" });
          expect((await check(computer(await dump()))).held).toBe(false);
          expect((await attach(report)).status).toBe(200);
        } finally {
          await api("POST", `/api/bots/${next.id}/interrupt`, {});
          await idle(next.id);
          await api("DELETE", `/api/bots/${next.id}`);
        }
        writeFileSync(finishFile, "finish");
        await until(run, row => row?.status === "completed");
        return;
      }
      if (initial === "start failed") {
        const exec = () => fetch(base + "/api/internal/vm-exec", { method: "POST", headers, body: JSON.stringify({ command: "pwd" }) });
        expect((await exec()).status).toBe(409);
        expect((await attach(report)).status).toBe(200);
        expect((await attach(outside)).status).toBe(403);
        expect((await exec()).status).toBe(409);
        writeFileSync(finishFile, "finish");
        await until(run, row => row?.status === "completed");
        return;
      }
      for (const command of ["pwd", "whoami"]) {
        const pending = fetch(base + "/api/internal/vm-exec", { method: "POST", headers, body: JSON.stringify({ command }) });
        if (initial === "stopped" && command === "pwd") {
          await until(() => existsSync(stateFile + ".booting"), Boolean);
          const joining = check(computer(mounted));
          const second = label + " second";
          await api("POST", "/api/vault/secrets", { name: second, value: "inert-second", bots: [bot.id] });
          const delivery = await fetch(base + "/api/internal/request-credential", { method: "POST", headers,
            body: JSON.stringify({ fromBotId: bot.id, fromThreadId: started.threadId, label: second, reason: "Fixture only", delivery: "file" }) });
          vmState({ ...JSON.parse(readFileSync(stateFile, "utf8")), booting: false });
          expect((await joining).held).toBe(false);
          const result = await delivery.json() as { text: string };
          const during = result.text.match(/to the file (.+?)\. Read/)?.[1];
          expect(during && existsSync(during)).toBe(true);
        }
        const response = await pending;
        expect(response.status, await response.text()).toBe(200);
        expect(JSON.parse(readFileSync(stateFile + ".exec", "utf8"))).toMatchObject({ target: { key: "shared" }, command });
        expect(actions()).toEqual([{ action: stopped ? "start" : "run", target: "shared" }]);
      }
      const { target } = JSON.parse(readFileSync(stateFile + ".exec", "utf8"));
      expect(target.workspaceDir.startsWith(fixtureHome)).toBe(true);
      mkdirSync(target.workspaceDir, { recursive: true });
      writeFileSync(join(target.workspaceDir, "guest-report.txt"), "guest report");
      expect((await attach("/home/cua/workspace/guest-report.txt")).status).toBe(200);
      expect(existsSync(path)).toBe(true);
      writeFileSync(finishFile, "finish");
      await until(run, row => row?.status === "completed");
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      if (routineId) await api("DELETE", `/api/routines/${routineId}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);
});

describe("scheduled Local VM readiness", () => {
  it.each([
    { initial: "ready", mode: "pool" },
    { initial: "booting", mode: "shared" },
    { initial: "stopped", mode: "per-bot" },
    { initial: "missing mount", mode: "shared", failure: "missing its durable folder" },
    { initial: "start failed", mode: "shared", failure: "could not start the Local VM" },
  ])("uses the configured $mode target when $initial", async ({ initial, mode, failure }) => {
    const { bot } = await api("POST", "/api/bots", { name: `Scheduled VM ${initial}`, useDefaults: false,
      settings: { computer: "vm", browser: false } });
    expect(bot.computer).toBe("vm");
    for (const path of [dumpFile, finishFile, stateFile + ".booting"]) rmSync(path, { force: true });
    const target = mode === "per-bot" ? `bot:${createHash("sha256").update(bot.id).digest("hex")}` : mode === "pool" ? "pool:0" : "shared";
    const stopped = initial === "stopped" || initial === "start failed";
    const booting = initial === "booting" || initial === "stopped";
    let routineId: string | undefined;
    try {
      vmState({ containers: [] });
      await api("PATCH", "/api/config", { localVm: { mode, maxInstances: 2 } });
      vmState({ containers: [target], stopped: stopped ? [target] : [], booting, missingMount: initial === "missing mount", failStart: initial === "start failed" });
      const { routine } = await api("POST", "/api/routines", { name: "Check the VM workspace", prompt: "Check the fixture workspace.",
        botId: bot.id, runOn: "maus", schedule: { type: "once", at: Date.now() + 1_000 } });
      routineId = routine.id;
      const run = async () => (await api("GET", "/api/routines")).runs.find((row: any) => row.routineId === routineId);
      const started = await until(run, row => Boolean(row?.threadId));
      expect(started).toMatchObject({ triggerSource: "schedule", manual: false });
      if (failure) {
        const failed = await until(run, row => row?.status === "failed");
        expect(failed).toMatchObject({ id: started.id, error: expect.stringContaining(failure) });
        expect(existsSync(dumpFile)).toBe(false);
        return;
      }
      if (booting) {
        await until(() => existsSync(stateFile + ".booting"), Boolean);
        // Give an early dispatch or an early terminal failure time to reach the routine ledger.
        await new Promise(resolve => setTimeout(resolve, 350));
        expect(await run()).toMatchObject({ id: started.id, status: "running" });
        expect(existsSync(dumpFile)).toBe(false);
        vmState({ ...JSON.parse(readFileSync(stateFile, "utf8")), booting: false });
      }
      const mounted: any = await dump();
      expect(computer(mounted)).toBeTruthy();
      const token = mounted.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const execution = await fetch(base + "/api/internal/vm-exec", { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ command: "pwd" }) });
      expect(execution.status, await execution.text()).toBe(200);
      expect(JSON.parse(readFileSync(stateFile + ".exec", "utf8"))).toMatchObject({ target: { key: target }, command: "pwd" });
      expect(JSON.parse(readFileSync(stateFile, "utf8")).actions ?? []).toEqual(stopped ? [{ action: "start", target }] : []);
      writeFileSync(finishFile, "finish");
      expect(await until(run, row => row?.status === "completed")).toMatchObject({ id: started.id, threadId: started.threadId });
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      if (routineId) await api("DELETE", `/api/routines/${routineId}`);
      await api("DELETE", `/api/bots/${bot.id}`);
      vmState({ containers: [] });
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
    }
  }, 30_000);
});

describe("Group Local VM ownership on the real isolated server", () => {
  it("cleans the remaining rooms after one cleanup operation fails", async () => {
    rooms.set("missing-fixture-room", []);
    const current = await room();
    await send(current.group.id);
    const previous = computer(await dump());
    expect((await gate(previous)).status).toBe(200);

    await expect(cleanupRooms()).rejects.toThrow(AggregateError);
    const state = await api("GET", "/api/bots?messages=0");
    expect(rooms.size).toBe(0);
    expect(state.groups.some((group: any) => group.id === current.group.id)).toBe(false);
    expect(state.bots.some((bot: any) => current.bots.some(member => member.id === bot.id))).toBe(false);
    expect((await gate(previous)).status).toBe(401);
  });

  it("removes an interrupted fixture room before another room takes the shared desktop", async () => {
    const first = await room();
    await send(first.group.id);
    const previous = computer(await dump());
    expect((await gate(previous)).status).toBe(200);

    await cleanupRooms();
    const state = await api("GET", "/api/bots?messages=0");
    expect(state.groups.some((group: any) => group.id === first.group.id)).toBe(false);
    expect(state.bots.some((bot: any) => first.bots.some(member => member.id === bot.id))).toBe(false);
    expect((await gate(previous)).status).toBe(401);

    const next = await room();
    await send(next.group.id);
    const current = computer(await dump());
    expect(current.env.OMB_CONTROL_URL).toContain(next.bots[0].id);
    expect((await gate(current)).status).toBe(200);
    expect((await gate(previous)).status).toBe(401);
  });

  it.each([false, true])("provisions concurrent cold pool seats (existing per-bot desktops: %s)", async (existingPerBot) => {
    // An earlier pool run leaves thread affinity in memory, which changes a cold pool's seat order.
    await waitForExit(child, { signal: "SIGTERM" });
    await startServer();
    vmState({ containers: [] });
    rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const bots: any[] = [];
    const readState = () => JSON.parse(readFileSync(stateFile, "utf8"));
    try {
      await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 2 } });
      for (const name of ["Pool first", "Pool second", "Pool waiter"]) {
        const { bot } = await api("POST", "/api/bots", { name });
        await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm", browser: false });
        bots.push(bot);
      }
      if (existingPerBot) {
        for (const bot of bots.slice(0, 2)) await api("POST", `/api/bots/${bot.id}/local-computer/run`, {});
        const capped = await fetch(base + `/api/bots/${bots[2].id}/local-computer/run`, {
          method: "POST", headers: { "content-type": "application/json" }, body: "{}",
        });
        expect(capped.status).toBe(409);
      }
      await api("PATCH", "/api/config", { localVm: { mode: "pool", maxInstances: 2 } });
      vmState({ ...readState(), blockedTarget: "pool:0" });
      rmSync(stateFile + ".entered", { force: true });
      await api("POST", `/api/bots/${bots[0].id}/messages`, { text: "Hold the first seat." });
      await until(() => existsSync(stateFile + ".entered") && readFileSync(stateFile + ".entered", "utf8") === "pool:0", Boolean);
      await api("POST", `/api/bots/${bots[1].id}/messages`, { text: "Hold the second seat." });
      const secondComputer = computer(await dump());
      const secondStatus = await api("GET", `/api/bots/${bots[1].id}/local-computer`);
      expect(secondStatus).toMatchObject({ ready: true, target_key: "pool:1" });
      expect(JSON.stringify(secondComputer)).toContain(secondStatus.container_name);
      expect(readState().blockedTarget).toBe("pool:0");
      expect((await gate(secondComputer)).status).toBe(200);

      rmSync(dumpFile, { force: true });
      vmState({ ...readState(), blockedTarget: undefined });
      const firstComputer = computer(await dump());
      const firstStatus = await api("GET", `/api/bots/${bots[0].id}/local-computer`);
      expect(firstStatus).toMatchObject({ ready: true, target_key: "pool:0" });
      expect(JSON.stringify(firstComputer)).toContain(firstStatus.container_name);
      expect((await gate(firstComputer)).status).toBe(200);
      expect(readState().actions.filter((action: any) => action.target.startsWith("pool:"))).toEqual([
        { action: "run", target: "pool:1" }, { action: "run", target: "pool:0" },
      ]);

      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${bots[2].id}/messages`, { text: "Wait for an available seat." });
      const waitingComputer = computer(await dump());
      void gate(waitingComputer).catch(() => undefined);
      await until(async () => {
        const state = await api("GET", "/api/bots?messages=30");
        return state.bots.find((bot: any) => bot.id === bots[2].id)?.messages
          .some((message: any) => String(message.tool?.name ?? "").startsWith("Waiting for its turn on this computer"));
      }, Boolean);
      const waitingStatus = await api("GET", `/api/bots/${bots[2].id}/local-computer`);
      const holder = waitingStatus.target_key === "pool:0" ? bots[0] : bots[1];
      await api("POST", `/api/bots/${holder.id}/interrupt`, {}); await idle(holder.id);
      expect(JSON.stringify(waitingComputer)).toContain(waitingStatus.container_name);
      expect(readState().containers.filter((key: string) => key.startsWith("pool:")).sort()).toEqual(["pool:0", "pool:1"]);
    } finally {
      vmState({ ...readState(), blockedTarget: undefined });
      writeFileSync(finishFile, "finish");
      for (const bot of bots) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
    }
  }, 45_000);

  it("recovers only previously provisioned Auto VMs after idle removal and server restart, within the instance cap", async () => {
    vmState({ containers: [] });
    await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 1 } });
    const bots: any[] = [];
    try {
      for (const name of ["Returning VM", "Never had a VM", "Capacity holder"]) {
        const { bot } = await api("POST", "/api/bots", { name });
        await api("PATCH", `/api/bots/${bot.id}`, { browser: false });
        bots.push(bot);
      }
      const [returning, fresh, holder] = bots;
      const created = await api("POST", `/api/bots/${returning.id}/local-computer/run`, {});
      expect(created.workspace_path.startsWith(fixtureHome)).toBe(true);
      const saved = join(created.workspace_path, "saved.txt");
      writeFileSync(saved, "survives idle removal");
      await api("POST", `/api/bots/${returning.id}/local-computer/remove`, {});
      await api("POST", `/api/bots/${holder.id}/local-computer/run`, {});
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer();

      const turn = async (bot: any) => {
        rmSync(dumpFile, { force: true });
        rmSync(finishFile, { force: true });
        await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the available computer." });
        const mounted = computer(await dump());
        writeFileSync(finishFile, "finish");
        await idle(bot.id);
        return mounted;
      };
      expect(await turn(returning)).toBeUndefined();
      const before = JSON.parse(readFileSync(stateFile, "utf8")).actions.length;
      await api("POST", `/api/bots/${holder.id}/local-computer/remove`, {});
      rmSync(stateFile + ".entered", { force: true });
      expect(await turn(fresh)).toBeUndefined();
      expect(existsSync(stateFile + ".entered")).toBe(false);
      const recovered = await turn(returning);
      expect(recovered).toBeTruthy();
      expect(JSON.stringify(recovered)).toContain(created.container_name);
      expect(readFileSync(saved, "utf8")).toBe("survives idle removal");
      expect(JSON.parse(readFileSync(stateFile, "utf8")).actions.slice(before)).toEqual([
        { action: "remove", target: `bot:${createHash("sha256").update(holder.id).digest("hex")}` },
        { action: "run", target: created.target_key },
      ]);
    } finally {
      writeFileSync(finishFile, "finish");
      for (const bot of bots) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, {});
        await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
    }
  });

  it("executes and attaches only for the current VM owner, respecting takeover and expiry", async () => {
    const { bots, group } = await room();
    await send(group.id);
    const mounted: any = await dump();
    const token = mounted.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const call = (path: string, body: unknown) => fetch(base + path, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const exec = () => call("/api/internal/vm-exec", { command: "printf fixture" });
    expect((await exec()).status).toBe(200);
    const invocation = JSON.parse(readFileSync(stateFile + ".exec", "utf8"));
    expect(invocation.command).toBe("printf fixture");
    expect(invocation.target.workspaceDir.startsWith(fixtureHome)).toBe(true);
    mkdirSync(invocation.target.workspaceDir, { recursive: true });
    writeFileSync(join(invocation.target.workspaceDir, "report.pdf"), "%PDF-fixture");
    const attach = () => call("/api/internal/attach-file", { path: "/home/cua/workspace/report.pdf" });
    expect((await attach()).status).toBe(200);
    const transcript = await api("GET", `/api/threads/${group.threadId}/messages?limit=50`);
    const message = transcript.messages.find((m: any) => m.attachments?.some((a: any) => a.name === "report.pdf"));
    expect(message.from.botId).toBe(bots[0].id);
    const downloaded = await fetch(base + `/api/threads/${group.threadId}/messages/${message.id}/file`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: message.attachments[0].path }),
    });
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe("%PDF-fixture");
    rmSync(stateFile + ".exec");
    vmState({ callWaitMs: 500 });
    await api("POST", `/api/bots/${bots[0].id}/computer/control`, { action: "take" });
    expect((await exec()).status).toBe(409);
    expect((await attach()).status).toBe(409);
    expect(existsSync(stateFile + ".exec")).toBe(false);
    await api("POST", `/api/bots/${bots[0].id}/computer/control`, { action: "release" });
    vmState({ clockOffset: 31 * 60_000 });
    expect((await exec()).status).toBe(409);
    expect((await attach()).status).toBe(409);
    expect(existsSync(stateFile + ".exec")).toBe(false);
    await stop(group.id); await idle(bots[0].id); vmState();
    expect((await exec()).status).toBe(401);
  });

  it("claims an Auto VM on its first shell command without needing a screenshot", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await api("POST", "/api/bots", { name: "Auto VM shell" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { browser: false });
      await api("GET", "/api/local-computer");
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Run a command on the VM" });
      const mounted: any = await dump();
      expect(computer(mounted)).toBeTruthy();
      const token = mounted.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const response = await fetch(base + "/api/internal/vm-exec", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ command: "printf auto" }),
      });
      expect(response.status, await response.text()).toBe(200);
      expect(JSON.parse(readFileSync(stateFile + ".exec", "utf8")).command).toBe("printf auto");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("does not stall an admitted turn waiting for another turn's shared computer", async () => {
    const section = `Watchdog fixture ${randomUUID()}`;
    const bots: any[] = [];
    try {
      vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      allowBoatCreation = true;
      await api("PUT", "/api/config", { box: { token: "box_fixture" } });
      // A team's shared computer is held for the whole turn, so the gated slow fake is the holder.
      for (const name of ["Computer holder", "Computer waiter"]) {
        const { bot } = await api("POST", "/api/bots", { name, section });
        bots.push(bot);
      }
      const requestId = randomUUID();
      await api("POST", "/api/team-computers", { requestId, name: "Wait watchdog fixture", acknowledgeCost: true });
      await api("PATCH", `/api/team-computers/${requestId}`, { section, acknowledgeSharedAccess: true });
      const count = boatPrompts.length;
      await api("POST", `/api/bots/${bots[0].id}/messages`, { text: "Hold the shared computer" });
      await dump();
      await api("POST", `/api/bots/${bots[1].id}/messages`, { text: "Wait for the shared computer" });
      const transcript = () => api("GET", `/api/threads/${bots[1].threadId}/messages?limit=50`);
      await until(transcript, value => JSON.stringify(value).includes("Waiting for"));
      // Only the waiting thread gets the short clock; the holder is deliberately gated.
      vmState({ stallThread: bots[1].threadId });
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(JSON.stringify(await transcript())).not.toContain("the turn was stopped");
      const state = await api("GET", "/api/bots?messages=0");
      expect(state.bots.find((bot: any) => bot.id === bots[1].id).busy).toBe(true);
      vmState();
      writeFileSync(finishFile, "finish");
      await idle(bots[0].id);
      await idle(bots[1].id);
      expect(boatPrompts.length).toBe(count);
      const settled = await transcript();
      expect(JSON.stringify(settled)).not.toContain("the turn was stopped");
      expect(JSON.stringify(settled)).toContain("reply to:");
    } finally {
      vmState();
      writeFileSync(finishFile, "finish");
      allowBoatCreation = false;
      for (const bot of bots) {
        await api("POST", `/api/bots/${bot.id}/interrupt`, {});
        await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      boatRow = null;
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it.each(["wake", "removed", "missing-auto"])("chat selection starts or provisions a configured cloud computer (%s) only after selecting it", async state => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await api("POST", "/api/bots", { name: "Chat cloud selection" });
    try {
      await api("PUT", "/api/config", { box: { token: "box_fixture" } });
      await api("PATCH", `/api/bots/${bot.id}`, { computer: state === "missing-auto" ? "browser" : "vm", browser: false });
      const environmentId = readFileSync(join(fixtureHome, "data", "environment-id"), "utf8").trim();
      const scope = createHash("sha256").update(environmentId).digest("hex").slice(0, 12);
      const prefix = bot.id.slice(0, 8).replace(/[^a-z0-9]/g, "");
      const suffix = createHash("sha256").update(bot.id).digest("hex").slice(0, 6);
      boatRow = { id: "bx_23456789", name: `ogb-${scope}-${prefix}-${suffix}`, state: "archived" };
      allowBoatCreation = true;
      if (state === "missing-auto") { boatRow = null; vmState({ failed: true }); }
      boatCalls.length = 0; boatPrompts.length = 0;
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the cloud VM" });
      const before: any = await dump();
      if (computer(before)) expect((await gate(computer(before))).status).toBe(200);
      const token = before.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const options = await (await fetch(base + "/api/internal/computer/select", { headers: { authorization: `Bearer ${token}` } })).json() as any;
      expect(options.options.find((option: any) => option.surface === "cloud")).toMatchObject({ available: true, ready: false,
        canStart: state !== "missing-auto", canCreate: state === "missing-auto" });
      expect(boatCalls.every(call => call.method === "GET")).toBe(true);
      const result = await fetch(base + "/api/internal/computer/select", { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ surface: state === "missing-auto" ? "auto" : "cloud" }) });
      expect(await result.json()).toMatchObject({ status: "pending", surface: "cloud" });
      if (computer(before)) expect((await gate(computer(before))).status).toBe(401);
      expect((await fetch(base + "/api/internal/computer/select", { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
      expect(boatCalls.every(call => call.method === "GET")).toBe(true);
      if (state === "removed") boatRow = null;
      const harnessComputer = (sent: any) => computer(sent)?.args?.at(-1) === "computer" && /harness-mcp-proxy/.test(computer(sent).args[0]);
      rmSync(dumpFile, { force: true });
      writeFileSync(finishFile, "finish");
      const continued: any = await dump();
      expect(harnessComputer(continued)).toBe(true);
      expect(continued.argv[continued.argv.indexOf("--model") + 1]).toBe(before.argv[before.argv.indexOf("--model") + 1]);
      await idle(bot.id);
      expect(boatPrompts).toHaveLength(0);
      expect(boatCalls.filter(call => call.method === "POST" && call.path === "/sandboxes")).toHaveLength(state === "wake" ? 0 : 1);
      expect(boatCalls.some(call => call.path.endsWith("/resume"))).toBe(state === "wake");
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Inspect the current page on the same cloud VM" });
      expect(harnessComputer(await dump())).toBe(true);
      await idle(bot.id);
      expect(boatPrompts).toHaveLength(0);
      expect(boatCalls.filter(call => call.method === "POST" && call.path === "/sandboxes")).toHaveLength(state === "wake" ? 0 : 1);
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      boatRow = null;
      allowBoatCreation = false;
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  }, 45_000);

  it("lets a chat tool select Auto, replaces tools after completion, and continues the same user message once", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await api("POST", "/api/bots", { name: "Chat selects computer" });
    try {
      await api("PUT", "/api/config", { box: { token: "box_fixture" } });
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "browser", browser: false });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on an available VM and inspect its page title" });
      const before: any = await dump();
      expect(computer(before)).toBeUndefined();
      const token = before.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const call = (method: string, body?: unknown) => fetch(base + "/api/internal/computer/select", { method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const available = await (await call("GET")).json() as any;
      expect(available.canSelect).toBe(true);
      expect(available.options.map((option: any) => option.surface)).toEqual(["cloud", "vm", "local", "browser"]);
      expect(before.mcpConfig.mcpServers.agents.env.OMB_CLOUD_HOME).toBe("0");
      expect(before.systemPrompt).not.toContain(cloudHomePrompt(true));
      expect(before.systemPrompt).not.toContain("You run on the user's OMB Cloud");
      expect(available.options).toContainEqual(expect.objectContaining({ surface: "vm", available: true }));
      expect(available.options).toContainEqual(expect.objectContaining({ surface: "cloud", ready: false, canCreate: true }));
      expect(await (await call("POST", { surface: "auto" })).json()).toMatchObject({ status: "pending", surface: "vm" });
      expect((await call("POST", { surface: "cloud" })).status).toBe(409);
      rmSync(dumpFile, { force: true });
      writeFileSync(finishFile, "finish");
      const after: any = await dump();
      expect(computer(after)).toBeTruthy();
      expect(after.systemPrompt).toContain("Local VM");
      expect(after.systemPrompt).not.toContain("call select_computer");
      // The continuation, which may not pick again, is listed the agents tools its request was, select_computer too.
      const agentsTools = (dumped: any) => availableTools(catalogProfileFromEnv(dumped.mcpConfig.mcpServers.agents.env));
      expect(agentsTools(after)).toEqual(agentsTools(before));
      expect(agentsTools(after).map((tool) => tool.name)).toContain("select_computer");
      await idle(bot.id);
      const state = await api("GET", "/api/bots?messages=30");
      const saved = state.bots.find((b: any) => b.id === bot.id);
      expect(saved.tasks.find((task: any) => task.threadId === bot.threadId).surface).toBe("vm");
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" });
      const swept = (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === bot.id);
      expect(swept.tasks.find((task: any) => task.threadId === bot.threadId).surface).toBeUndefined();
      expect(saved.messages.filter((message: any) => message.role === "user" && message.kind === "text")).toHaveLength(1);
      expect((await call("GET")).status).toBe(401);
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it("lets a chat tool's Auto start a stopped private desktop before waking a sleeping cloud computer", async () => {
    vmState({ containers: ["shared"], stopped: ["shared"] }); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await api("POST", "/api/bots", { name: "Chat prefers its desktop" });
    try {
      await api("PUT", "/api/config", { box: { token: "box_fixture" } });
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "browser", browser: false });
      const environmentId = readFileSync(join(fixtureHome, "data", "environment-id"), "utf8").trim();
      const scope = createHash("sha256").update(environmentId).digest("hex").slice(0, 12);
      const prefix = bot.id.slice(0, 8).replace(/[^a-z0-9]/g, "");
      const suffix = createHash("sha256").update(bot.id).digest("hex").slice(0, 6);
      boatRow = { id: "bx_23456789", name: `ogb-${scope}-${prefix}-${suffix}`, state: "archived" };
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on an available computer" });
      const token = ((await dump()) as any).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const call = (method: string, body?: unknown) => fetch(base + "/api/internal/computer/select", { method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const listed = await (await call("GET")).json() as any, offered = listed.options;
      // Works on Browser with the browser off: chosen, but not to be had, so Auto picks.
      expect(listed.chosen).toBe("browser");
      expect(offered).toContainEqual(expect.objectContaining({ surface: "cloud", ready: false, canStart: true }));
      expect(offered).toContainEqual(expect.objectContaining({ surface: "vm", ready: false, available: true }));
      expect(await (await call("POST", { surface: "auto" })).json()).toMatchObject({ status: "pending", surface: "vm" });
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      boatRow = null;
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it.each(["stop", "failure", "off", "manual-selection", "new-request"])("does not continue a computer selection after %s", async failure => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot } = await api("POST", "/api/bots", { name: `Computer selection ${failure}` });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: failure === "off" ? "off" : "browser", browser: false });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the VM" });
      const sent: any = await dump();
      const token = sent.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const selected = await fetch(base + "/api/internal/computer/select", { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ surface: "vm" }) });
      expect(selected.status).toBe(failure === "off" ? 403 : 200);
      rmSync(dumpFile, { force: true });
      if (failure === "failure") process.kill(sent.pid, "SIGKILL");
      else if (failure === "manual-selection") {
        const changing = await fetch(base + `/api/bots/${bot.id}/tasks/${bot.threadId}`, { method: "PATCH",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ surface: "browser" }) });
        expect(changing.status).toBe(409);
        await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
        await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "browser" });
      } else if (failure === "new-request") {
        const text = "Forget the VM request. Just answer this new question.";
        const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text });
        expect(queued.queued).toBe(true);
        writeFileSync(finishFile, "finish");
        const next: any = await dump();
        expect(computer(next)).toBeUndefined();
        expect(next.mcpConfig.mcpServers.agents.env.OMB_THREAD_ID).toBe(bot.threadId);
        expect(next.prompt.message.content).toContain(text);
        expect(next.prompt.message.content).not.toContain("The computer selection is now");
      } else await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      if (failure !== "new-request") expect(existsSync(dumpFile)).toBe(false);
      const state = await api("GET", "/api/bots?messages=0");
      expect(state.bots.find((b: any) => b.id === bot.id).tasks[0].surface).toBe(failure === "manual-selection" ? "browser" : undefined);
      if (failure === "new-request") {
        const transcript = await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`);
        expect(transcript.messages.filter((message: any) => message.role === "user" && message.kind === "text")
          .map((message: any) => message.text)).toEqual(["Open Chrome on the VM", "Forget the VM request. Just answer this new question."]);
        expect(state.botQueuedMessages[bot.threadId]).toBeUndefined();
      }
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("runs successive direct tasks on their pinned Local VM despite a Cloud profile default", async () => {
    vmState();
    const { bot } = await api("POST", "/api/bots", { name: "Pinned Local VM" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", browser: false });
      for (const text of ["Open Chrome on the Local VM", "Inspect the page title on the same Local VM"]) {
        const { task } = await api("POST", `/api/bots/${bot.id}/tasks`, {});
        await api("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { surface: "vm" });
        rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
        await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: task.threadId });
        const sent = await dump() as { systemPrompt: string };
        expect(sent.systemPrompt).toContain("Local VM");
        expect(sent.systemPrompt).not.toContain("You can act on the user's computer");
        const c = computer(sent);
        expect(c).toBeTruthy();
        expect(c.args.some((arg: string) => arg.includes("container-mcp"))).toBe(true);
        expect((await gate(c)).status).toBe(200);
        expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=${task.threadId}`)).surface).toBe("vm");
        writeFileSync(finishFile, "finish");
        await until(() => api("GET", "/api/bots?messages=0"), state => !state.bots.find((b: any) => b.id === bot.id)?.tasks.find((t: any) => t.threadId === task.threadId)?.busy);
        expect((await gate(c)).status).toBe(401);
      }
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it.each(["vm", "auto"])("keeps a chat's engine and its computer bearer from one message to the next on %s, and starts both over after Stop", async (place) => {
    vmState({ containers: ["shared"] });
    const { bot } = await api("POST", "/api/bots", { name: "Warm Local VM", modelSelection: NO_SCREEN });
    const say = async (text: string) => {
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text });
      const turn: any = await dump();
      return { engine: turn.pid as number, computer: computer(turn) };
    };
    const finish = async () => { writeFileSync(finishFile, "finish"); await idle(bot.id); };
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { browser: false, ...(place === "vm" ? { computer: "vm" } : {}) });
      await say("First question"); await finish();
      const warm = await say("Second question");
      expect(warm.engine).toBeTruthy();
      expect(await check(warm.computer)).toEqual({ held: false, helpOpen: false });
      await finish();
      expect((await gate(warm.computer)).status).toBe(401);

      vmState({ containers: ["shared"], ...(place === "vm" ? { stopped: ["shared"] } : {}) });
      expect(await say("Third question")).toEqual(warm);
      expect(await check(warm.computer)).toEqual({ held: false, helpOpen: false });

      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      expect((await gate(warm.computer)).status).toBe(401);
      const fresh = await say("Fourth question");
      expect(fresh.engine).not.toBe(warm.engine);
      expect(fresh.computer.env.OMB_CONTROL_TOKEN).not.toBe(warm.computer.env.OMB_CONTROL_TOKEN);
      expect((await gate(warm.computer)).status).toBe(401);
      expect((await gate(fresh.computer)).status).toBe(200);
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      vmState();
    }
  }, 40_000);

  // The fake container runtime is a script run through its shebang.
  it.skipIf(process.platform === "win32")("keeps a turn's computer calls out of the next turn: one that hangs is cured, and one still queued is never performed", async () => {
    vmState({ containers: ["shared"] });
    const bin = join(fixtureHome, "hanging-driver");
    const calls = join(bin, "calls");
    mkdirSync(bin);
    writeFileSync(calls, "");
    writeFileSync(join(bin, "podman"), `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "tools/call") require("node:fs").appendFileSync(${JSON.stringify(calls)}, params.name + "\\n");
  if (id == null || params?.name === "hang") return;
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "driver", version: "1" } } : { content: [{ type: "text", text: params.name }] } }));
});
`, { mode: 0o700 });
    const { bot } = await api("POST", "/api/bots", { name: "Hanging desktop", modelSelection: NO_SCREEN });
    const say = async (text: string) => {
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text });
      return computer(await dump());
    };
    const finish = async () => { writeFileSync(finishFile, "finish"); await idle(bot.id); };
    const stop = async () => { await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id); };
    let bridge: ChildProcess | undefined;
    let hold: Promise<void> | undefined;
    const holdingGate = createServer(async (request, response) => {
      const status = hold && 503;
      await hold;
      const real = await fetch(new URL(request.url!, base), { headers: { authorization: request.headers.authorization! } });
      response.writeHead(status ?? real.status, { "content-type": "application/json" });
      response.end(await real.text());
    });
    await new Promise<void>((settle) => holdingGate.listen(0, "127.0.0.1", settle));
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm", browser: false });
      await say("Warm up"); await finish();
      const mounted = await say("Look at the desktop");
      // The computer server as the engine runs it: one process for as long as the engine lives.
      const gateUrl = new URL(mounted.env.OMB_CONTROL_URL);
      gateUrl.port = String((holdingGate.address() as AddressInfo).port);
      bridge = spawn(mounted.command, mounted.args, { env: { ...process.env, ...mounted.env, OMB_CONTROL_URL: gateUrl.href, OMB_EXTRA_PATH: bin }, stdio: ["pipe", "pipe", "ignore"] });
      const answers: any[] = [];
      createInterface({ input: bridge.stdout! }).on("line", (line) => answers.push(JSON.parse(line)));
      const write = (frame: Record<string, unknown>) => bridge!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
      const answer = async (id: number) => (await until<any>(() => answers.find((frame) => frame.id === id), Boolean)).result;
      const act = (id: number, name: string) => write({ id, method: "tools/call", params: { name, arguments: {} } });
      write({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "engine", version: "1" } } });
      await answer(1);
      write({ method: "notifications/initialized" });
      act(2, "look");
      expect((await answer(2)).content[0].text).toBe("look");
      act(3, "hang");
      await until(() => readFileSync(calls, "utf8"), (log) => log.includes("hang"));
      write({ method: "notifications/cancelled", params: { requestId: 3, reason: "timed out" } });
      await finish();
      act(4, "too late");
      expect((await answer(4)).isError).toBe(true);

      expect(await say("Go on")).toEqual(mounted);
      act(5, "look again");
      expect((await answer(5)).content[0].text).toBe("look again");
      act(6, "click");
      expect((await answer(6)).content[0].text).toBe("click");
      expect((await answer(3)).isError).toBe(true);
      expect(answers.filter((frame) => frame.id === 3)).toHaveLength(1);

      const leaveQueued = async (id: number, end: () => Promise<void>) => {
        let release!: () => void;
        hold = new Promise((settle) => { release = settle; });
        act(id, "look");
        act(id + 1, "leftover");
        write({ id: id + 2, method: "ping" });
        await answer(id + 2);
        await end();
        const next = await say("Next");
        hold = undefined;
        release();
        expect((await answer(id + 1)).content[0].text).toBe(CONTROL_TURN_ENDED);
        return next;
      };
      expect(await leaveQueued(7, finish)).toEqual(mounted);
      act(10, "press");
      expect((await answer(10)).content[0].text).toBe("press");
      expect(await leaveQueued(11, stop)).not.toEqual(mounted);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["look", "hang", "look again", "click", "press"]);
    } finally {
      bridge?.kill();
      holdingGate.close();
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      vmState();
    }
  }, 40_000);

  it.each(["shared", "per-bot"])("recovers a direct %s VM after a missing completion", async (mode) => {
    vmState();
    await api("PATCH", "/api/config", { localVm: { mode, maxInstances: 2 } });
    const { bot } = await api("POST", "/api/bots", { name: `Stalled ${mode} VM` });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm", browser: false });
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Hold the VM" });
      const first = computer(await dump());
      expect((await gate(first)).status).toBe(200);
      vmState({ dropCompletion: true, stall: true });
      await until(() => api("GET", "/api/bots?messages=30"), state => JSON.stringify(state).includes("the turn was stopped"));
      await idle(bot.id);
      expect((await gate(first)).status).toBe(401);
      vmState(); rmSync(dumpFile, { force: true });
      const { task } = await api("POST", `/api/bots/${bot.id}/tasks`, {});
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the VM again", threadId: task.threadId });
      const next = computer(await dump());
      expect((await gate(next)).status).toBe(200);
    } finally {
      vmState({ containers: [] }); writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      if (mode === "per-bot") await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
    }
  }, 40_000);

  it.each([["shared", false], ["shared", true], ["per-bot", false], ["per-bot", true]] as const)("keeps a replacement %s VM turn after a late completion (new task: %s)", async (mode, newTask) => {
    vmState();
    await api("PATCH", "/api/config", { localVm: { mode, maxInstances: 2 } });
    const { bot } = await api("POST", "/api/bots", { name: "Late VM completion" });
    try {
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm", browser: false });
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Hold the VM" });
      const first = computer(await dump());
      rmSync(stateFile + ".latecompleted", { force: true });
      rmSync(stateFile + ".completionheld", { force: true });
      rmSync(stateFile + ".releasecompletion", { force: true });
      vmState({ holdCompletion: true, stall: true });
      await until(() => api("GET", "/api/bots?messages=30"), state => JSON.stringify(state).includes("the turn was stopped"));
      await idle(bot.id);
      await until(() => existsSync(stateFile + ".completionheld"), Boolean);
      expect((await gate(first)).status).toBe(401);
      vmState(); rmSync(dumpFile, { force: true });
      const threadId = newTask ? (await api("POST", `/api/bots/${bot.id}/tasks`, {})).task.threadId : bot.threadId;
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "Keep using the VM", threadId });
      const next = computer(await dump());
      expect(existsSync(stateFile + ".latecompleted")).toBe(false);
      writeFileSync(stateFile + ".releasecompletion", "release");
      await until(() => existsSync(stateFile + ".latecompleted"), Boolean);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect((await gate(next)).status).toBe(200);
      expect((await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id).busy).toBe(true);
    } finally {
      writeFileSync(stateFile + ".releasecompletion", "release");
      vmState({ containers: [] }); writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await idle(bot.id);
      await api("DELETE", `/api/bots/${bot.id}`);
      if (mode === "per-bot") await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
      vmState();
    }
  }, 30_000);

  // Linux accepts only its own validated runtime descriptor, which a fixture cannot forge.
  it.skipIf(process.platform === "linux")("mounts a channel speaker's own This computer destination behind the control gate", async () => {
    const { bots, group } = await room();
    mkdirSync(dirname(cuaDescriptor), { recursive: true });
    writeFileSync(cuaDescriptor, JSON.stringify({ mode: "embedded", socketPath: "/fixture/cua.sock", mcpCommand: "/fixture/cua-driver", mcpArgs: ["mcp"], mcpEnv: {} }));
    await appHandsItOver();
    try {
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "local" });
      await send(group.id);
      const sent = await dump() as { systemPrompt: string };
      const c = computer(sent);
      expect(c).toBeTruthy();
      expect(c.env.OMB_CUA_COMMAND).toBe("/fixture/cua-driver");
      expect(c.args.some((arg: string) => arg.includes("container-mcp"))).toBe(false);
      expect(sent.systemPrompt).toContain("You can act on the user's computer");
      expect(sent.systemPrompt).toContain("tell them it is on this computer");
      expect((await gate(c)).status).toBe(200);
      writeFileSync(finishFile, "finish");
      await idle(bots[0].id);
      expect((await gate(c)).status).toBe(401);
      expect(JSON.stringify(await api("GET", "/api/bots?messages=30"))).not.toContain("not available in channels yet");
    } finally {
      rmSync(cuaDescriptor, { force: true });
      await appHandsItOver();
    }
  });

  it("says why This computer cannot mount in a channel instead of dispatching without the promised tools", async () => {
    const { bots, group } = await room();
    await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "local" });
    await send(group.id);
    await until(() => api("GET", "/api/bots?messages=30"), state => JSON.stringify(state).includes(THIS_COMPUTER_NOT_READY));
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
  });

  it.skipIf(process.platform === "linux")("carries the recorded macOS permission failure into the failed turn", async () => {
    const { bots, group } = await room();
    const reason = "embedded host failed: Screen Recording required; grant access in System Settings and restart OpenMausBot";
    mkdirSync(dirname(cuaDescriptor), { recursive: true });
    writeFileSync(cuaDescriptor, JSON.stringify({ mode: "unavailable", reason }), { mode: 0o600 });
    await appHandsItOver();
    try {
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "local" });
      await send(group.id);
      const state = await until(() => api("GET", "/api/bots?messages=30"),
        value => JSON.stringify(value).includes(reason));
      if (process.platform === "darwin") expect(JSON.stringify(state)).toContain("Relaunch OpenMausBot after granting the missing macOS permission");
      await idle(bots[0].id);
      expect(existsSync(dumpFile)).toBe(false);
    } finally {
      rmSync(cuaDescriptor, { force: true });
      await appHandsItOver();
    }
  });

  it("runs a channel speaker's own Cloud destination on its own engine with its Boat, waking it first", async () => {
    const { bots, group } = await room();
    try {
      await api("PUT", "/api/config", { box: { token: "box_fixture" } });
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "cloud" });
      const environmentId = readFileSync(join(fixtureHome, "data", "environment-id"), "utf8").trim();
      const scope = createHash("sha256").update(environmentId).digest("hex").slice(0, 12);
      const prefix = bots[0].id.slice(0, 8).replace(/[^a-z0-9]/g, "");
      const suffix = createHash("sha256").update(bots[0].id).digest("hex").slice(0, 6);
      boatRow = { id: "bx_23456789", name: `ogb-${scope}-${prefix}-${suffix}`, state: "archived" };
      boatCalls.length = 0; boatPrompts.length = 0;
      const onBoat = (sent: any) => computer(sent)?.args?.at(-1) === "computer" && /harness-mcp-proxy/.test(computer(sent).args[0]);
      writeFileSync(finishFile, "finish");
      await send(group.id);
      expect(onBoat(await dump())).toBe(true);
      await idle(bots[0].id);
      expect(boatCalls.some(call => call.path.endsWith("/resume"))).toBe(true);
      expect(boatCalls.filter(call => call.method === "POST" && call.path === "/sandboxes")).toHaveLength(0);
      expect(JSON.stringify(await api("GET", "/api/bots?messages=30"))).not.toContain("not available in channels yet");
      rmSync(dumpFile, { force: true });
      await send(group.id);
      expect(onBoat(await dump())).toBe(true);
      await idle(bots[0].id);
      expect(boatPrompts).toHaveLength(0);
    } finally {
      boatRow = null;
      await stop(group.id);
      await idle(bots[0].id);
      await api("PATCH", `/api/bots/${bots[0].id}`, { computer: "vm" });
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  }, 45_000);

  it("releases a failed readiness claim so the bot and room can run again", async () => {
    const { bots, group } = await room();
    vmState({ failed: true });
    await send(group.id);
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("Fixture desktop unavailable."));
    await idle(bots[0].id);
    vmState();
    await send(group.id);
    const c = computer(await dump());
    expect((await gate(c)).status).toBe(200);
    await stop(group.id); await idle(bots[0].id);
  });
  it("does not dispatch after Stop during readiness and releases the old lease", async () => {
    const { bots, group } = await room();
    vmState({ blocked: true }); rmSync(stateFile + ".entered", { force: true });
    await send(group.id);
    await until(() => existsSync(stateFile + ".entered"), Boolean);
    await stop(group.id);
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    await send(group.id);
    expect(computer(await dump())).toBeTruthy();
    await stop(group.id); await idle(bots[0].id);
  });
  it("does not dispatch after a stall during delayed room setup and the room can run again", async () => {
    const { bots, group } = await room();
    // Park setup in the pre-id quarantine wait, then stall the turn between claim and provider dispatch.
    vmState({ wedgeClear: true }); rmSync(stateFile + ".entered", { force: true }); rmSync(stateFile + ".clearwait", { force: true });
    await send(group.id);
    await until(() => existsSync(stateFile + ".entered"), Boolean);
    // Entry into readiness is not the quarantine: wait until the turn is parked in waitForClear.
    await until(() => existsSync(stateFile + ".clearwait"), Boolean);
    vmState({ wedgeClear: true, stall: true });
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("the turn was stopped"));
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    // The watchdog stopped the turn before dispatch: a stall, not a provider error.
    expect(await roomOutcome(group.id)).toBe("stalled");
    // Wait out the stall's VM-lease grace (OMB_TEST_STALL_RELEASE_MS, 600 ms here) so a later turn can take the VM.
    await new Promise(r => setTimeout(r, 1_500));
    await send(group.id);
    expect(computer(await dump())).toBeTruthy();
    writeFileSync(finishFile, "finish");
    await idle(bots[0].id);
    await stop(group.id); await idle(bots[0].id);
  });
  it("says which limit stopped a rerun room turn that stalled during delayed room setup", async () => {
    const { bots, group } = await room();
    await send(group.id);
    await dump();
    // A restart cuts the running turn; its rerun parks in the pre-id quarantine wait and stalls there.
    await waitForExit(child, { signal: "SIGTERM" });
    vmState({ wedgeClear: true }); rmSync(stateFile + ".clearwait", { force: true }); rmSync(dumpFile, { force: true });
    await startServer();
    await until(() => existsSync(stateFile + ".clearwait"), Boolean);
    vmState({ wedgeClear: true, stall: true });
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("the turn was stopped"));
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    const root = await until(() => readHandoffs(join(fixtureHome, "data")).findLast(node => node.groupId === group.id), node => node?.outcome !== undefined);
    expect(root).toMatchObject({ outcome: "stalled", restarts: 1 });
    expect(root?.result).toContain("No activity for 20 minutes — the turn was stopped");
  });
  it("says which limit stopped a room turn that stalled during VM readiness, though setup ends before the turn has an outcome", async () => {
    const { bots, group } = await room();
    // Park setup in Local VM readiness, before dispatch: the stall revokes the turn's generation, so readiness returns
    // to a setup that is no longer current and ends it without any room outcome.
    vmState({ blocked: true }); rmSync(stateFile + ".entered", { force: true });
    await send(group.id);
    await until(() => existsSync(stateFile + ".entered"), Boolean);
    vmState({ blocked: true, stall: true });
    await until(() => api("GET", "/api/bots?messages=30"), r => JSON.stringify(r).includes("the turn was stopped"));
    vmState();
    await idle(bots[0].id);
    expect(existsSync(dumpFile)).toBe(false);
    const root = await until(() => readHandoffs(join(fixtureHome, "data")).findLast(node => node.groupId === group.id), node => node?.outcome !== undefined);
    expect(root).toMatchObject({ outcome: "stalled" });
    expect(root?.result).toContain("No activity for 20 minutes — the turn was stopped");
  });
  it("revokes the previous member and rejects cross-bot control after a shared desktop handoff", async () => {
    const { bots, group } = await room();
    await send(group.id);
    const first = computer(await dump());
    expect((await gate(first)).status).toBe(200);
    writeFileSync(finishFile, "finish"); await idle(bots[0].id);
    expect((await gate(first)).status).toBe(401);
    rmSync(finishFile, { force: true }); rmSync(dumpFile, { force: true });
    await api("PATCH", `/api/groups/${group.id}`, { defaultResponder: { kind: "member", botId: bots[1].id } });
    await send(group.id);
    const second = computer(await dump());
    expect(second.args).toEqual(first.args);
    expect((await gate(second)).status).toBe(200);
    expect((await gate(first)).status).toBe(401);
    const impersonation = await fetch(second.env.OMB_CONTROL_URL.replace(bots[1].id, bots[0].id), {
      headers: { authorization: `Bearer ${second.env.OMB_CONTROL_TOKEN}` },
    });
    expect(impersonation.status).toBe(403);
    await stop(group.id); await idle(bots[1].id);
  });
  it("denies computer access when an otherwise active speaker's lease expires", async () => {
    const { bots, group } = await room();
    await send(group.id);
    const c = computer(await dump());
    expect((await gate(c)).status).toBe(200);
    vmState({ clockOffset: 31 * 60_000 });
    expect((await gate(c)).status).toBe(401);
    await stop(group.id); await idle(bots[0].id); vmState();
  });

  it("never trips the lazy first-screen-call claim on an eagerly claimed turn", async () => {
    const { bots, group } = await room();
    await send(group.id);
    const c = computer(await dump());
    const body = await (await gate(c)).json();
    expect(body).toEqual({ held: false, helpOpen: false });
    const since = async (takes: number | "") => (await fetch(`${c.env.OMB_CONTROL_URL}&takes=${takes}`, { headers: { authorization: `Bearer ${c.env.OMB_CONTROL_TOKEN}` } })).json() as any;
    const free = await since("");
    expect(free).toEqual({ held: false, helpOpen: false, takeSequence: expect.any(Number), turn: expect.any(Number) });
    const { bot: other } = await api("POST", "/api/bots", { name: "On another computer" });
    await api("PATCH", `/api/bots/${other.id}`, { computer: "cloud" });
    const takeAndHandBack = async (botId: string) => { for (const action of ["take", "release"]) await api("POST", `/api/bots/${botId}/computer/control`, { action }); };
    await takeAndHandBack(other.id);
    expect((await since("")).takeSequence).toBeGreaterThan(free.takeSequence);
    expect(await since(free.takeSequence)).toEqual(free);
    await takeAndHandBack(bots[0].id);
    expect(await since(free.takeSequence)).toEqual({ held: true, helpOpen: false, blockedReason: CONTROL_HANDED_BACK });
    await api("DELETE", `/api/bots/${other.id}`);
    const standing = async (running: number, takes: number) => (await fetch(`${c.env.OMB_CONTROL_URL}&running=${running}&takes=${takes}`, { headers: { authorization: `Bearer ${c.env.OMB_CONTROL_TOKEN}` } })).json();
    const now = await since("");
    expect(await standing(Date.now(), now.takeSequence)).toEqual({ standing: "on" });
    expect(await standing(Date.now(), free.takeSequence)).toEqual({ standing: "person" });
    expect(await standing(free.turn, now.takeSequence)).toEqual({ standing: "ended" });
    await stop(group.id); await idle(bots[0].id);
    expect(await standing(Date.now(), now.takeSequence)).toEqual({ error: expect.any(String) });
  });

  describe("with a 2 s computer wait", () => {
    beforeAll(async () => {
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer(2_000);
    });
    afterAll(async () => {
      await waitForExit(child, { signal: "SIGTERM" });
      await startServer();
    });

    it("parks an eager Auto VM wait and resumes with its computer after the holder stops", async () => {
      vmState({ containers: ["shared"] });
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      const { bot: holder } = await api("POST", "/api/bots", { name: "Eager Auto VM holder", computer: "vm", browser: false });
      const { bot: auto } = await api("POST", "/api/bots", { name: "Eager Auto VM waiter", browser: false });
      try {
        await api("GET", "/api/local-computer");
        await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the shared VM" });
        const mountedHolder = computer(await dump());
        expect((await gate(mountedHolder)).status).toBe(200);
        rmSync(dumpFile, { force: true });
        // The container can stop outside the app while its provider turn still holds the seat.
        vmState({ containers: ["shared"], stopped: ["shared"] });
        await api("POST", `/api/bots/${auto.id}/messages`, { text: "Use the stopped shared VM when available" });
        await until(async () => JSON.stringify((await api("GET", `/api/threads/${auto.threadId}/messages`)).messages)
          .includes("Parked — it continues automatically when the computer is free"), Boolean);
        const parked = await until(() => api("GET", "/api/bots?messages=0"), state => {
          const task = state.bots.find((bot: any) => bot.id === auto.id)?.tasks.find((task: any) => task.threadId === auto.threadId);
          return task?.activity === "parked.computer" || existsSync(dumpFile);
        });
        const task = parked.bots.find((bot: any) => bot.id === auto.id).tasks.find((task: any) => task.threadId === auto.threadId);
        expect(task).toMatchObject({ busy: false, activity: "parked.computer" });
        await new Promise(resolve => setTimeout(resolve, 2_500));
        expect(await activityRows(auto.threadId, "Parked — it continues automatically")).toBe(1);
        expect(existsSync(dumpFile)).toBe(false);
        expect(JSON.parse(readFileSync(stateFile, "utf8")).actions ?? []).toEqual([]);
        await api("POST", `/api/bots/${holder.id}/interrupt`, { threadId: holder.threadId });
        await idle(holder.id);
        const resumed = await dump();
        expect(computer(resumed)).toBeTruthy();
        expect(resumed).toMatchObject({ prompt: { message: { content: expect.stringContaining("Continue the task that parked waiting for it") } } });
        expect(JSON.parse(readFileSync(stateFile, "utf8")).actions).toEqual([{ action: "start", target: "shared" }]);
        expect((await gate(computer(resumed))).status).toBe(200);
      } finally {
        for (const bot of [auto, holder]) {
          await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
          await idle(bot.id);
          await api("DELETE", `/api/bots/${bot.id}`);
        }
        vmState();
      }
    }, 60_000);

    it("keeps a turn parked while a person holds the shared VM, and resumes it on the hand-back", async () => {
      vmState({ containers: ["shared"], stopped: ["shared"] });
      rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      const { bot } = await api("POST", "/api/bots", { name: "Parked behind a person", computer: "vm", browser: false });
      try {
        await api("GET", "/api/local-computer");
        await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "take" });
        await api("POST", `/api/bots/${bot.id}/messages`, { text: "Use the shared VM after the person" });
        await until(() => activityRows(bot.threadId, "Parked — it continues automatically"), count => count === 1);
        await new Promise(resolve => setTimeout(resolve, 2_500));
        expect(await activityRows(bot.threadId, "Waiting for its turn on this computer")).toBe(1);
        expect(await activityRows(bot.threadId, "Parked — it continues automatically")).toBe(1);
        expect(existsSync(dumpFile)).toBe(false);
        const root = readHandoffs(join(fixtureHome, "data")).findLast(node => node.threadId === bot.threadId)!;
        const db = new DatabaseSync(join(fixtureHome, "data", "runtime.db"), { readOnly: true });
        try {
          expect((db.prepare("SELECT detail FROM assignment_events WHERE assignment_id = ? AND kind = 'held'").all(root.id) as Array<{ detail: string }>).at(-1)?.detail)
            .toBe("waiting for the computer it needs, which another turn or a person is using");
        } finally { db.close(); }
        await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" });
        expect(await dump()).toMatchObject({ prompt: { message: { content: expect.stringContaining("Continue the task that parked waiting for it") } } });
      } finally {
        await api("POST", `/api/bots/${bot.id}/computer/control`, { action: "release" });
        await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
        await idle(bot.id);
        await api("DELETE", `/api/bots/${bot.id}`);
        vmState();
      }
    }, 60_000);

    it("tells a waiting turn its queue place without naming the private task that holds the computer, then parks it without a failure", async () => {
      vmState({ callWaitMs: 500 }); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
      const { bot: holder } = await api("POST", "/api/bots", { name: "Payroll Holder", computer: "vm", browser: false });
      const { bot: auto } = await api("POST", "/api/bots", { name: "Queued Auto", browser: false });
      const secret = "Private payroll review";
      try {
        await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot when free" });
        const autoComputer = computer(await dump());
        rmSync(dumpFile, { force: true });
        const { task } = await api("POST", `/api/bots/${holder.id}/tasks`, { title: secret });
        await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM", threadId: task.threadId });
        expect((await gate(computer(await dump()))).status).toBe(200);

        const busy = await check(autoComputer);
        expect(busy.blockedReason).toMatch(/^Another thread is using this computer\. This call was not performed\. No screen or app state was checked\. This turn is 1st in line/);
        // Long enough to sit out the rest of the 2 s.
        vmState();
        const parked = await check(autoComputer);
        expect(parked.blockedReason).toBe("This turn waited 2 seconds for this computer without getting it, so this call was NOT performed. Stop calling the computer tools now; nothing is broken.");
        for (const said of [busy.blockedReason, parked.blockedReason]) {
          expect(said).not.toContain(secret);
          expect(said).not.toContain("Payroll Holder");
          expect(said).not.toMatch(/could not be started|could not claim/);
        }
        // The person still sees who held it.
        expect(await activityRows(auto.threadId, "Payroll Holder")).toBeGreaterThan(0);
      } finally {
        writeFileSync(finishFile, "finish");
        for (const bot of [auto, holder]) { await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id); await api("DELETE", `/api/bots/${bot.id}`); }
        vmState();
      }
    }, 60_000);
  });

  it("runs a screen-less Auto turn to completion while another thread holds the Local VM (issue #1361 AC1)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: holder } = await api("POST", "/api/bots", { name: "VM holder" });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Screen-less Auto" });
    try {
      await api("PATCH", `/api/bots/${holder.id}`, { computer: "vm" });
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM" });
      await until(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === holder.id)?.busy, Boolean);
      // The dump file is shared with the holder: consume it so the check below reads the Auto turn's own mount.
      await dump();
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "No screen work today" });
      expect(computer(await dump())).toBeTruthy();
      await until(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === auto.id)?.busy, Boolean);
      writeFileSync(finishFile, "finish");
      await idle(auto.id); await idle(holder.id);
      const state = await api("GET", "/api/bots?messages=30");
      const activities = (botId: string) => (state.bots.find((b: any) => b.id === botId)?.messages ?? [])
        .filter((m: any) => m.kind === "activity")
        .map((m: any) => m.tool?.name ?? "");
      expect(activities(auto.id).join("|")).not.toContain("Waiting for its turn");
      expect(activities(holder.id).join("|")).not.toContain("Waiting for its turn");
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await api("POST", `/api/bots/${holder.id}/interrupt`, {});
      await idle(auto.id); await idle(holder.id);
      await api("DELETE", `/api/bots/${auto.id}`); await api("DELETE", `/api/bots/${holder.id}`);
    }
  });

  it("claims a lazily attached Auto VM on the first screen call and proceeds on release (issue #1361 AC2)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Steering Auto" });
    const { bot: holder } = await api("POST", "/api/bots", { name: "VM holder" });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("PATCH", `/api/bots/${holder.id}`, { computer: "vm" });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot when free" });
      const autoComputer = computer(await dump());
      expect(autoComputer).toBeTruthy();
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM" });
      // busy flips before setup claims the VM; the fresh dump (written after the eager claim and mount) is the sync point.
      const holderComputer = computer(await dump());
      expect(holderComputer).toBeTruthy();
      expect((await gate(holderComputer)).status).toBe(200);
      vmState({ callWaitMs: 1_000 });
      const started = Date.now();
      const first = await check(autoComputer);
      expect(first.held).toBe(true);
      expect(first.blockedReason).toMatch(/^Another thread is using this computer\. This call was not performed\. No screen or app state was checked\. This turn is 1st in line/);
      expect(first.blockedReason).not.toContain("VM holder");
      expect(controlRefusal(first)).not.toBe(CONTROL_REFUSAL_PLAIN);
      expect(Date.now() - started).toBeGreaterThanOrEqual(800);
      await until(async () => {
 const state = await api("GET", "/api/bots?messages=30");
        return (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
          .some((m: any) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith("Waiting for its turn on this computer"));
      }, Boolean);
      await api("POST", `/api/bots/${holder.id}/interrupt`, {}); await idle(holder.id);
      await until(async () => {
        const state = await api("GET", "/api/bots?messages=30");
        return (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
          .some((m: any) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith("Computer free"));
      }, Boolean);
      expect(await check(autoComputer)).toEqual({ held: false, helpOpen: false });
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await api("POST", `/api/bots/${holder.id}/interrupt`, {});
      await idle(auto.id); await idle(holder.id);
      await api("DELETE", `/api/bots/${auto.id}`); await api("DELETE", `/api/bots/${holder.id}`);
    }
  });

  it("says its own desktop is not ready, not that another thread has it, while nobody holds it", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Slow desktop Auto", browser: false });
    try {
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot" });
      const autoComputer = computer(await dump());
      vmState({ blockedTarget: "shared", callWaitMs: 500 });
      const first = await check(autoComputer);
      expect(first.blockedReason).toMatch(/^This computer is not ready for this turn yet, so this call was NOT performed\./);
      expect(first.blockedReason).not.toContain("Another thread");
    } finally {
      vmState();
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await idle(auto.id);
      await api("DELETE", `/api/bots/${auto.id}`);
    }
  });

  it("stops saying another thread has it once the turn holds the seat and only its desktop is still getting ready", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Seated slow Auto", browser: false });
    const { bot: holder } = await api("POST", "/api/bots", { name: "VM holder", computer: "vm", browser: false });
    try {
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot when free" });
      const autoComputer = computer(await dump());
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM" });
      expect((await gate(computer(await dump()))).status).toBe(200);
      vmState({ callWaitMs: 500 });
      expect((await check(autoComputer)).blockedReason).toMatch(/^Another thread is using this computer\./);
      vmState({ blockedTarget: "shared", callWaitMs: 500 });
      await api("POST", `/api/bots/${holder.id}/interrupt`, {}); await idle(holder.id);
      await until(() => activityRows(auto.threadId, "Computer free"), count => count > 0);
      const seated = await check(autoComputer);
      expect(seated.blockedReason).toMatch(/^This computer is not ready for this turn yet, so this call was NOT performed\. It may still be starting/);
    } finally {
      vmState();
      writeFileSync(finishFile, "finish");
      for (const bot of [auto, holder]) { await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id); await api("DELETE", `/api/bots/${bot.id}`); }
    }
  });

  it("answers with the person's hold, not another thread, when a person takes the shared VM during a queued call", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Person-blocked Auto", browser: false });
    const { bot: holder } = await api("POST", "/api/bots", { name: "VM holder", computer: "vm", browser: false });
    try {
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot when free" });
      const autoComputer = computer(await dump());
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM" });
      expect((await gate(computer(await dump()))).status).toBe(200);
      const waiting = check(autoComputer);
      await until(() => activityRows(auto.threadId, "Waiting for its turn on this computer"), count => count > 0);
      await api("POST", `/api/bots/${holder.id}/computer/control`, { action: "take" });
      expect(await waiting).toMatchObject({ held: true, reason: "person" });
    } finally {
      await api("POST", `/api/bots/${holder.id}/computer/control`, { action: "release" });
      writeFileSync(finishFile, "finish");
      for (const bot of [auto, holder]) { await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id); await api("DELETE", `/api/bots/${bot.id}`); }
    }
  });

  it("does not perform a queued call after a person took the shared VM and handed it back at once while it waited", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Handed-back Auto", browser: false });
    const { bot: holder } = await api("POST", "/api/bots", { name: "VM holder", computer: "vm", browser: false });
    try {
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Click when free" });
      const autoComputer = computer(await dump());
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${holder.id}/messages`, { text: "Hold the VM" });
      expect((await gate(computer(await dump()))).status).toBe(200);
      const waiting = check(autoComputer);
      await until(() => activityRows(auto.threadId, "Waiting for its turn on this computer"), count => count > 0);
      await api("POST", `/api/bots/${holder.id}/computer/control`, { action: "take" });
      await api("POST", `/api/bots/${holder.id}/computer/control`, { action: "release" });
      await api("POST", `/api/bots/${holder.id}/interrupt`, {});
      expect(await waiting).toEqual({ held: true, helpOpen: false, blockedReason: CONTROL_HANDED_BACK });
    } finally {
      await api("POST", `/api/bots/${holder.id}/computer/control`, { action: "release" });
      writeFileSync(finishFile, "finish");
      for (const bot of [auto, holder]) { await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle(bot.id); await api("DELETE", `/api/bots/${bot.id}`); }
    }
  });

  it("ends the turn with a terminal error after a rejected lazy claim (issues #1361 F1, #1369)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: chief } = await api("POST", "/api/bots", { name: "Rejected claim chief" });
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Rejected claim Auto" });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Use the VM when it is ready" });
      const autoComputer = computer(await dump());
      expect(autoComputer).toBeTruthy();
      // The VM dies between dispatch and the first screen call, after bindTurnComputer left an entry behind.
      vmState({ failed: true });
      const refused = { held: true, helpOpen: false,
        blockedReason: expect.stringMatching(/^This turn could not claim the Local VM \(.+\)\. This call was not performed\. Do not retry computer work in this turn/) };
      const first = await check(autoComputer);
      expect(first).toEqual(refused);
      expect(first.blockedReason).not.toContain("Another thread");
      await until(async () => {
        const state = await api("GET", "/api/bots?messages=30");
        return (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
          .some((m: any) => m.kind === "activity" &&
            String(m.tool?.name ?? "").startsWith("error: computer unavailable — the Local VM could not be claimed for this turn"));
      }, Boolean);
      await idle(auto.id);
      const incidents = await until(async () => {
        const state = await api("GET", "/api/bots?messages=0");
        const thread = state.bots.find((b: any) => b.id === chief.id)?.tasks?.find((t: any) => t.title === "Problems to look at");
        return thread ? (await api("GET", `/api/threads/${thread.threadId}/messages?limit=100`)).messages : null;
      }, (msgs: any) => Array.isArray(msgs) && msgs.some((m: any) =>
        m.kind === "activity" && String(m.tool?.name ?? "").includes(" hit a problem: ")));
      const chips = incidents.filter((m: any) => m.kind === "activity" && String(m.tool?.name ?? "").includes(" hit a problem: "));
      expect(chips).toHaveLength(1);
      expect(String(chips[0]?.tool?.name)).toContain("computer unavailable — the Local VM could not be claimed for this turn");
      expect(chips[0]?.threadRef?.botId).toBe(auto.id);
      expect((await gate(autoComputer)).status).toBe(401);
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await idle(auto.id);
      await api("DELETE", `/api/bots/${auto.id}`);
      await api("POST", `/api/bots/${chief.id}/interrupt`, {}); await idle(chief.id);
      await api("DELETE", `/api/bots/${chief.id}`);
    }
  });

  it("lets an uncontended first screen call through with an honest answer (issue #1361 AC3)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Free VM Auto" });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Take a screenshot" });
      const autoComputer = computer(await dump());
      expect(autoComputer).toBeTruthy();
      expect(await (await gate(autoComputer)).json()).toEqual({ held: false, helpOpen: false });
      const state = await api("GET", "/api/bots?messages=30");
      const activities = (state.bots.find((b: any) => b.id === auto.id)?.messages ?? [])
        .filter((m: any) => m.kind === "activity").map((m: any) => m.tool?.name ?? "");
      expect(activities.join("|")).not.toContain("Waiting for its turn");
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await idle(auto.id);
      await api("DELETE", `/api/bots/${auto.id}`);
    }
  });

  it("releases everything a rejected lazy claim took, so the next turn gets the VM (issue #1361 F2)", async () => {
    vmState(); rmSync(dumpFile, { force: true }); rmSync(finishFile, { force: true });
    const { bot: auto } = await api("POST", "/api/bots", { name: "Rejected then idle" });
    const { bot: next } = await api("POST", "/api/bots", { name: "Next VM user" });
    try {
      await api("PATCH", `/api/bots/${auto.id}`, { browser: false });
      await api("PATCH", `/api/bots/${next.id}`, { computer: "vm" });
      await api("POST", `/api/bots/${auto.id}/messages`, { text: "Use the VM" });
      const autoComputer = computer(await dump());
      vmState({ failed: true });
      expect((await (await gate(autoComputer)).json() as any).held).toBe(true);
      vmState();
      rmSync(dumpFile, { force: true });
      await api("POST", `/api/bots/${next.id}/messages`, { text: "Hold the VM" });
      expect(computer(await dump())).toBeTruthy();
      await until(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === next.id)?.busy, Boolean);
      const state = await api("GET", "/api/bots?messages=30");
      const activities = (state.bots.find((b: any) => b.id === next.id)?.messages ?? [])
        .filter((m: any) => m.kind === "activity").map((m: any) => m.tool?.name ?? "");
      expect(activities.join("|")).not.toContain("Waiting for its turn");
    } finally {
      writeFileSync(finishFile, "finish");
      await api("POST", `/api/bots/${auto.id}/interrupt`, {}); await api("POST", `/api/bots/${next.id}/interrupt`, {});
      await idle(auto.id); await idle(next.id);
      await api("DELETE", `/api/bots/${auto.id}`); await api("DELETE", `/api/bots/${next.id}`);
    }
  });
  it.each(["timeout", "stall"])("releases %s bookkeeping after the interrupt grace period", async (failure) => {
    const { bots, group } = await room();
    vmState({ timeout: failure === "timeout" });
    await send(group.id);
    const c = computer(await dump());
    if (failure === "stall") vmState({ stall: true });
    await idle(bots[0].id);
    expect((await gate(c)).status).toBe(401);
    if (failure === "stall") expect(await roomOutcome(group.id)).toBe("stalled");
    await api("PATCH", "/api/config", { localVm: { mode: "per-bot", maxInstances: 2 } });
    vmState({ noContainers: true });
    await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
    vmState();
  });
});
