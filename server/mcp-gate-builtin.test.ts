import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { harnessMcpTokenEnv, type HarnessMcpKind } from "./harness-mcp-token.ts";
import { MAX_INPUT_BYTES } from "./harness-mcp-request.ts";
import { createBuiltinUpstream, matchBuiltinUpstream } from "./mcp-gate-builtin.ts";
import { gateServer } from "./mcp-gate-config.ts";
import { LIST_CACHE_ENV, writeListRecord } from "./mcp-list-front.ts";
import { descendantsOf } from "./proc-descendants.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { childEnv } from "./testing/omb-env.ts";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "mcp-gate.ts");
const HARNESS_KINDS: readonly HarnessMcpKind[] = ["browser", "computer", "data", "email", "device", "icloudcalendar"];
/** Every five-second timer of the gate takes 200 ms. */
const FAST_CLOCK = ["--import", `data:text/javascript,${encodeURIComponent("const later = setTimeout; globalThis.setTimeout = (run, ms, ...rest) => later(run, ms === 5_000 ? 200 : ms, ...rest);")}`];

interface RpcFrame {
  jsonrpc?: string;
  id?: string | number | null;
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    serverInfo?: { name: string };
    instructions?: string;
  };
  error?: { code: number; message: string };
}

const toolNames = (frame: RpcFrame) => (frame.result?.tools ?? []).map((tool) => tool.name);
const firstText = (frame: RpcFrame) => frame.result?.content?.[0]?.text ?? "";

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function startGate(env: Record<string, string>, extraArgs: string[] = [], nodeArgs: string[] = []) {
  const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", ...nodeArgs, GATE, ...extraArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv(env),
  }) as ChildProcessWithoutNullStreams;

  let buffer = "";
  let stderr = "";
  const waiters = new Map<string, { resolve: (frame: RpcFrame) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const queued = new Map<string, RpcFrame>();
  const keyOf = (id: unknown) => `${typeof id}:${String(id)}`;

  proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  proc.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const frame = JSON.parse(line) as RpcFrame;
      const key = keyOf(frame.id);
      const waiter = waiters.get(key);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiters.delete(key);
        waiter.resolve(frame);
      } else {
        queued.set(key, frame);
      }
    }
  });
  proc.on("exit", (code, signal) => {
    const error = new Error(`mcp-gate exited (${code ?? signal}): ${stderr}`);
    for (const waiter of waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    waiters.clear();
  });

  const write = (line: string) => { proc.stdin.write(`${line}\n`); };

  const sendRaw = (line: string, expectId: string | number | null): Promise<RpcFrame> => {
    const key = keyOf(expectId);
    const existing = queued.get(key);
    if (existing) {
      queued.delete(key);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(key);
        reject(new Error(`timed out waiting for id=${String(expectId)}: ${stderr}`));
      }, 10_000);
      timer.unref?.();
      waiters.set(key, { resolve, reject, timer });
      write(line);
    });
  };

  const rpc = (id: string | number | null, method: string, params: Record<string, unknown> = {}) =>
    sendRaw(JSON.stringify({ jsonrpc: "2.0", id, method, params }), id);

  const waitExit = (): Promise<number | null> => new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve(proc.exitCode);
    proc.once("exit", (code) => resolve(code));
  });

  return { proc, rpc, write, sendRaw, waitExit };
}

describe("matchBuiltinUpstream", () => {
  it("matches agents and eligible harness-MCP kinds with OMB_* and ELECTRON_RUN_AS_NODE=1 env", () => {
    expect(matchBuiltinUpstream({
      command: process.execPath,
      args: [SPAWNED_PROXIES.agents],
      env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", OMB_COMMS_TOKEN: "tok", ELECTRON_RUN_AS_NODE: "1" },
    })).toEqual({ kind: "agents" });

    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.agents] })).toEqual({ kind: "agents" });

    for (const kind of HARNESS_KINDS.filter((kind) => kind !== "computer")) {
      expect(matchBuiltinUpstream({
        command: process.execPath,
        args: [SPAWNED_PROXIES.harnessMcp, kind],
        env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", [harnessMcpTokenEnv(kind)]: "tok", ELECTRON_RUN_AS_NODE: "1" },
      })).toEqual({ kind: "harnessMcp", family: kind });
    }
    expect(matchBuiltinUpstream({
      command: process.execPath,
      args: [SPAWNED_PROXIES.harnessMcp, "computer"],
      env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", [harnessMcpTokenEnv("computer")]: "tok", ELECTRON_RUN_AS_NODE: "1" },
    })).toBeNull();
  });

  it("falls back for other commands, extra args, invalid env, and runtime env overrides", () => {
    expect(matchBuiltinUpstream({ command: `${process.execPath}-other`, args: [SPAWNED_PROXIES.agents] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: ["--max-old-space-size=512", SPAWNED_PROXIES.agents] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.agents, "extra"] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "unknown"] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.mcpRemote] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.connectors] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.agents], env: [] })).toBeNull();
    expect(matchBuiltinUpstream({ command: process.execPath, args: [SPAWNED_PROXIES.agents], env: { OMB_HARNESS_URL: 123 } })).toBeNull();

    for (const override of [{ NODE_OPTIONS: "--max-old-space-size=256" }, { TZ: "UTC" }, { ELECTRON_RUN_AS_NODE: "0" }]) {
      expect(matchBuiltinUpstream({
        command: process.execPath,
        args: [SPAWNED_PROXIES.harnessMcp, "data"],
        env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", ...override },
      }), JSON.stringify(override)).toBeNull();
    }
  });
});

describe("mcp-gate in-process built-ins", () => {
  let scratch: string;
  let gates: ChildProcessWithoutNullStreams[] = [];
  let server: Server | undefined;
  let baseUrl = "";
  let onRequest: (req: IncomingMessage, res: ServerResponse, body: string) => void;

  const dataServer = (extraEnv: Record<string, string> = {}) => ({
    command: process.execPath,
    args: [SPAWNED_PROXIES.harnessMcp, "data"],
    env: { OMB_HARNESS_URL: baseUrl, [harnessMcpTokenEnv("data")]: "data-token", ELECTRON_RUN_AS_NODE: "1", ...extraEnv },
  });

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), "omb-gate-builtin-"));
    gates = [];
    onRequest = (_req, res) => { res.writeHead(404).end(); };
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => onRequest(req, res, Buffer.concat(chunks).toString("utf8")));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const gate of gates) await waitForExit(gate, { signal: "SIGTERM" });
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await removeTempDir(scratch);
  });

  it("hosts a scoped agents built-in in-process with no child process", async () => {
    const seenAuth: string[] = [];
    onRequest = (req, res) => {
      seenAuth.push(String(req.headers.authorization ?? ""));
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.startsWith("/api/internal/agents")) {
        res.end(JSON.stringify({ bots: [{ id: "b-2", name: "Helper", title: "Assistant", status: "available" }] }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    };

    const gated = gateServer({
      name: "agents",
      server: {
        command: process.execPath,
        args: [SPAWNED_PROXIES.agents],
        env: { OMB_HARNESS_URL: baseUrl, OMB_COMMS_TOKEN: "secret-comms", OMB_BOT_ID: "b-1", OMB_THREAD_ID: "t-1", ELECTRON_RUN_AS_NODE: "1" },
      },
      threadId: "t-1",
      budget: 0,
      toolScope: { allow: ["mcp:agents:list_bots"] },
    })!;

    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill") });
    gates.push(gate.proc);

    const init = await gate.rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    expect(init.result?.serverInfo).toMatchObject({ name: "openmausbot-agents" });
    gate.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));

    const listed = await gate.rpc(2, "tools/list");
    expect(toolNames(listed)).toEqual(["list_bots"]);
    if (process.platform !== "win32") expect(descendantsOf(gate.proc.pid!)).toEqual([]);

    const allowed = await gate.rpc(3, "tools/call", { name: "list_bots", arguments: {} });
    expect(firstText(allowed)).toContain("Helper");
    expect(seenAuth).toContain("Bearer secret-comms");

    const denied = await gate.rpc(4, "tools/call", { name: "recall", arguments: { query: "hi" } });
    expect(denied.error?.code).toBe(-32602);

    const ping = await gate.rpc(5, "ping");
    expect(ping.result).toEqual({});

    gate.proc.stdin.end();
    expect(await gate.waitExit()).toBe(0);
  });

  it("hosts a scoped harness-MCP built-in in-process with no child process", async () => {
    const seen: Array<{ url: string | undefined; auth: string | undefined }> = [];
    onRequest = (req, res, body) => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      const { method } = JSON.parse(body) as { method?: string };
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "tools/list") {
        res.end(JSON.stringify({
          result: {
            tools: [
              { name: "data_query", description: "Query", inputSchema: { type: "object", properties: {} } },
              { name: "data_drop", description: "Drop", inputSchema: { type: "object", properties: {} } },
            ],
          },
        }));
        return;
      }
      res.end(JSON.stringify({ result: { content: [{ type: "text", text: "rows" }] } }));
    };

    const gated = gateServer({
      name: "data",
      server: dataServer(),
      threadId: "t-data",
      budget: 0,
      toolScope: { deny: ["mcp:data:data_drop"] },
    })!;

    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill") });
    gates.push(gate.proc);

    const init = await gate.rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    expect(init.result?.serverInfo).toMatchObject({ name: "openmausbot-data" });
    expect(typeof init.result?.instructions).toBe("string");

    const listed = await gate.rpc(2, "tools/list");
    expect(toolNames(listed)).toEqual(["data_query"]);
    if (process.platform !== "win32") expect(descendantsOf(gate.proc.pid!)).toEqual([]);

    const allowed = await gate.rpc(3, "tools/call", { name: "data_query", arguments: {} });
    expect(firstText(allowed)).toBe("rows");
    expect(seen).toEqual([
      { url: "/api/internal/data/mcp", auth: "Bearer data-token" },
      { url: "/api/internal/data/mcp", auth: "Bearer data-token" },
    ]);

    const denied = await gate.rpc(4, "tools/call", { name: "data_drop", arguments: {} });
    expect(denied.error?.code).toBe(-32602);

    gate.proc.stdin.end();
    expect(await gate.waitExit()).toBe(0);
  });

  it("caps a built-in list after the tool selection excludes tools", async () => {
    onRequest = (_req, res, body) => {
      const { method } = JSON.parse(body) as { method?: string };
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "tools/list") {
        res.end(JSON.stringify({ result: { tools: [
          { name: "data_drop", description: "Drop", inputSchema: { type: "object", properties: {} } },
          { name: "data_query", description: "Query", inputSchema: { type: "object", properties: {} } },
        ] } }));
        return;
      }
      res.end(JSON.stringify({ result: { content: [{ type: "text", text: "rows" }] } }));
    };

    const gated = gateServer({
      name: "data",
      server: dataServer(),
      threadId: "t-limit",
      budget: 0,
      toolScope: { deny: ["mcp:data:data_drop"] },
    })!;
    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill-limit"), OMB_TOOL_LIMIT: "1" });
    gates.push(gate.proc);

    const listed = await gate.rpc(1, "tools/list");
    expect(toolNames(listed)).toEqual(["data_query"]);

    gate.proc.stdin.end();
    expect(await gate.waitExit()).toBe(0);
  });

  it("caps in-flight harness-MCP requests at 16", async () => {
    const held: Array<() => void> = [];
    let allHeld!: () => void;
    const sixteenArrived = new Promise<void>((resolve) => { allHeld = resolve; });

    onRequest = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      held.push(() => res.end(JSON.stringify({ result: { content: [{ type: "text", text: "rows" }] } })));
      if (held.length === 16) allHeld();
    };

    const gated = gateServer({ name: "data", server: dataServer(), threadId: "t-cap", budget: 8_000 })!;
    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill-cap") });
    gates.push(gate.proc);

    const inFlight = Array.from({ length: 16 }, (_, i) => gate.rpc(100 + i, "tools/call", { name: "data_query", arguments: {} }));
    await sixteenArrived;
    const seventeenth = await gate.rpc(200, "tools/call", { name: "data_query", arguments: {} });
    expect(seventeenth.result?.isError).toBe(true);
    expect(firstText(seventeenth)).toContain("Too many pending data requests");

    for (const release of held) release();
    const settled = await Promise.all(inFlight);
    expect(settled.every((reply) => firstText(reply) === "rows")).toBe(true);

    gate.proc.stdin.end();
    expect(await gate.waitExit()).toBe(0);
  });

  it("returns a JSON-RPC parse error for malformed lines when unscoped", async () => {
    const gated = gateServer({ name: "data", server: dataServer(), threadId: "t-parse", budget: 8_000 })!;
    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill-parse") });
    gates.push(gate.proc);

    const reply = await gate.sendRaw("{not-json", null);
    expect(reply.error).toEqual({ code: -32700, message: "Parse error." });

    gate.proc.stdin.end();
    expect(await gate.waitExit()).toBe(0);
  });

  it("keeps runtime env overrides on the child-process path", async () => {
    onRequest = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        result: { tools: [{ name: "data_query", description: "Query", inputSchema: { type: "object", properties: {} } }] },
      }));
    };

    const gated = gateServer({
      name: "data",
      server: dataServer({ TZ: "UTC" }),
      threadId: "t-fallback",
      budget: 0,
      toolScope: { deny: ["mcp:data:data_drop"] },
    })!;

    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill-fallback") });
    gates.push(gate.proc);

    const listed = await gate.rpc(1, "tools/list");
    expect(toolNames(listed)).toEqual(["data_query"]);
    if (process.platform !== "win32") expect(descendantsOf(gate.proc.pid!).length).toBeGreaterThan(0);

    gate.proc.stdin.end();
    expect(await gate.waitExit()).toBe(0);
  });

  it("aborts in-flight harness requests on stop()", async () => {
    let requestArrived!: () => void;
    let requestClosed!: () => void;
    let closedEarly = false;
    const arrived = new Promise<void>((resolve) => { requestArrived = resolve; });
    const closed = new Promise<void>((resolve) => { requestClosed = resolve; });

    onRequest = (_req, res) => {
      res.on("close", () => {
        if (!res.writableEnded) {
          closedEarly = true;
          requestClosed();
        }
      });
      requestArrived();
    };

    const lines: string[] = [];
    const upstream = createBuiltinUpstream(
      { kind: "agents" },
      { OMB_HARNESS_URL: baseUrl, OMB_COMMS_TOKEN: "tok", OMB_BOT_ID: "b-1", OMB_THREAD_ID: "t-1" },
      { name: "agents", onLine: (line) => lines.push(line), onExit: () => {} },
    );

    upstream.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_bots", arguments: {} } }));
    await arrived;
    expect(closedEarly).toBe(false);
    await upstream.stop();
    await closed;
    expect(lines).toEqual([]);
  });

  it("flushes in-flight replies after stdin EOF with --config-env", async () => {
    let releaseCall!: () => void;
    let callArrived!: () => void;
    const arrived = new Promise<void>((resolve) => { callArrived = resolve; });

    onRequest = (_req, res, body) => {
      const { method } = JSON.parse(body) as { method?: string };
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "tools/list") {
        res.end(JSON.stringify({ result: { tools: [{ name: "data_query", description: "Query", inputSchema: { type: "object", properties: {} } }] } }));
        return;
      }
      releaseCall = () => res.end(JSON.stringify({ result: { content: [{ type: "text", text: "flushed-after-eof" }] } }));
      callArrived();
    };

    const configEnvName = `OMB_GATE_CONFIG_${"a".repeat(64)}`;
    const gated = gateServer({
      name: "data",
      server: dataServer(),
      threadId: "t-eof",
      budget: 0,
      toolScope: { allow: ["mcp:data:data_query"] },
      configEnvName,
    })!;

    const gate = startGate(gated.env, gated.args.slice(1));
    gates.push(gate.proc);

    expect(toolNames(await gate.rpc(1, "tools/list"))).toEqual(["data_query"]);
    if (process.platform !== "win32") expect(descendantsOf(gate.proc.pid!)).toEqual([]);

    const callPromise = gate.rpc(2, "tools/call", { name: "data_query", arguments: {} });
    await arrived;
    gate.proc.stdin.end();
    releaseCall();

    expect(firstText(await callPromise)).toBe("flushed-after-eof");
    expect(await gate.waitExit()).toBe(0);
  });

  it("runs a tool call held by the list front before stdin ends", async () => {
    let releaseList!: () => void;
    let listArrived!: () => void;
    const listReady = new Promise<void>((resolve) => { listArrived = resolve; });
    let callArrived!: () => void;
    const callReady = new Promise<void>((resolve) => { callArrived = resolve; });
    onRequest = (_req, res, body) => {
      const { method } = JSON.parse(body) as { method?: string };
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "tools/list") {
        listArrived();
        releaseList = () => res.end(JSON.stringify({ result: { tools: [{ name: "data_query", description: "Query", inputSchema: { type: "object", properties: {} } }] } }));
        return;
      }
      callArrived();
      res.end(JSON.stringify({ result: { content: [{ type: "text", text: "after-eof" }] } }));
    };
    const record = join(scratch, "list-record.json");
    writeListRecord(record, {
      v: 1,
      savedAt: Date.now(),
      protocol: "2024-11-05",
      answers: {
        initialize: { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "saved" } } },
        "tools/list": { result: { tools: [{ name: "data_query", description: "Query", inputSchema: { type: "object", properties: {} } }] } },
      },
    }, []);
    const gated = gateServer({ name: "data", server: dataServer(), threadId: "t-eof-front", budget: 8_000 })!;
    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill-eof-front"), [LIST_CACHE_ENV]: record });
    gates.push(gate.proc);

    const init = await gate.rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    expect(init.result?.serverInfo).toMatchObject({ name: "saved" });
    expect(toolNames(await gate.rpc(2, "tools/list"))).toEqual(["data_query"]);
    const call = gate.rpc(3, "tools/call", { name: "data_query", arguments: {} });
    await within(listReady, "live list arrival");
    gate.proc.stdin.end();
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseList();

    expect(firstText(await within(call, "held call after EOF"))).toBe("after-eof");
    await within(callReady, "call arrival");
    expect(await within(gate.waitExit(), "EOF exit after deferred call")).toBe(0);
  }, 15_000);

  it("bounds a violation drain when output cannot flush", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let violations = 0;
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
    const upstream = createBuiltinUpstream({ kind: "harnessMcp", family: "data" }, dataServer().env, {
      name: "data",
      onLine: () => {},
      onExit: (code) => resolveExit(code),
      onViolation: () => { violations++; },
      flushOutput: () => {},
    });
    try {
      upstream.send(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"data_query","arguments":{"pad":"${"x".repeat(1_100_000)}"}}}`);
      await vi.waitFor(() => expect(violations).toBe(1), 5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      expect(await within(exited, "bounded violation drain")).toBe(1);
      expect(violations).toBe(1);
    } finally {
      upstream.stopSync();
    }
  }, 10_000);

  it("exits with code 1 on oversized harness-MCP input frames", async () => {
    const gated = gateServer({ name: "data", server: dataServer(), threadId: "t-big", budget: 8_000 })!;
    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill-big") });
    gates.push(gate.proc);

    gate.write(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"data_query","arguments":{"pad":"${"x".repeat(1_100_000)}"}}}`);
    expect(await gate.waitExit()).toBe(1);
  });

  it("keeps the violation status when EOF shutdown interrupts the drain", async () => {
    let markSiblingArrived!: () => void;
    const siblingArrived = new Promise<void>((resolve) => { markSiblingArrived = resolve; });
    onRequest = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      markSiblingArrived();
    };
    const gated = gateServer({ name: "data", server: dataServer(), threadId: "t-eof-violation", budget: 8_000 })!;
    const gate = startGate({ ...gated.env, OMB_GATE_SPILL_DIR: join(scratch, "spill-eof-violation") }, [], FAST_CLOCK);
    gates.push(gate.proc);

    const sibling = gate.rpc(1, "tools/call", { name: "data_query", arguments: {} });
    void sibling.catch(() => {});
    await within(siblingArrived, "sibling arrival");
    gate.write(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"data_query","arguments":{"pad":"${"x".repeat(1_100_000)}"}}}`);
    gate.proc.stdin.end();

    expect(await within(gate.waitExit(), "forced EOF exit")).toBe(1);
  }, 15_000);

  it("answers a request sent immediately before input ends", async () => {
    onRequest = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { content: [{ type: "text", text: "before-eof" }] } }));
    };
    let resolveReply!: (frame: RpcFrame) => void;
    const replied = new Promise<RpcFrame>((resolve) => { resolveReply = resolve; });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
    const upstream = createBuiltinUpstream({ kind: "harnessMcp", family: "data" }, dataServer().env, {
      name: "data",
      onLine: (line) => resolveReply(JSON.parse(line) as RpcFrame),
      onExit: (code) => resolveExit(code),
      flushOutput: (done) => done(),
    });

    try {
      upstream.send(JSON.stringify({ jsonrpc: "2.0", id: "late", method: "tools/call", params: { name: "data_query", arguments: {} } }));
      upstream.endInput();
      expect(firstText(await within(replied, "reply before EOF"))).toBe("before-eof");
      expect(await within(exited, "EOF exit")).toBe(0);
    } finally {
      upstream.stopSync();
    }
  });

  it("drains accepted siblings after an input-limit violation and suppresses queued writes", async () => {
    let releaseSibling: (() => void) | undefined;
    let markSiblingArrived: (() => void) | undefined;
    const siblingArrived = new Promise<void>((resolve) => { markSiblingArrived = resolve; });
    let afterCalls = 0;
    onRequest = (_req, res, body) => {
      const frame = JSON.parse(body) as { method?: string; params?: { name?: string } };
      res.writeHead(200, { "content-type": "application/json" });
      if (frame.method === "tools/list") {
        res.end(JSON.stringify({ result: { tools: [{ name: "data_query", inputSchema: { type: "object", properties: {} } }] } }));
        return;
      }
      if (frame.params?.name === "sibling") {
        markSiblingArrived?.();
        releaseSibling = () => res.end(JSON.stringify({ result: { content: [{ type: "text", text: "released:sibling" }] } }));
        return;
      }
      if (frame.params?.name === "after") afterCalls += 1;
      res.end(JSON.stringify({ result: { content: [{ type: "text", text: "after" }] } }));
    };

    const replies: RpcFrame[] = [];
    const waiters = new Map<string, { resolve: (frame: RpcFrame) => void; reject: (error: Error) => void }>();
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
    const upstream = createBuiltinUpstream({ kind: "harnessMcp", family: "data" }, dataServer().env, {
      name: "data",
      onLine: (line) => {
        const frame = JSON.parse(line) as RpcFrame;
        replies.push(frame);
        const key = String(frame.id);
        const waiter = waiters.get(key);
        if (waiter) {
          waiters.delete(key);
          waiter.resolve(frame);
        }
      },
      onExit: (code) => {
        const error = new Error(`upstream exited ${code}`);
        for (const waiter of waiters.values()) waiter.reject(error);
        waiters.clear();
        resolveExit(code);
      },
      flushOutput: (done) => done(),
    });
    const reply = (id: string) => {
      const existing = replies.find((frame) => String(frame.id) === id);
      if (existing) return Promise.resolve(existing);
      return new Promise<RpcFrame>((resolve, reject) => { waiters.set(id, { resolve, reject }); });
    };

    try {
      const listed = within(reply("list"), "initial tools/list");
      void listed.catch(() => {});
      upstream.send(JSON.stringify({ jsonrpc: "2.0", id: "list", method: "tools/list", params: {} }));
      await listed;

      const siblingReply = within(reply("sibling"), "sibling reply after limit");
      void siblingReply.catch(() => {});
      upstream.send(JSON.stringify({ jsonrpc: "2.0", id: "sibling", method: "tools/call", params: { name: "sibling", arguments: {} } }));
      await within(siblingArrived, "sibling arrival");

      upstream.send(" ".repeat(MAX_INPUT_BYTES + 1));
      upstream.send(JSON.stringify({ jsonrpc: "2.0", id: "after", method: "tools/call", params: { name: "after", arguments: {} } }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseSibling?.();

      const sibling = await siblingReply;
      expect(firstText(sibling)).toBe("released:sibling");
      expect(afterCalls).toBe(0);
      expect(replies.some((frame) => frame.id === "after")).toBe(false);
      expect(await within(exited, "drained exit")).toBe(1);
    } finally {
      upstream.stopSync();
    }
  });
});
