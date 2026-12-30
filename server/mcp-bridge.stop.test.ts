import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CONTROL_ACT_WITHIN_MS, CONTROL_CALL_LATE, CONTROL_CALL_STOPPED, CONTROL_CALL_STOPPED_BY_PERSON, CONTROL_CALL_WITHDRAWN, CONTROL_REFUSAL_PLAIN, CONTROL_TURN_ENDED, CONTROL_UNCONFIRMED } from "./control-client.ts";
import { WATCH_EVERY_MS } from "./mcp-call-watch.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

const homes: string[] = [];
const bridges: ChildProcessWithoutNullStreams[] = [];
const apps: Server[] = [];

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => waitForExit(bridge, { signal: "SIGKILL" })));
  for (const app of apps.splice(0)) { app.closeAllConnections(); app.close(); }
  await Promise.all(homes.splice(0).map(removeTempDir));
});

/** Takes calls like Cua Driver 0.79.3: one at a time, a cancel ends the running one without an answer, and the next call is
 * refused once while that one still stops. `queues`: like 0.63, which ignores a cancel and queues calls. A call named "long"
 * runs until it is cancelled or the file "free" is there. */
const DRIVER = `
import { appendFileSync, existsSync } from "node:fs";
import readline from "node:readline";
const [log, free, queues] = process.argv.slice(2);
const note = (line) => appendFileSync(log, line + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
let running = null, stopping = false;
const waiting = [];
const start = (id, name) => {
  running = { id, name };
  note("begin " + name);
  const look = () => {
    if (running?.id !== id) return;
    if (name === "long" && !existsSync(free)) return void setTimeout(look, 5);
    running = null;
    note("end " + name);
    send({ id, result: { content: [{ type: "text", text: name }] } });
    if (waiting.length) start(...waiting.shift());
  };
  look();
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } } });
  if (method === "tools/list") return send({ id, result: { tools: [] } });
  if (method === "notifications/cancelled") {
    note("cancel " + params.requestId);
    if (!queues && running?.id === params.requestId) { running = null; stopping = true; }
    return;
  }
  if (method !== "tools/call") return;
  if (queues && running) return void waiting.push([id, params.name]);
  if (running || stopping) {
    stopping = false;
    return send({ id, error: { code: -32000, message: (running ? "A call is in progress" : "Previous call still stopping") + ". No actions queued." } });
  }
  start(id, params.name);
}).on("close", () => { note("closed"); process.exit(0); });
`;

async function connected(options: { stopsCalls?: boolean; queues?: boolean; respawn?: string; gated?: boolean } = {}) {
  const { stopsCalls = true, queues = false, respawn = "", gated = true } = options;
  const home = mkdtempSync(join(tmpdir(), "omb-bridge-stop-"));
  homes.push(home);
  const [log, free, later, driver, entry] = ["driver.log", "free", "later", "driver.mjs", "bridge.ts"].map((name) => join(home, name)) as [string, string, string, string, string];
  const app = { held: false, ended: false, silent: false, takes: 0, turn: 1, beforeSecondAnswer: () => {}, asked: [] as Record<string, string>[], journal: [] as unknown[] };
  const server = createServer((request, response) => {
    const asks = Object.fromEntries(new URL(request.url!, "http://app").searchParams);
    if (request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; }).on("end", () => { app.journal.push(JSON.parse(body).tool); response.end("{}"); });
      return;
    }
    app.asked.push(asks);
    if (app.silent) return void request.socket.destroy();
    if (app.ended) return void response.writeHead(401).end();
    if (/^\d+$/.test(asks.takes ?? "") && !("running" in asks)) app.beforeSecondAnswer();
    const person = app.held || (Number(asks.takes) < app.takes && asks.takes !== "");
    response.end(JSON.stringify("running" in asks ? { standing: person ? "person" : "on" }
      : person ? { held: true, helpOpen: false, reason: "person" } : { held: false, helpOpen: false, takeSequence: app.takes, turn: app.turn }));
  });
  apps.push(server);
  await new Promise<void>((settle) => server.listen(0, "127.0.0.1", settle));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  writeFileSync(driver, DRIVER);
  writeFileSync(log, "");
  writeFileSync(entry, `
import { existsSync } from "node:fs";
const start = globalThis.setTimeout, clock = Date.now;
Date.now = () => clock() + (existsSync(${JSON.stringify(later)}) ? ${CONTROL_ACT_WITHIN_MS + 1} : 0);
globalThis.setTimeout = (run, ms, ...rest) => start(run, ms === ${WATCH_EVERY_MS} && run.name === "look" ? 20 : ms, ...rest);
const { runMcpBridge } = await import(${JSON.stringify(pathToFileURL(resolve("server/mcp-bridge.ts")).href)});
const pair = { url: ${JSON.stringify(url)}, token: "fixture" };
runMcpBridge({ command: process.execPath, args: ${JSON.stringify([driver, log, free, ...(queues ? ["queues"] : [])])}, label: "fake", ${gated ? "gate: pair, journal: pair," : ""} ${stopsCalls ? "stopsCalls: true," : ""} ${respawn} });
`);
  const bridge = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", entry], { cwd: resolve("."), stdio: "pipe" });
  bridges.push(bridge);
  const frames: any[] = [];
  createInterface({ input: bridge.stdout }).on("line", (line) => { frames.push(JSON.parse(line)); });
  const write = (frame: object) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const answers = (id: number) => frames.filter((frame) => frame.id === id).map((frame) => frame.result?.content?.[0]?.text ?? "answered");
  const answered = (id: number, ...texts: string[]) => vi.waitFor(() => expect(answers(id)).toEqual(texts), 10_000);
  const acted = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  write({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent", version: "1" } } });
  await answered(1, "answered");
  return {
    app, bridge, answers, answered, acted,
    did: (...lines: string[]) => vi.waitFor(() => expect(acted()).toEqual(lines), 10_000),
    call: (id: number, name: string) => write({ id, method: "tools/call", params: { name, arguments: {} } }),
    list: (id: number) => write({ id, method: "tools/list" }),
    cancel: (requestId: number) => write({ method: "notifications/cancelled", params: { requestId } }),
    letGo: () => writeFileSync(free, ""),
    passFiveSeconds: () => writeFileSync(later, ""),
  };
}

describe("a call under way", () => {
  it("ends when the agent cancels it, with one answer, and the next call acts", async () => {
    const { call, cancel, did, answered, answers, app } = await connected();
    call(2, "long");
    await did("begin long");
    cancel(2);
    await answered(2, CONTROL_CALL_STOPPED);
    call(3, "next");
    await answered(3, "next");
    await did("begin long", "cancel 2", "begin next", "end next");
    expect(answers(2)).toHaveLength(1);
    expect(app.journal).toEqual(["next"]);
  }, 30_000);

  it.each([
    ["a person takes the computer", { held: true }, CONTROL_CALL_STOPPED_BY_PERSON],
    ["a person took the computer and handed it back", { takes: 1 }, CONTROL_CALL_STOPPED_BY_PERSON],
    ["its turn is over", { ended: true }, CONTROL_CALL_STOPPED],
  ])("ends when %s", async (_label, now, text) => {
    const { call, did, answered, app } = await connected();
    call(2, "long");
    await did("begin long");
    Object.assign(app, now);
    await answered(2, text);
    await did("begin long", "cancel 2");
    expect(app.asked.at(-1)).toEqual({ running: app.asked[0]!.arrived, takes: "0" });
    expect(app.journal).toEqual([]);
  }, 30_000);

  it("goes on while the app does not answer a few questions", async () => {
    const { call, did, answered, app, letGo } = await connected();
    call(2, "long");
    await did("begin long");
    app.silent = true;
    const asked = app.asked.length;
    await vi.waitFor(() => expect(app.asked.length).toBeGreaterThan(asked + 3), 10_000);
    app.silent = false;
    letGo();
    await answered(2, "long");
    await did("begin long", "end long");
  }, 30_000);

  it.each(process.platform === "win32" ? ["closes its end"] : ["closes its end", "ends the bridge"])("is cancelled before the driver's connection closes when the agent %s", async (how) => {
    const { bridge, call, did, answered } = await connected({ respawn: 'respawn: { stopped: "stopped", eachTurn: true },' });
    call(2, "long");
    await did("begin long");
    call(3, "waits");
    if (how === "closes its end") bridge.stdin.end();
    else bridge.kill("SIGTERM");
    await answered(2, CONTROL_CALL_STOPPED);
    await waitForExit(bridge);
    expect(bridge.signalCode).toBeNull();
    await did("begin long", "cancel 2", "closed");
  }, 30_000);

  it("takes no waiting call along when the agent leaves a bridge that asks no app", async () => {
    const { bridge, call, list, did, answered } = await connected({ gated: false });
    call(2, "long");
    await did("begin long");
    call(3, "waits");
    list(4);
    await answered(4, "answered");
    bridge.stdin.end();
    await answered(3, CONTROL_CALL_WITHDRAWN);
    await answered(2, CONTROL_CALL_STOPPED);
    await waitForExit(bridge);
    await did("begin long", "cancel 2", "closed");
  }, 30_000);

  it("left over from an earlier turn is cancelled before the next turn gets a new helper", async () => {
    const { app, call, did, answered } = await connected({ respawn: 'respawn: { stopped: "stopped", eachTurn: true },' });
    call(2, "look");
    await answered(2, "look");
    call(3, "long");
    await did("begin look", "end look", "begin long");
    app.turn = 2;
    call(4, "next");
    await answered(3, CONTROL_CALL_STOPPED);
    await answered(4, "next");
    await vi.waitFor(() => expect(app.asked.length).toBeGreaterThan(3));
    await did("begin look", "end look", "begin long", "cancel 3", "closed", "begin next", "end next");
  }, 30_000);

  it("behaves as before with a driver that ignores the cancel, whose late answer is dropped", async () => {
    const { call, cancel, did, answered, answers, letGo } = await connected({ queues: true });
    call(2, "long");
    await did("begin long");
    cancel(2);
    await answered(2, CONTROL_CALL_STOPPED);
    call(3, "next");
    await did("begin long", "cancel 2");
    letGo();
    await answered(3, "next");
    await did("begin long", "cancel 2", "end long", "begin next", "end next");
    expect(answers(2)).toEqual([CONTROL_CALL_STOPPED]);
  }, 30_000);

  it("is left alone where the driver cannot stop an action", async () => {
    const { app, call, cancel, did, answered, letGo } = await connected({ stopsCalls: false });
    call(2, "long");
    await did("begin long");
    cancel(2);
    app.held = true;
    call(3, "waits");
    await answered(3, CONTROL_REFUSAL_PLAIN);
    letGo();
    await answered(2, "long");
    await did("begin long", "end long");
    expect(app.asked.some((asks) => "running" in asks)).toBe(false);
  }, 30_000);
});

describe.each([true, false])("a call that waits behind another (the driver stops calls: %s)", (stopsCalls) => {
  it.each([
    ["a person has the computer", { held: true }, CONTROL_REFUSAL_PLAIN],
    ["a person took the computer meanwhile", { takes: 1 }, CONTROL_REFUSAL_PLAIN],
    ["the turn is over", { ended: true }, CONTROL_TURN_ENDED],
    ["the next turn began", { turn: 2 }, CONTROL_TURN_ENDED],
    ["the app does not answer", { silent: true }, CONTROL_UNCONFIRMED],
  ])("is never sent when %s", async (_label, now, text) => {
    const { app, call, list, did, answers, answered, letGo, acted } = await connected({ stopsCalls });
    call(2, "long");
    await did("begin long");
    call(3, "waits");
    list(4);
    await answered(4, "answered");
    Object.assign(app, now);
    letGo();
    await answered(3, text);
    call(5, "later");
    await vi.waitFor(() => expect(answers(5)).toHaveLength(1), 10_000);
    expect(acted()).not.toContain("begin waits");
  }, 30_000);

  it("is never sent when the answer about it takes more than five seconds", async () => {
    const { app, call, list, did, answered, letGo, passFiveSeconds, acted } = await connected({ stopsCalls });
    app.beforeSecondAnswer = passFiveSeconds;
    call(2, "long");
    await did("begin long");
    call(3, "waits");
    list(4);
    await answered(4, "answered");
    letGo();
    await answered(3, CONTROL_CALL_LATE);
    expect(acted()).toEqual(["begin long", "end long"]);
  }, 30_000);

  it("acts however long the first one took, and is checked again without counting as a new call", async () => {
    const { app, call, list, did, answered, letGo, passFiveSeconds } = await connected({ stopsCalls });
    call(2, "long");
    call(3, "waits");
    list(4);
    await answered(4, "answered");
    await did("begin long");
    passFiveSeconds();
    letGo();
    await answered(2, "long");
    await answered(3, "waits");
    await did("begin long", "end long", "begin waits", "end waits");
    const checks = app.asked.filter((asks) => !("running" in asks));
    expect(checks.map((asks) => asks.takes)).toEqual(["", "", "0"]);
    expect(checks[2]!.arrived).toBe(checks[1]!.arrived);
    expect(app.journal).toEqual(["long", "waits"]);
  }, 30_000);

  it("is never sent for a call the bridge carries out itself either", async () => {
    const { app, bridge, call, did, answered, letGo, acted } = await connected({ stopsCalls,
      respawn: 'relay: ({ name }, child) => { if (name !== "relayed") return null; const step = child.call("step", {}); process.stderr.write("relayed\\n"); return step; },' });
    const relayed = new Promise((settle) => bridge.stderr.once("data", settle));
    call(2, "long");
    await did("begin long");
    call(3, "relayed");
    await relayed;
    Object.assign(app, { takes: 1 });
    letGo();
    await answered(3, CONTROL_REFUSAL_PLAIN);
    call(5, "relayed");
    await answered(5, "step");
    expect(acted().filter((line) => line === "begin step")).toHaveLength(1);
  }, 30_000);

  it("is never sent once the agent cancelled it", async () => {
    const { call, cancel, did, answered, letGo } = await connected({ stopsCalls });
    call(2, "long");
    await did("begin long");
    call(3, "waits");
    cancel(3);
    await answered(3, CONTROL_CALL_WITHDRAWN);
    letGo();
    await answered(2, "long");
    call(4, "next");
    await answered(4, "next");
    await did("begin long", "end long", "begin next", "end next");
  }, 30_000);
});
