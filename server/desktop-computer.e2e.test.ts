// Only the desktop app's own server may use this computer. A second OpenMausBot server on the same computer (a copy run
// from source, a demo) finds the app's driver record on disk, in the folder the app keeps it in, and still never mounts
// this computer or drives it; the app's own server, which hears the record over its parent port, still can.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { writeFileAtomic } from "./atomic.ts";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { runRoomHandoffAgent } from "./testing/room-handoff-agent.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NOT_THE_APP = "Only the OpenMausBot app on this computer can let a bot use it.";

describe("this computer belongs to the desktop app's own server", () => {
  let home = "";
  let data = "";
  let ui = "";
  let stateFile = "";
  let dumpFile = "";
  let finishFile = "";
  let output = "";
  let child: ChildProcess | null = null;
  let base = "";
  const record = { mode: "embedded", status: "ready", socketPath: "", mcpCommand: "/fixture/cua-driver", mcpArgs: ["mcp"], mcpEnv: {} };

  const resetTurn = () => {
    writeFileAtomic(stateFile, JSON.stringify({ noContainers: true }));
    rmSync(dumpFile, { force: true });
    rmSync(finishFile, { force: true });
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const apiOk = async (method: string, path: string, body?: unknown) => {
    const result = await api(method, path, body);
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(400);
    return result.body;
  };
  async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
    const end = Date.now() + 20_000;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() >= end) throw new Error(`Fixture wait expired: ${JSON.stringify(value)}\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
  const dump = (): Promise<any> => until((): any => {
    if (!existsSync(dumpFile)) return null;
    try { return JSON.parse(readFileSync(dumpFile, "utf8")); } catch { return null; }
  }, Boolean);
  const threadState = (botId: string, threadId: string) =>
    api("GET", "/api/bots?messages=0").then(({ body }) =>
      body.bots.find((bot: any) => bot.id === botId)?.tasks.find((task: any) => task.threadId === threadId));
  const idle = (botId: string, threadId: string) => until(() => threadState(botId, threadId), task => Boolean(task) && !task.busy);
  const rows = async (threadId: string) =>
    ((await apiOk("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[])
      .map((message) => String(message.tool?.name ?? message.text ?? ""));

  /** `desktop`: launched as the app launches its own server, hearing the driver record over the parent port. */
  async function start(desktop: boolean, env: Record<string, string> = {}) {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    output = "";
    const hooks = ["--import", pathToFileURL(join(ROOT, "server/testing/group-local-vm-hooks.mjs")).href,
      ...(desktop ? ["--import", pathToFileURL(join(ROOT, "server/testing/desktop-parent.mjs")).href] : [])];
    const proc = spawn(process.execPath, [...hooks, join(ROOT, "server/index.ts")], {
      cwd: ROOT, env: {
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
        PATH: dirname(process.execPath), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, OMB_DATA_DIR: data,
        APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata"),
        TEMP: home, TMP: home, TMPDIR: home,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_STATIC_DIR: ui, OMB_TEST_VM_STATE: stateFile,
        // The app's record, where the app keeps it and where this server is pointed: neither lets it in.
        OMB_USER_DATA: join(home, "user-data"),
        ...(desktop ? { OMB_TEST_DESKTOP_CUA_CONNECTION: join(home, "user-data", "cua-connection.json") } : {}),
        ...env,
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    proc.stdout!.on("data", chunk => { output += chunk; });
    proc.stderr!.on("data", chunk => { output += chunk; });
    await until(async () => {
      if (proc.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
      try { return (await fetch(base + "/api/health")).ok; } catch { return false; }
    }, Boolean);
    const seeded = (await apiOk("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.chiefOfStaff);
    if (seeded) await apiOk("PATCH", `/api/bots/${seeded.id}`, { chiefOfStaff: false });
  }
  async function stop() {
    if (!child) return;
    const proc = child;
    child = null;
    writeFileSync(finishFile, "finish");
    await waitForExit(proc, { signal: "SIGTERM" });
  }
  const itHost = process.platform === "linux" ? it.skip : it;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "omb-desktop-computer-"));
    data = join(home, "data");
    ui = join(home, "static");
    stateFile = join(home, "vm.json");
    dumpFile = join(home, "dump.json");
    finishFile = join(home, "finish");
    record.socketPath = join(home, "cua.sock");
    mkdirSync(data);
    mkdirSync(join(ui, "assets"), { recursive: true });
    writeFileSync(join(ui, "index.html"), "<title>Desktop computer</title>");
    writeFileSync(join(ui, "assets", "test.css"), "body{}");
    for (const folder of [join(home, "user-data"), join(home, "Library", "Application Support", "OpenMausBot")]) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, "cua-connection.json"), JSON.stringify(record), { mode: 0o600 });
    }
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: {
      driver: "claudeAgent", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") },
      environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP: dumpFile, FAKE_CLAUDE_SLOW_FINISH_GATE: finishFile },
    } } }));
  });
  afterAll(async () => {
    await stop();
    if (home) await removeTempDir(home);
  });
  afterEach(async () => { await stop(); resetTurn(); });

  it("a server the app did not launch mounts no computer on Auto, though the app's record is on disk", async () => {
    await start(false);
    const { bot } = await apiOk("POST", "/api/bots", { name: "Second Server Bot" });
    const { task } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
    resetTurn();
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Plan my week using my calendar.", threadId: task.threadId });
    const sent = await dump();
    expect(sent.mcpConfig?.mcpServers?.computer).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain("/fixture/cua-driver");
    writeFileSync(finishFile, "finish");
    await idle(bot.id, task.threadId);
  });

  it("a server the app did not launch refuses this computer even when the person picks it, in plain words", async () => {
    await start(false);
    const { bot } = await apiOk("POST", "/api/bots", { name: "Second Server Pin Bot" });
    const { task } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
    await apiOk("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { surface: "local" });
    resetTurn();
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on this computer.", threadId: task.threadId });
    const failed = await until(() => rows(task.threadId), (lines) => lines.some((line) => line.includes(NOT_THE_APP)));
    expect(failed.join("\n")).not.toMatch(/CUA|Cua Driver|DevTools|descriptor/);
    expect(existsSync(dumpFile)).toBe(false);
    await idle(bot.id, task.threadId);
  });

  itHost("the app's own server still uses this computer, from the record the app hands it", async () => {
    await start(true);
    const { bot } = await apiOk("POST", "/api/bots", { name: "Desktop Server Bot" });
    const { task } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
    await apiOk("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { surface: "local" });
    resetTurn();
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on this computer.", threadId: task.threadId });
    const sent = await dump();
    expect(sent.mcpConfig.mcpServers.computer.env.OMB_CUA_COMMAND).toBe("/fixture/cua-driver");
    writeFileSync(finishFile, "finish");
    await idle(bot.id, task.threadId);
  });

  it.skipIf(process.platform !== "linux")("keeps the Hyprland diagnostic in computer choices, tool refusal and pinned startup", async () => {
    const reason = "To use This computer on Omarchy, install and enable cua-hyprland-plugin, reload Hyprland, then try again (Cua's Omarchy guide: https://cua.ai/docs/cua-sdk/guides/omarchy).";
    writeFileSync(join(home, "user-data", "cua-connection.json"), JSON.stringify({
      schemaVersion: 1, mode: "unavailable", platform: "linux", enabled: false, status: "unavailable",
      reasonCode: "linux-hyprland-plugin-required", message: reason, compositor: "hyprland", ownerPid: process.pid,
    }));
    await start(true, { FAKE_CLAUDE_TEXT_DUMP: join(home, "text-dump.json") });
    const { bot } = await apiOk("POST", "/api/bots", { name: "Hyprland diagnostic" });
    await apiOk("PATCH", `/api/bots/${bot.id}`, { browser: false });
    const { task: pinned } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
    await apiOk("PATCH", `/api/bots/${bot.id}/tasks/${pinned.threadId}`, { surface: "local" });
    resetTurn();
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Open this computer.", threadId: pinned.threadId });
    const failure = await until(async () =>
      (await apiOk("GET", `/api/threads/${pinned.threadId}/messages?limit=100`)).messages.find((message: any) => message.turnSucceeded === false), Boolean);
    await idle(bot.id, pinned.threadId);
    expect(existsSync(dumpFile)).toBe(false);
    const computers = await apiOk("GET", "/api/computers/bots");
    expect(computers.rows.find((row: any) => row.botId === bot.id && row.threadId === pinned.threadId)).toMatchObject({ kind: "local", state: "unreachable" });

    const { task } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
    resetTurn();
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Check the computer choices.", threadId: task.threadId });
    const sent = await until<any>(async () => {
      const value = await dump();
      return value.mcpConfig?.mcpServers?.agents?.env?.OMB_THREAD_ID === task.threadId ? value : null;
    }, Boolean);
    expect(sent.mcpConfig.mcpServers.computer).toBeUndefined();
    const headers = { authorization: `Bearer ${sent.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN}`, "content-type": "application/json" };
    const listing = await fetch(base + "/api/internal/computer/select", { headers });
    const options = await listing.json() as any;
    const local = options.options.find((option: any) => option.surface === "local");
    expect(local).toMatchObject({ available: false, ready: false, canStart: false, canCreate: false });
    const selected = await fetch(base + "/api/internal/computer/select", { method: "POST", headers, body: JSON.stringify({ surface: "local" }) });
    const refusal = await selected.json() as any;
    expect(selected.status, JSON.stringify(refusal)).toBe(409);

    const planPath = join(home, "diagnostic-plan.json");
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps: [
      { tool: "select_computer", arguments: { surface: "local" }, expectError: true },
    ], reply: "Computer selection refused." } }));
    await runRoomHandoffAgent([], planPath, undefined, { integration: sent.mcpConfig.mcpServers.agents, system: "Fixture" });
    const evidence = JSON.parse(readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim());
    const tool = evidence.evidence.find((row: any) => row.step?.tool === "select_computer").response.result;
    expect(tool.isError).toBe(true);
    writeFileSync(finishFile, "finish");
    await idle(bot.id, task.threadId);
    expect({ localReason: local.reason, refusal: refusal.error, toolText: tool.content[0].text, failure }).toMatchObject({
      localReason: `OpenMausBot can't use this computer yet — ${reason}`,
      refusal: `OpenMausBot can't use this computer yet — ${reason}`,
      toolText: `OpenMausBot can't use this computer yet — ${reason}`,
      failure: { tool: { unsent: true, place: { state: "place-failed", source: "pin",
        params: { cause: `OpenMausBot can't use this computer yet — ${reason}` } } } },
    });
  });
});
