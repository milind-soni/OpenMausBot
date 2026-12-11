// The three proxies Claude's slow mounts go through, run as processes: each answers the CLI's handshake and tool list
// from the saved answers while the server behind it is held, sends a call on only once the real list is read, and
// fails a call cleanly when the real server lacks the tool or never comes up.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { gatedLocalComputer } from "./local-computer.ts";
import { LIST_CACHE_ENV, LIST_WAIT_ENV, writeListRecord, type ListRecord } from "./mcp-list-front.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

/** A server that answers nothing until `$RELEASE` exists, then answers as a small MCP server would; `$EXIT_ON_RELEASE`
 * makes it exit instead. Every frame it gets is appended to `$FRAMES`. */
const HELD_SERVER = `
const { appendFileSync, existsSync } = require("node:fs");
const { createInterface } = require("node:readline");
const queue = [];
const answer = (msg) => {
  appendFileSync(process.env.FRAMES, JSON.stringify(msg) + "\\n");
  if (msg.id === undefined) return;
  if (msg.method === "server/discover") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  const result = msg.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "held", version: "1" } }
    : msg.method === "tools/list" ? { tools: (process.env.TOOLS || "alpha").split(",").map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) }
    : msg.method === "tools/call" ? { content: [{ type: "text", text: "ran " + msg.params.name + " cache-env:" + Boolean(process.env.${LIST_CACHE_ENV}) }] }
    : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
};
let released = false;
const tick = setInterval(() => {
  if (!existsSync(process.env.RELEASE)) return;
  if (process.env.EXIT_ON_RELEASE) process.exit(3);
  released = true; clearInterval(tick); for (const msg of queue.splice(0)) answer(msg);
}, 20);
createInterface({ input: process.stdin }).on("line", (line) => { const msg = JSON.parse(line); if (released) answer(msg); else queue.push(msg); });
`;

const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
let dir: string;
let proc: ChildProcessWithoutNullStreams | undefined;
let http: Server | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-list-proxy-")); });
afterEach(async () => {
  if (proc && proc.exitCode === null) proc.kill("SIGKILL");
  proc = undefined;
  if (http) await new Promise<void>((resolve) => http!.close(() => resolve()));
  http = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function client(command: string, args: string[], env: Record<string, string>) {
  proc = spawn(command, args, { env: { ...process.env, [LIST_WAIT_ENV]: "4000", ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const frames: any[] = [];
  const waiting: Array<() => void> = [];
  createInterface({ input: proc.stdout }).on("line", (line) => { frames.push(JSON.parse(line)); for (const wake of waiting.splice(0)) wake(); });
  let stderr = "";
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  const send = (message: object) => proc!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const frame = async (match: (one: any) => boolean, waitMs = 8_000): Promise<any> => {
    const until = Date.now() + waitMs;
    for (;;) {
      const found = frames.find(match);
      if (found) return found;
      if (Date.now() > until) throw new Error(`no matching frame; got ${JSON.stringify(frames).slice(0, 500)} stderr ${stderr.slice(0, 500)}`);
      await new Promise<void>((resolve) => { waiting.push(resolve); setTimeout(resolve, 50); });
    }
  };
  const handshake = async () => {
    send({ id: "server-discover-probe-1", method: "server/discover" });
    send({ id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    send({ method: "notifications/initialized" });
    send({ id: 1, method: "tools/list" });
    return (await frame((one) => one.id === 1)).result.tools.map((one: { name: string }) => one.name);
  };
  return { frames, send, frame, handshake, stderr: () => stderr };
}

const record = (names: string[], serverInfo = { name: "held", version: "1" }): ListRecord => ({
  v: 1, savedAt: Date.now(), protocol: "2025-11-25",
  answers: { "server/discover": { error: { code: -32601, message: "Method not found" } }, initialize: { result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo } },
    "tools/list": { result: { tools: names.map(tool) } } },
});
const savedNames = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as any).answers["tools/list"].result.tools.map((one: { name: string }) => one.name);

describe("the gate in front of a person's own server", () => {
  const gate = (file: string, env: Record<string, string> = {}, gateEnv: Record<string, string> = {}) => {
    const upstream = { command: process.execPath, args: ["-e", HELD_SERVER], env: { FRAMES: join(dir, "frames"), RELEASE: join(dir, "release"), ...env } };
    return client(process.execPath, ["--experimental-strip-types", SPAWNED_PROXIES.mcpGate], {
      OMB_GATE_NAME: "mine", OMB_GATE_UPSTREAM: JSON.stringify(upstream), OMB_GATE_BUDGET: "0", OMB_GATE_SEARCH: "auto", [LIST_CACHE_ENV]: file, ...gateEnv,
    });
  };
  const upstreamFrames = () => (existsSync(join(dir, "frames")) ? readFileSync(join(dir, "frames"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

  it("answers at once from the saved answers, holds a call until the server has listed, then runs it; the server never sees the file's name", async () => {
    const file = join(dir, "lists", "bot", "a.b.json");
    writeListRecord(file, record(["alpha"]), []);
    const cli = gate(file);
    expect(await cli.handshake()).toEqual(["alpha"]);
    cli.send({ id: 2, method: "tools/call", params: { name: "alpha", arguments: {} } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(cli.frames.some((one) => one.id === 2)).toBe(false);
    expect(upstreamFrames()).toEqual([]);
    writeFileSync(join(dir, "release"), "");
    expect((await cli.frame((one) => one.id === 2)).result.content[0].text).toBe("ran alpha cache-env:false");
    expect(upstreamFrames().map((one) => one.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  });

  it("holds cached discovery calls until the live catalog, then enforces original-action scope", async () => {
    const file = join(dir, "lists", "bot", "discovery.b.json");
    writeListRecord(file, record(["search_tools", "describe_tool", "call_tool"]), []);
    const cli = gate(file, { TOOLS: "alpha,beta" }, {
      OMB_GATE_SEARCH: "always", OMB_TOOL_DIRECTORY: "1",
      OMB_GATE_TOOL_SCOPE: JSON.stringify({ allow: ["mcp:mine:alpha"] }),
    });
    expect(await cli.handshake()).toEqual(["search_tools", "describe_tool", "call_tool"]);
    cli.send({ id: 2, method: "tools/call", params: { name: "call_tool", arguments: { name: "beta", arguments: {} } } });
    expect(upstreamFrames()).toEqual([]);
    writeFileSync(join(dir, "release"), "");
    expect((await cli.frame((one) => one.id === 2)).error.message).toContain("Tool selection excludes");
    cli.send({ id: 3, method: "tools/call", params: { name: "call_tool", arguments: { name: "alpha", arguments: {} } } });
    expect((await cli.frame((one) => one.id === 3)).result.content[0].text).toBe("ran alpha cache-env:false");
    expect(upstreamFrames().filter((one) => one.method === "tools/call").map((one) => one.params.name)).toEqual(["alpha"]);
    expect(savedNames(file)).toEqual(["search_tools", "describe_tool", "call_tool"]);
  });

  it("with nothing saved, waits for the server as before and saves its answers for next time", async () => {
    const file = join(dir, "lists", "bot", "a.b.json");
    writeFileSync(join(dir, "release"), "");
    const cli = gate(file, { TOOLS: "alpha,beta" });
    expect(await cli.handshake()).toEqual(["alpha", "beta"]);
    await expect.poll(() => existsSync(file)).toBe(true);
    expect(savedNames(file)).toEqual(["alpha", "beta"]);
  });

  it("tells the client when the list changed, and fails a call to a tool only the saved list had without sending it", async () => {
    const file = join(dir, "lists", "bot", "a.b.json");
    writeListRecord(file, record(["alpha", "gone"]), []);
    const cli = gate(file, { TOOLS: "alpha,gamma" });
    expect(await cli.handshake()).toEqual(["alpha", "gone"]);
    cli.send({ id: 2, method: "tools/call", params: { name: "gone", arguments: {} } });
    writeFileSync(join(dir, "release"), "");
    expect(await cli.frame((one) => one.method === "notifications/tools/list_changed")).toBeTruthy();
    expect((await cli.frame((one) => one.id === 2)).result).toEqual({ content: [{ type: "text", text: expect.stringContaining("gone is not offered") }], isError: true });
    cli.send({ id: 3, method: "tools/list" });
    expect((await cli.frame((one) => one.id === 3)).result.tools.map((one: { name: string }) => one.name)).toEqual(["alpha", "gamma"]);
    expect(upstreamFrames().some((one) => one.method === "tools/call")).toBe(false);
    expect(savedNames(file)).toEqual(["alpha", "gamma"]);
  });

  it("fails a waiting call clearly when the server stops before it is up, and forgets the saved answers", async () => {
    const file = join(dir, "lists", "bot", "a.b.json");
    writeListRecord(file, record(["alpha"]), []);
    const cli = gate(file, { EXIT_ON_RELEASE: "1" });
    await cli.handshake();
    cli.send({ id: 2, method: "tools/call", params: { name: "alpha", arguments: {} } });
    writeFileSync(join(dir, "release"), "");
    expect((await cli.frame((one) => one.id === 2)).result).toEqual({ content: [{ type: "text", text: expect.stringContaining("stopped before it was ready") }], isError: true });
    await expect.poll(() => existsSync(file)).toBe(false);
  });

  it("fails a call the server never gets to answer once the wait is over, and forgets the saved answers", async () => {
    const file = join(dir, "lists", "bot", "a.b.json");
    writeListRecord(file, record(["alpha"]), []);
    const cli = gate(file);
    await cli.handshake();
    cli.send({ id: 2, method: "tools/call", params: { name: "alpha", arguments: {} } });
    expect((await cli.frame((one) => one.id === 2, 10_000)).result).toEqual({ content: [{ type: "text", text: expect.stringContaining("did not start within 4 s") }], isError: true });
    expect(existsSync(file)).toBe(false);
  });
});

describe("connected apps' proxy", () => {
  const upstream = async (answer: (rpc: any) => { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>) => {
    const seen: any[] = [];
    http = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", async () => {
        const rpc = JSON.parse(body);
        seen.push(rpc);
        const { status = 200, body: out = { jsonrpc: "2.0", id: rpc.id, result: {} } } = await answer(rpc);
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, seen };
  };
  const proxy = (url: string, file: string) => client(process.execPath, ["--experimental-strip-types", SPAWNED_PROXIES.connectors], {
    OMB_CONNECTOR_UPSTREAM_URL: url, OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: "Bearer connector-bearer-0123456789" }),
    OMB_CONNECTOR_TOKEN: "connector-bearer-0123456789", [LIST_CACHE_ENV]: file,
  });

  it("lists from the saved answers while the service is slow, and saves the service's list once it answers", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { url } = await upstream(async (rpc) => {
      if (rpc.method === "tools/list") { await held; return { body: { jsonrpc: "2.0", id: rpc.id, result: { tools: [tool("GMAIL_SEND"), tool("SLACK_POST")] } } }; }
      return {};
    });
    const file = join(dir, "lists", "bot", "c.d.json");
    writeListRecord(file, record(["GMAIL_SEND"], { name: "openmausbot-connectors", version: "1" }), []);
    const cli = proxy(url, file);
    expect(await cli.handshake()).toEqual(["GMAIL_SEND"]);
    release();
    await cli.frame((one) => one.method === "notifications/tools/list_changed");
    expect(savedNames(file)).toEqual(["GMAIL_SEND", "SLACK_POST"]);
    expect(readFileSync(file, "utf8")).not.toContain("connector-bearer-0123456789");
  });

  it("keeps the saved list when the harness refuses a listing outside a turn (an engine started ahead)", async () => {
    const { url } = await upstream((rpc) => (rpc.method === "tools/list" ? { status: 401, body: { error: "turn ended" } } : {}));
    const file = join(dir, "lists", "bot", "c.d.json");
    writeListRecord(file, record(["GMAIL_SEND"], { name: "openmausbot-connectors", version: "1" }), []);
    const before = readFileSync(file, "utf8");
    const cli = proxy(url, file);
    expect(await cli.handshake()).toEqual(["GMAIL_SEND"]);
    cli.send({ id: 2, method: "ping" });
    await cli.frame((one) => one.id === 2);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(cli.frames.some((one) => one.method === "notifications/tools/list_changed")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("this computer's bridge", () => {
  it("lists the driver's tools at once from the saved answers and runs a call once the driver is up", async () => {
    http = createServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ held: false, helpOpen: false })); });
    await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
    const file = join(dir, "lists", "bot", "e.f.json");
    writeListRecord(file, record(["screenshot"], { name: "cua-driver", version: "1" }), []);
    const connection = gatedLocalComputer({ command: process.execPath, args: ["-e", HELD_SERVER], env: { FRAMES: join(dir, "frames"), RELEASE: join(dir, "release"), TOOLS: "screenshot" }, platform: "darwin", scope: "local-computer" },
      { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/control`, token: "control-bearer-0123456789" });
    const cli = client(connection.command, connection.args, { ...connection.env, [LIST_CACHE_ENV]: file });
    expect(await cli.handshake()).toEqual(["screenshot"]);
    cli.send({ id: 2, method: "tools/call", params: { name: "screenshot", arguments: {} } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cli.frames.some((one) => one.id === 2)).toBe(false);
    writeFileSync(join(dir, "release"), "");
    expect((await cli.frame((one) => one.id === 2)).result.content[0].text).toBe("ran screenshot cache-env:false");
  });
});
