import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

it("after a restart, typing in a blank chat starts its engine from the bot's kept launch, the send runs in it, and the conversation never shows before it", async () => {
  const fixture = await launchVerificationServer();
  const { dataDir, url, logPath } = fixture.info;
  let server: ChildProcess | undefined;
  const launchesFile = join(dataDir, "launches.jsonl");
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const value = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(value).slice(0, 300)}`).toBe(true);
    return value;
  };
  const control = async (...args: string[]) => await runControlOmb([...args, "--url", url]) as any;
  const launches = () => (existsSync(launchesFile) ? readFileSync(launchesFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [])
    .filter((launch: { argv: string[] }) => launch.argv.includes("--input-format")) as Array<{ pid: number; argv: string[] }>;
  const start = async () => {
    const log = openSync(logPath, "a", 0o600);
    const env = { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), OMB_ENGINE_PRESTART: "unmetered", FAKE_CLAUDE_LAUNCHES: launchesFile,
      FAKE_CLAUDE_MCP_RECONNECT: join(dataDir, "relists.jsonl"), FAKE_CLAUDE_STARTUP_MS: "800" };
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: fileURLToPath(new URL("..", import.meta.url)), env, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(async () => { try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; } }, { timeout: 30_000 }).toBe(true);
  };
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    await start();
    const { bot } = await control("new-bot", "--name", "First message bot");
    await control("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "BEFORE_RESTART");
    expect((await control("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30")).status).toBe("settled");
    await expect.poll(() => existsSync(join(dataDir, "engine-launches.json")), { timeout: 10_000 }).toBe(true);
    await waitForExit(server, { signal: "SIGTERM" });
    await start();

    const frames: string[] = [];
    const stream = new AbortController();
    void fetch(`${url}/api/events`, { headers: { origin: url, accept: "text/event-stream" }, signal: stream.signal }).then(async (response) => {
      const reader = response.body!.getReader();
      for (;;) { const { value, done } = await reader.read(); if (done) return; frames.push(Buffer.from(value).toString("utf8")); }
    }).catch(() => {});
    const key = randomUUID();
    const threadId = (await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key, select: false, prepare: true })).prepared as string;
    expect(typeof threadId).toBe("string");
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect((await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id).tasks.map((task: any) => task.threadId)).not.toContain(threadId);
    expect(frames.join("").split("\n").filter((line) => line.includes(threadId)), "no live frame names the conversation made ahead").toEqual([]);

    const landed = await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: key });
    expect(landed.bot.threadId).toBe(threadId);
    await control("send", "--bot", bot.id, "--task", threadId, "--text", "FIRST_AFTER_RESTART");
    expect((await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30")).status).toBe("settled");
    await expect.poll(() => {
      try { return readFileSync(join(dataDir, "native", `${threadId}.ndjson`), "utf8").includes('"took":"prestarted"'); } catch { return false; }
    }, { timeout: 10_000 }).toBe(true);
    const native = readFileSync(join(dataDir, "native", `${threadId}.ndjson`), "utf8");
    expect(native, "the first message ran in the engine started while it was typed").toContain('"took":"prestarted"');
    const perf = (await api("GET", "/api/diagnostics/performance")).text as string;
    expect(perf.split("\n").find((line) => line.includes(threadId))).toMatch(/prestarted start: driver \d+ms, firstToken/);

    const running = () => new Set(launches().filter((launch) => alive(launch.pid)).map((launch) => launch.pid));
    const before = running();
    const unused = (await api("POST", `/api/bots/${bot.id}/tasks`, { sendId: randomUUID(), select: false, prepare: true })).prepared as string;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const started = [...running()].filter((pid) => !before.has(pid));
    expect(started.length).toBeGreaterThan(0);
    expect(await api("DELETE", `/api/bots/${bot.id}/prepared-tasks/${unused}`)).toEqual({ discarded: true });
    await expect.poll(() => started.filter(alive), { timeout: 15_000, interval: 250 }).toEqual([]);
    stream.abort();
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 150_000);
