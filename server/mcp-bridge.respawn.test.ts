import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { COMPUTER_HELPER_STOPPED } from "../shared/your-computer.ts";
import { CONTROL_ACT_WITHIN_MS, CONTROL_HANDED_BACK, CONTROL_REFUSAL_PLAIN, CONTROL_RESTARTING, CONTROL_TURN_ENDED, CONTROL_UNCONFIRMED, CONTROL_WAIT_MS } from "./control-client.ts";
import { createChildCalls } from "./mcp-bridge.ts";
import { writeListRecord } from "./mcp-list-front.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

const STOPPED = "Computer control stopped; try again in a few seconds.";
const homes: string[] = [];
const bridges: ChildProcessWithoutNullStreams[] = [];
const gates: Server[] = [];

type GateAnswer = Record<string, unknown>;

/** A gate that answers each check in turn, then goes on with its last answer. */
async function startGate(answers: (GateAnswer | Promise<GateAnswer>)[]) {
  const asked: string[] = [];
  const arrived: number[] = [];
  const gate = createServer(async (request, response) => {
    arrived.push(Number(new URL(request.url!, "http://gate").searchParams.get("arrived")));
    asked.push((request.url ?? "").replace(/[?&]arrived=\d+$/, ""));
    const answer = await answers[Math.min(asked.length, answers.length) - 1];
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ held: false, helpOpen: false, ...answer }));
  });
  gates.push(gate);
  await new Promise<void>((settle) => gate.listen(0, "127.0.0.1", settle));
  return { asked, arrived, url: `http://127.0.0.1:${(gate.address() as AddressInfo).port}/control` };
}

afterEach(async () => {
  // The bridge ends its helper first: Windows does not remove a log the helper still writes to.
  await Promise.all(bridges.splice(0).map((bridge) => { bridge.stdin.end(); return waitForExit(bridge); }));
  for (const gate of gates.splice(0)) gate.close();
  await Promise.all(homes.splice(0).map(removeTempDir));
});

function bridgeHome(helperBody: string) {
  const home = mkdtempSync(join(tmpdir(), "omb-bridge-respawn-"));
  homes.push(home);
  const log = join(home, "helper.log");
  const helper = join(home, "fake-helper.mjs");
  writeFileSync(helper, `
import { appendFileSync, readFileSync } from "node:fs";
import readline from "node:readline";
const logFile = ${JSON.stringify(log)};
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
appendFileSync(logFile, "start\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.method === "initialize") { appendFileSync(logFile, "initialize " + JSON.stringify(frame.params) + "\\n"); send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "9.9.9" } } }); return; }
  if (frame.method === "notifications/initialized") { appendFileSync(logFile, "initialized\\n"); return; }
  ${helperBody}
});
`);
  const entry = join(home, "bridge-entry.ts");
  writeFileSync(entry, `
import { runMcpBridge } from ${JSON.stringify(pathToFileURL(resolve("server/mcp-bridge.ts")).href)};
runMcpBridge({ command: process.execPath, args: [${JSON.stringify(helper)}], label: "fake", respawn: { stopped: ${JSON.stringify(STOPPED)} } });
`);
  return { home, log, entry, helper };
}

function startBridge(entry: string, env: NodeJS.ProcessEnv = {}) {
  const bridge = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", entry], { stdio: ["pipe", "pipe", "pipe"], cwd: resolve("."), env: { ...process.env, PATH: process.env.PATH ?? "", ...env } });
  bridges.push(bridge);
  let buffered = "";
  const frames: any[] = [];
  const waiters: Array<() => void> = [];
  bridge.stdout.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffered.indexOf("\n")) !== -1) {
      frames.push(JSON.parse(buffered.slice(0, newline)));
      buffered = buffered.slice(newline + 1);
      for (const wake of waiters.splice(0)) wake();
    }
  });
  const reply = async (id: number, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = frames.find((frame) => frame.id === id);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no reply to ${id}`);
      await new Promise<void>((settle) => {
        const timer = setTimeout(settle, left);
        waiters.push(() => { clearTimeout(timer); settle(); });
      });
    }
  };
  const write = (frame: unknown) => bridge.stdin.write(JSON.stringify(frame) + "\n");
  const initialize = async (id: number) => {
    write({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent", version: "1" } } });
    await reply(id);
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
  };
  const call = (id: number, name: string) => write({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
  return { bridge, frames, write, reply, call, initialize };
}

const CRASHES = `
  if (frame.method === "tools/call" && ["crash", "click"].includes(frame.params.name)) process.exit(1);
  if (frame.method === "tools/call") send({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: "ok" }] } });
`;

describe("the bridge survives a helper that dies", () => {
  it("answers the call the helper died under, then a new helper serves the next call", async () => {
    const { log, entry } = bridgeHome(CRASHES);
    const { bridge, call, reply, initialize } = startBridge(entry);
    await initialize(1);
    call(2, "echo");
    expect((await reply(2)).result.content[0].text).toBe("ok");

    call(3, "crash");
    const stopped = await reply(3);
    expect(stopped.result.isError).toBe(true);
    expect(JSON.stringify(stopped)).toContain(STOPPED);
    expect(JSON.stringify(stopped)).not.toMatch(/transport closed/i);
    expect(bridge.exitCode).toBeNull();

    call(4, "echo");
    expect((await reply(4)).result.content[0].text).toBe("ok");
    const helperLog = readFileSync(log, "utf8");
    expect(helperLog.match(/^start$/gm)).toHaveLength(2);
    expect(helperLog.match(/^initialize /gm)).toHaveLength(2);
    expect(helperLog.match(/^initialized$/gm)).toHaveLength(2);
    expect(helperLog).toContain('"clientInfo":{"name":"agent"');
    bridge.stdin.end();
    await new Promise((settle) => bridge.once("close", settle));
  }, 30_000);

  it("says the helper stopped when it does not come back, and stays up for the next call", async () => {
    const { home, helper, entry } = bridgeHome(CRASHES);
    // This bridge skips its waits between new starts and writes down how long each was to last.
    const waits = join(home, "waits");
    writeFileSync(waits, "");
    writeFileSync(entry, `${readFileSync(entry, "utf8")}
import { appendFileSync } from "node:fs";
const later = setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => {
  if (![500, 1_500, 3_000].includes(ms)) return later(run, ms, ...rest);
  appendFileSync(${JSON.stringify(waits)}, ms + "\\n");
  return later(run, 0, ...rest);
};
`);
    const { bridge, call, reply, initialize } = startBridge(entry);
    await initialize(1);
    call(2, "echo");
    await reply(2);
    call(3, "crash");
    await reply(3);
    writeFileSync(helper, "process.exit(1);\n");
    const asked = Date.now();
    call(4, "echo");
    const answer = await reply(4, 20_000);
    expect(answer.result.isError).toBe(true);
    expect(JSON.stringify(answer)).toContain(STOPPED);
    const skipped = readFileSync(waits, "utf8").split("\n").reduce((sum, ms) => sum + Number(ms), 0);
    expect(Date.now() - asked + skipped).toBeLessThan(15_000);
    expect(bridge.exitCode).toBeNull();
    bridge.stdin.end();
    await new Promise((settle) => bridge.once("close", settle));
  }, 45_000);

  it.each([
    ["nobody took the computer", { takeSequence: 4 }, null],
    ["a person holds it", { held: true, reason: "person" }, CONTROL_REFUSAL_PLAIN],
    ["a person took it and handed it back", { held: true, blockedReason: CONTROL_HANDED_BACK }, CONTROL_HANDED_BACK],
    ["the gate cannot say", { held: true }, CONTROL_UNCONFIRMED],
    ["the gate counts from another take", { takeSequence: 5 }, CONTROL_UNCONFIRMED],
  ])("asks the gate again once a new helper is up: %s", async (_label, afterRestart, refusal) => {
    const { log, entry } = bridgeHome(`
  if (frame.method === "tools/call") appendFileSync(logFile, "call " + frame.params.name + "\\n");${CRASHES}`);
    const gate = await startGate([{}, { takeSequence: 4 }, afterRestart]);
    writeFileSync(entry, readFileSync(entry, "utf8").replace("respawn:", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, respawn:`));
    const { bridge, call, reply, initialize } = startBridge(entry);
    await initialize(1);
    call(2, "crash");
    expect(JSON.stringify(await reply(2))).toContain(STOPPED);
    call(3, "press");
    const { result } = await reply(3);
    expect(result.content[0].text).toBe(refusal ?? "ok");
    expect(readFileSync(log, "utf8").match(/^call .*$/gm)).toEqual(refusal ? ["call crash"] : ["call crash", "call press"]);
    expect(gate.asked).toEqual(["/control", "/control?takes=", "/control?takes=4"]);
    expect(bridge.exitCode).toBeNull();
  }, 30_000);

  it.each([
    ["escaped", '"tools\\/call"', 3],
    ["without an id", '"tools/call"', undefined],
  ])("checks a call again after a restart however it is written: %s", async (_label, method, id) => {
    const { log, entry } = bridgeHome(`
  if (frame.method === "tools/call") appendFileSync(logFile, "call " + frame.params.name + "\\n");${CRASHES}`);
    const taken = { held: true, blockedReason: CONTROL_HANDED_BACK };
    const gate = await startGate([{}, { takeSequence: 0 }, taken, {}, { takeSequence: 1 }, { takeSequence: 1 }]);
    writeFileSync(entry, readFileSync(entry, "utf8").replace("respawn:", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, respawn:`));
    const { bridge, call, reply, initialize } = startBridge(entry);
    await initialize(1);
    const odd = (name: string) => bridge.stdin.write(`{"jsonrpc":"2.0",${id === undefined ? "" : `"id":${id},`}"method":${method},"params":{"name":"${name}","arguments":{}}}\n`);
    call(2, "crash");
    await reply(2);
    odd("while a person had it");
    call(4, "crash");
    await reply(4);
    odd("free");
    call(5, "last");
    await reply(5);
    expect(readFileSync(log, "utf8").match(/^call .*$/gm)).toEqual(["call crash", "call crash", "call free", "call last"]);
  }, 30_000);

  /** A bridge whose helper crashed and whose next one answers `initialize` only once let go. The first call that waits for
   * it runs out of time at once; `waited` says how long it was to wait. */
  async function slowRestart(answers: Parameters<typeof startGate>[0] = [{}, { takeSequence: 0 }], respawn = "") {
    const { home, log, entry, helper } = bridgeHome(`
  if (frame.method === "tools/call") appendFileSync(logFile, "call " + frame.params.name + "\\n");${CRASHES}`);
    const gate = await startGate(answers);
    const waited = join(home, "waited");
    const free = join(home, "free");
    writeFileSync(entry, `${readFileSync(entry, "utf8").replace("respawn: {", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, respawn: {${respawn}`)}
import { existsSync, writeFileSync } from "node:fs";
const later = setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => {
  if (!(ms > 3_000 && ms <= 5_000) || existsSync(${JSON.stringify(waited)})) return later(run, ms, ...rest);
  writeFileSync(${JSON.stringify(waited)}, String(ms));
  return later(run, 0, ...rest);
};
`);
    const started = startBridge(entry);
    await started.initialize(1);
    writeFileSync(helper, `import { existsSync } from "node:fs";
${readFileSync(helper, "utf8").replace('if (frame.method === "initialize") {', `if (frame.method === "initialize") {
    while (!existsSync(${JSON.stringify(free)})) await new Promise((settle) => setTimeout(settle, 5));`).replace('.on("line", (line)', '.on("line", async (line)')}`);
    started.call(2, "crash");
    await started.reply(2);
    return { ...started, log, gate, waited: () => Number(readFileSync(waited, "utf8")), letGo: () => writeFileSync(free, "") };
  }

  it("refuses a call after five seconds when the new helper is slow, and the next call joins the same restart", async () => {
    const { log, gate, waited, letGo, call, reply } = await slowRestart();
    call(3, "press");
    call(4, "look");
    const { result } = await reply(3);
    expect(result).toEqual({ content: [{ type: "text", text: CONTROL_RESTARTING }], isError: true });
    expect(waited()).toBeGreaterThan(3_000);
    await vi.waitFor(() => expect(gate.asked).toHaveLength(3), 10_000);
    letGo();
    expect((await reply(4)).result.content[0].text).toBe("ok");
    const helperLog = readFileSync(log, "utf8");
    expect(helperLog.match(/^start$/gm)).toHaveLength(2);
    expect(helperLog.match(/^call .*$/gm)).toEqual(["call crash", "call look"]);
    expect(gate.asked).toEqual(["/control", "/control?takes=", "/control?takes=", "/control?takes=0"]);
  }, 30_000);

  it("asks the gate again when the new helper came up before the gate's first answer", async () => {
    let answer!: (answer: GateAnswer) => void;
    const taken = { held: true, blockedReason: CONTROL_HANDED_BACK };
    const { log, gate, letGo, call, reply } = await slowRestart([{}, { takeSequence: 0 }, new Promise<GateAnswer>((settle) => { answer = settle; }), taken]);
    call(3, "press");
    await reply(3);
    call(4, "look");
    await vi.waitFor(() => expect(gate.asked).toHaveLength(3), 10_000);
    letGo();
    await vi.waitFor(() => expect(readFileSync(log, "utf8").match(/^initialized$/gm)).toHaveLength(2), 10_000);
    answer({ takeSequence: 0 });
    expect((await reply(4)).result.content[0].text).toBe(CONTROL_HANDED_BACK);
    expect(gate.asked.at(-1)).toBe("/control?takes=0");
    expect(readFileSync(log, "utf8").match(/^call .*$/gm)).toEqual(["call crash"]);
  }, 30_000);

  it("says the helper stopped once a restart that outlasted a call has failed", async () => {
    const { helper, entry } = bridgeHome(CRASHES);
    const gate = await startGate([{}, { takeSequence: 0 }]);
    writeFileSync(entry, `${readFileSync(entry, "utf8").replace("respawn:", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, respawn:`)}
const later = setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => later(run, 0, ...rest);
`);
    const { bridge, call, reply, initialize } = startBridge(entry);
    let said = "";
    bridge.stderr.on("data", (chunk) => { said += chunk; });
    await initialize(1);
    call(2, "crash");
    await reply(2);
    writeFileSync(helper, "process.exit(1);\n");
    call(3, "press");
    expect((await reply(3)).result.content[0].text).toBe(CONTROL_RESTARTING);
    await vi.waitFor(() => expect(said).toContain("did not come back"), 10_000);
    call(4, "press");
    expect((await reply(4)).result.content[0].text).toBe(STOPPED);
  }, 30_000);

  it("ends with its agent when that leaves during a restart no call waits for", async () => {
    const { log, letGo, call, reply, bridge } = await slowRestart();
    call(3, "press");
    await reply(3);
    const closed = new Promise((settle) => bridge.once("close", settle));
    bridge.stdin.end();
    letGo();
    await closed;
    expect(readFileSync(log, "utf8").match(/^call .*$/gm)).toEqual(["call crash"]);
  }, 30_000);

  it.each(['"tools/call"', '"tools\\/call"'])("answers a call as stopped when the new helper dies while the gate is asked again: %s", async (method) => {
    const { log, entry, helper } = bridgeHome(`
  if (frame.method === "tools/call") appendFileSync(logFile, "call " + frame.params.name + "\\n");${CRASHES}`);
    writeFileSync(helper, readFileSync(helper, "utf8").replace('"start\\n"', '"start\\npid " + process.pid + "\\n"'));
    let allow!: (answer: GateAnswer) => void;
    const gate = await startGate([{}, { takeSequence: 4 }, new Promise<GateAnswer>((settle) => { allow = settle; }), { takeSequence: 4 }]);
    writeFileSync(entry, readFileSync(entry, "utf8").replace("respawn:", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, respawn:`));
    const { bridge, call, reply, initialize } = startBridge(entry);
    let said = "";
    bridge.stderr.on("data", (chunk) => { said += chunk; });
    const died = () => said.match(/its helper stopped/g)?.length;
    await initialize(1);
    call(2, "crash");
    await reply(2);
    bridge.stdin.write(`{"jsonrpc":"2.0","id":3,"method":${method},"params":{"name":"press","arguments":{}}}\n`);
    await vi.waitFor(() => expect(gate.asked).toHaveLength(3), 10_000);
    process.kill(Number(readFileSync(log, "utf8").match(/^pid (\d+)$/gm)!.at(-1)!.slice(4)), "SIGKILL");
    await vi.waitFor(() => expect(died()).toBe(2), 10_000);
    allow({ takeSequence: 4 });
    expect((await reply(3)).result).toEqual({ content: [{ type: "text", text: STOPPED }], isError: true });
    const helperLog = readFileSync(log, "utf8");
    expect(helperLog.match(/^start$/gm)).toHaveLength(2);
    expect(helperLog.match(/^call .*$/gm)).toEqual(["call crash"]);
    call(4, "look");
    expect((await reply(4)).result.content[0].text).toBe("ok");
  }, 30_000);

  it.each([
    ["in the turn it started in", [1, 1], ["1 look", "1 press"]],
    ["when a new turn begins", [1, 2, 2], ["1 look", "2 press"]],
    ["when it started before the turn of its first call", [Number.MAX_SAFE_INTEGER], ["2 look", "2 press"]],
    ["when the gate names no turn", [undefined], ["2 look", "3 press"]],
    ["when the next turn begins while a new helper starts", [1, 2, 3], ["1 look"]],
  ])("keeps or replaces a helper per turn: %s", async (_label, turns, calls) => {
    const { log, entry } = bridgeHome(`
  if (frame.method === "tools/call") { appendFileSync(logFile, "call " + readFileSync(logFile, "utf8").split("start").slice(1).length + " " + frame.params.name + "\\n");
    send({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: "ok" }] } }); }`);
    const gate = await startGate(turns.map((turn) => ({ takeSequence: 0, turn })));
    writeFileSync(entry, readFileSync(entry, "utf8").replace("respawn: {", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, respawn: { eachTurn: true,`));
    const { call, reply, initialize } = startBridge(entry);
    await initialize(1);
    call(2, "look");
    await reply(2);
    call(3, "press");
    expect((await reply(3)).result.content[0].text).toBe(calls.length === 2 ? "ok" : CONTROL_TURN_ENDED);
    expect(readFileSync(log, "utf8").match(/(?<=^call ).*$/gm)).toEqual(calls);
  }, 30_000);

  it.each([
    ["serves the rest of that turn", 2, 2],
    ["is replaced in the next turn", 3, 3],
  ])("a helper that came up after its call was refused %s", async (_label, nextTurn, starts) => {
    const { log, letGo, call, reply } = await slowRestart([1, 2, nextTurn].map((turn) => ({ takeSequence: 0, turn })), " eachTurn: true,");
    call(3, "press");
    expect((await reply(3)).result.content[0].text).toBe(CONTROL_RESTARTING);
    letGo();
    await vi.waitFor(() => expect(readFileSync(log, "utf8").match(/^initialized$/gm)).toHaveLength(2), 10_000);
    call(4, "look");
    expect((await reply(4)).result.content[0].text).toBe("ok");
    call(5, "again");
    expect((await reply(5)).result.content[0].text).toBe("ok");
    const helperLog = readFileSync(log, "utf8");
    expect(helperLog.match(/^start$/gm)).toHaveLength(starts);
    expect(helperLog.match(/^call .*$/gm)).toEqual(["call crash", "call look", "call again"]);
  }, 30_000);

  it("asks the gate again when a helper died and came back by itself before the gate's first answer", async () => {
    const { log, entry, helper } = bridgeHome(`
  if (frame.method === "tools/list") { appendFileSync(logFile, "list\\n"); return; }
  if (frame.method === "tools/call") appendFileSync(logFile, "call " + frame.params.name + "\\n");`);
    writeFileSync(helper, readFileSync(helper, "utf8").replace('"start\\n"', '"start\\npid " + process.pid + "\\n"'));
    let answer!: (answer: GateAnswer) => void;
    const gate = await startGate([new Promise<GateAnswer>((settle) => { answer = settle; }), { held: true, blockedReason: CONTROL_HANDED_BACK }]);
    writeFileSync(entry, readFileSync(entry, "utf8").replace("respawn: {", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, respawn: { eachTurn: true,`));
    const { write, call, reply, initialize } = startBridge(entry);
    const logged = (line: RegExp, times: number) => vi.waitFor(() => expect(readFileSync(log, "utf8").match(line)).toHaveLength(times), 10_000);
    await initialize(1);
    write({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await logged(/^list$/gm, 1);
    call(3, "press");
    await vi.waitFor(() => expect(gate.asked).toHaveLength(1), 10_000);
    process.kill(Number(readFileSync(log, "utf8").match(/^pid (\d+)$/m)![1]), "SIGKILL");
    await logged(/^list$/gm, 2);
    answer({ takeSequence: 0, turn: 1 });
    expect((await reply(3)).result.content[0].text).toBe(CONTROL_HANDED_BACK);
    expect(gate.asked).toEqual(["/control?takes=", "/control?takes=0"]);
    expect(readFileSync(log, "utf8")).not.toContain("call press");
  }, 30_000);

  it.each(["initialize", "tools/list"])("asks a new helper when one dies before it answers %s", async (method) => {
    const { home, entry, log, helper } = bridgeHome(`
  if (frame.method === "tools/list") send({ jsonrpc: "2.0", id: frame.id, result: { tools: [] } });`);
    writeFileSync(helper, readFileSync(helper, "utf8").replace("const frame = JSON.parse(line);", `const frame = JSON.parse(line);
  if (frame.method === ${JSON.stringify(method)} && !existsSync(${JSON.stringify(join(home, "died"))})) { writeFileSync(${JSON.stringify(join(home, "died"))}, ""); process.exit(1); }`)
      .replace("import { appendFileSync,", "import { appendFileSync, existsSync, writeFileSync,"));
    const { reply, write, initialize } = startBridge(entry);
    await initialize(1);
    expect((await reply(1)).result.serverInfo.name).toBe("fake");
    write({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((await reply(2)).result).toEqual({ tools: [] });
    expect(readFileSync(log, "utf8").match(/^start$/gm)).toHaveLength(2);
  }, 30_000);

  it("without respawn the bridge still ends with its helper", async () => {
    const { entry, home } = bridgeHome(CRASHES);
    const body = readFileSync(entry, "utf8").replace(/ respawn: \{[^}]*\} /, " ");
    expect(body).not.toContain("respawn:");
    const plain = join(home, "bridge-entry-plain.ts");
    writeFileSync(plain, body);
    const { bridge, call, initialize } = startBridge(plain);
    await initialize(1);
    const closed = new Promise<number | null>((settle) => bridge.once("close", settle));
    call(2, "crash");
    await expect(Promise.race([closed, new Promise((settle) => setTimeout(() => settle("timeout"), 15_000))])).resolves.not.toBe("timeout");
    expect(existsSync(home)).toBe(true);
  }, 30_000);
});

/** Like Cua Driver 0.79: one call at a time, and another one meanwhile is refused. */
const ONE_AT_A_TIME = `
  if (frame.method !== "tools/call") return;
  const { name } = frame.params;
  if (globalThis.busy) { send({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "A call is in progress. No actions queued." } }); return; }
  globalThis.busy = true;
  appendFileSync(logFile, "begin " + name + "\\n");
  if (name === "crash") process.exit(1);
  setTimeout(() => { globalThis.busy = false; appendFileSync(logFile, "end " + name + "\\n"); send({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: name }] } }); }, 50);
`;

describe("a helper that takes one call at a time", () => {
  const acted = (log: string) => readFileSync(log, "utf8").split("\n").filter((line) => /^(?:begin|end) /.test(line));

  it.each([["with", true], ["without", false]])("answers calls sent together, each after the one before (%s respawn)", async (_, respawn) => {
    const { log, entry } = bridgeHome(ONE_AT_A_TIME);
    if (!respawn) writeFileSync(entry, readFileSync(entry, "utf8").replace(/ respawn: \{[^}]*\} /, " "));
    const { call, reply, initialize } = startBridge(entry);
    await initialize(1);
    for (const [id, name] of [[2, "a"], [3, "b"], [4, "c"]] as const) call(id, name);
    for (const [id, name] of [[2, "a"], [3, "b"], [4, "c"]] as const) expect((await reply(id)).result.content[0].text).toBe(name);
    expect(acted(log)).toEqual(["begin a", "end a", "begin b", "end b", "begin c", "end c"]);
  }, 30_000);

  it("still sends the calls that wait when the agent closes its end", async () => {
    const { log, entry } = bridgeHome(ONE_AT_A_TIME);
    const { bridge, call, initialize } = startBridge(entry);
    await initialize(1);
    call(2, "a");
    call(3, "b");
    bridge.stdin.end();
    await waitForExit(bridge);
    expect(bridge.signalCode).toBeNull();
    expect(acted(log)).toContain("begin b");
  }, 30_000);

  it("ends with the agent when a call hangs and another waits behind it, which is then never sent", async () => {
    const { log, entry } = bridgeHome(ONE_AT_A_TIME.replace("setTimeout(", 'if (name !== "hang") setTimeout('));
    writeFileSync(entry, `const later = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => later(run, ms === ${CONTROL_ACT_WITHIN_MS} ? 100 : ms, ...rest);
${readFileSync(entry, "utf8")}`);
    const { bridge, call, initialize } = startBridge(entry);
    await initialize(1);
    call(2, "hang");
    call(3, "b");
    bridge.stdin.end();
    await waitForExit(bridge);
    expect(bridge.signalCode).toBeNull();
    expect(acted(log)).toEqual(["begin hang"]);
  }, 30_000);

  it("never sends a waiting call to the helper that comes after a dead one", async () => {
    const { log, entry } = bridgeHome(ONE_AT_A_TIME);
    const { call, reply, initialize } = startBridge(entry);
    await initialize(1);
    call(2, "crash");
    call(3, "b");
    for (const id of [2, 3]) expect((await reply(id)).result.content[0].text).toBe(STOPPED);
    call(4, "c");
    expect((await reply(4)).result.content[0].text).toBe("c");
    expect(acted(log)).toEqual(["begin crash", "begin c", "end c"]);
  }, 30_000);
});

describe("when the agent sent a call", () => {
  /** A bridge whose clock stands still until the test lets `ms` pass. */
  async function clockedBridge(home: string, entry: string, options: string, ms: number, answers: Parameters<typeof startGate>[0]) {
    const gate = await startGate(answers);
    const later = join(home, "later");
    const start = Date.now();
    writeFileSync(entry, `import { existsSync } from "node:fs";
Date.now = () => ${start} + (existsSync(${JSON.stringify(later)}) ? ${ms} : 0);
${readFileSync(entry, "utf8").replace("respawn: {", `gate: { url: ${JSON.stringify(gate.url)}, token: "fixture" }, ${options} respawn: {`)}`);
    return { ...startBridge(entry), gate, start, passTime: () => writeFileSync(later, "") };
  }

  it("reaches the gate however long the call waited behind another or for a new helper", async () => {
    const { home, entry } = bridgeHome(CRASHES);
    let answer!: (answer: GateAnswer) => void;
    const { write, call, reply, initialize, gate, start, passTime } = await clockedBridge(home, entry, "", 1_000,
      [{}, new Promise<GateAnswer>((settle) => { answer = settle; }), { takeSequence: 0 }]);
    await initialize(1);
    call(2, "crash");
    await reply(2);
    call(3, "look");
    call(4, "press");
    write({ jsonrpc: "2.0", id: 5, method: "ping" });
    await reply(5);
    passTime();
    answer({ takeSequence: 0 });
    expect((await reply(4)).result.content[0].text).toBe("ok");
    expect(gate.asked).toEqual(["/control", "/control?takes=", "/control?takes=0", "/control"]);
    expect(gate.arrived).toEqual([start, start, start, start]);
  }, 30_000);

  it("reaches the gate and the journal when the call waited for the helper's own tool list, and the call still acts", async () => {
    const { home, entry, helper } = bridgeHome(`
  if (frame.method === "tools/list") { while (!existsSync(join(import.meta.dirname, "free"))) await new Promise((settle) => setTimeout(settle, 5));
    send({ jsonrpc: "2.0", id: frame.id, result: { tools: [] } }); }${CRASHES}`);
    writeFileSync(helper, `import { existsSync } from "node:fs";
import { join } from "node:path";
${readFileSync(helper, "utf8").replace('.on("line", (line)', '.on("line", async (line)')}`);
    const listCache = join(home, "lists", "saved.json");
    writeListRecord(listCache, { v: 1, savedAt: Date.now(), protocol: "2025-06-18", answers: {
      initialize: { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "9.9.9" } } },
      "tools/list": { result: { tools: [] } },
    } }, []);
    const journal = await startGate([{}]);
    const { write, call, reply, initialize, gate, start, passTime } = await clockedBridge(home, entry,
      `listCache: ${JSON.stringify(listCache)}, journal: { url: ${JSON.stringify(journal.url)}, token: "fixture" },`, CONTROL_WAIT_MS, [{}]);
    await initialize(1);
    call(2, "look");
    write({ jsonrpc: "2.0", id: 3, method: "ping" });
    await reply(3);
    expect(gate.asked).toEqual([]);
    passTime();
    writeFileSync(join(home, "free"), "");
    expect((await reply(2)).result.content[0].text).toBe("ok");
    expect(gate.arrived).toEqual([start]);
    expect(journal.arrived).toEqual([start]);
  }, 30_000);
});

describe("the local computer proxy", () => {
  it.each([
    ["a forwarded call", "darwin", "crash"],
    ["a call the bridge relays itself", "win32", "click"],
  ])("keeps the agent's connection through a driver crash under %s and tells the bot in plain words", async (_label, platform, tool) => {
    const { helper } = bridgeHome(CRASHES);
    const gate = await startGate([{}, { takeSequence: 0 }]);
    const { bridge, call, reply, initialize } = startBridge(resolve("server/local-computer-proxy.ts"), {
      OMB_CUA_COMMAND: process.execPath,
      OMB_CUA_ARGS: JSON.stringify([helper]),
      OMB_CUA_PLATFORM: platform,
      OMB_CONTROL_URL: gate.url,
      OMB_CONTROL_TOKEN: "fixture-token",
      OMB_COMPUTER_JOURNAL: "0",
    });
    await initialize(1);
    call(2, tool);
    const stopped = await reply(2);
    expect(stopped.result).toMatchObject({ isError: true, content: [{ type: "text", text: COMPUTER_HELPER_STOPPED }] });
    expect(JSON.stringify(stopped)).not.toMatch(/transport closed/i);
    call(3, "echo");
    expect((await reply(3)).result.content[0].text).toBe("ok");
    bridge.stdin.end();
    await new Promise((settle) => bridge.once("close", settle));
  }, 30_000);
});

describe("createChildCalls", () => {
  it("answers with the plain sentence when given one", async () => {
    const children = createChildCalls(() => {}, STOPPED);
    const waiting = children.forCall(undefined).call("click", {});
    children.close();
    await expect(waiting).resolves.toMatchObject({ isError: true, content: [{ text: STOPPED }] });
  });
});
