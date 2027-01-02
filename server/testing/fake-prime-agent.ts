#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  console.log("0.10.10");
  process.exit(0);
}

const env = process.env;
const log = env.FAKE_PRIME_LOG;
if (!log) throw new Error("Missing fixture log");
const record = (method: string, fields: object = {}) =>
  appendFileSync(log, JSON.stringify({ method, pid: process.pid, ...fields }) + "\n");

function resolveAgentDir(): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  const configured = env.PRIME_AGENT_CODING_AGENT_DIR?.trim() || "~/.prime/agent";
  if (configured === "~") return home;
  if (configured.startsWith("~/") || configured.startsWith("~\\")) return join(home, configured.slice(2));
  return configured;
}

function descriptorPath(agentDir: string, socket: string): string {
  const key = createHash("sha256").update(socket).digest("hex").slice(0, 16);
  return join(agentDir, "daemon-workers", `${key}.json`);
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== "ESRCH"; }
}

function spawnDetachedWorker(): Promise<{ pid: number; port: number }> {
  const script = [
    'const net = require("node:net");',
    'const server = net.createServer((conn) => {',
    '  conn.once("data", () => process.exit(0));',
    '});',
    'process.on("SIGTERM", () => process.exit(0));',
    'server.listen(0, "127.0.0.1", () => {',
    '  const addr = server.address();',
    '  process.stdout.write(String(addr.port) + "\\n");',
    '});',
  ].join("\n");
  const worker = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  return new Promise((resolve, reject) => {
    let buffer = "";
    const fail = (error: unknown) => {
      worker.stdout.destroy();
      worker.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    worker.once("error", fail);
    worker.once("exit", (code) => fail(new Error(`Worker exited before ready (${code})`)));
    worker.stdout.setEncoding("utf8");
    worker.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const port = Number(buffer.slice(0, newline).trim());
      worker.removeAllListeners("error");
      worker.removeAllListeners("exit");
      worker.stdout.destroy();
      worker.unref();
      if (!Number.isInteger(port) || port <= 0 || typeof worker.pid !== "number") {
        reject(new Error("Invalid detached worker port"));
        return;
      }
      resolve({ pid: worker.pid, port });
    });
  });
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return true;
}

async function stopWorker(pid: number, port: number): Promise<boolean> {
  if (!processAlive(pid)) return true;
  let sentStop = false;
  let timedOut = false;
  await new Promise<void>((resolve) => {
    const conn = createConnection({ host: "127.0.0.1", port });
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.destroy();
      resolve();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      settle();
    }, 1_000);
    conn.once("connect", () => {
      sentStop = true;
      conn.write("stop\n");
    });
    conn.once("close", settle);
    conn.on("error", settle);
  });
  if (!processAlive(pid)) return true;
  if (sentStop && !timedOut && await waitForProcessExit(pid, 1_000)) return true;
  try { process.kill(pid, "SIGTERM"); } catch {}
  if (await waitForProcessExit(pid, 1_000)) return true;
  try { process.kill(pid, "SIGKILL"); } catch {}
  return waitForProcessExit(pid, 2_000);
}

const agentDir = resolveAgentDir();
if (argv[0] === "shutdown") {
  const socket = env.PRIME_AGENT_DAEMON_SOCKET;
  if (argv.length !== 2 || argv[1] !== "--force" || !socket) process.exit(2);
  if (env.PRIME_API_KEY || env.PRIME_TEAM_ID || env.ANTHROPIC_API_KEY || env.AZURE_OPENAI_API_KEY || env.GEMINI_ACCESS_TOKEN
    || env.DEEPSEEK_API_KEY || env.CLOUDFLARE_API_KEY || env.ANTHROPIC_OAUTH_TOKEN) process.exit(2);
  const descriptor = descriptorPath(agentDir, socket);
  if (!existsSync(descriptor)) process.exit(2);
  const tracked = JSON.parse(readFileSync(descriptor, "utf8")) as { socket?: string; pid?: number; port?: number };
  if (tracked.socket !== socket || typeof tracked.pid !== "number" || typeof tracked.port !== "number") process.exit(2);
  const stopped = await stopWorker(tracked.pid, tracked.port);
  unlinkSync(descriptor);
  record("shutdown", { argv, socket, agentDir, workerPid: tracked.pid, workerStopped: stopped });
  process.exit(!stopped || env.FAKE_PRIME_SHUTDOWN_FAIL ? 1 : 0);
}

const arg = (flag: string) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
const cwd = arg("--cwd");
if (!cwd || realpathSync(cwd) !== realpathSync(process.cwd()) || arg("--mode") !== "acp") process.exit(2);
const discovery = argv.includes("--no-session");
const socket = arg("--daemon-socket");
if (!socket || env.PRIME_AGENT_DAEMON_SOCKET !== socket) process.exit(2);
let workerPid: number | undefined;
if (discovery) {
  const worker = await spawnDetachedWorker();
  workerPid = worker.pid;
  const descriptor = descriptorPath(agentDir, socket);
  mkdirSync(join(agentDir, "daemon-workers"), { recursive: true });
  writeFileSync(descriptor, JSON.stringify({ socket, pid: workerPid, port: worker.port }));
} else if (!arg("--session-dir")) process.exit(2);
const authPath = join(agentDir, "auth.json");
const seededAuth = existsSync(authPath);
record("launch", {
  argv, cwd, socket, envSocket: env.PRIME_AGENT_DAEMON_SOCKET, agentDir, workerPid, telemetry: env.PRIME_AGENT_TELEMETRY,
  seededAuth,
  seededAuthContent: seededAuth ? readFileSync(authPath, "utf8") : undefined,
  seededModels: existsSync(join(agentDir, "models.json")),
  seededSettings: existsSync(join(agentDir, "settings.json")),
  primeKey: env.PRIME_API_KEY === "fixture-key", team: env.PRIME_TEAM_ID === "fixture-team",
  providerKey: env.ANTHROPIC_API_KEY === "fixture-provider",
  workspaceKey: Boolean(env.OPENCODE_API_KEY || env.OMB_OPENAI_API_KEY),
});

const first = '["prime-inference","PrimeIntellect/INTELLECT-4"]';
const second = '["alternate","PrimeIntellect/INTELLECT-4"]';
const plain = '["openai","gpt-5-nano"]';
const extra: string[] = JSON.parse(env.FAKE_PRIME_EXTRA_IDS ?? "[]");
const models = [
  { value: first, name: "INTELLECT-4 (prime-inference)" },
  { value: second, name: "INTELLECT-4 (alternate)" },
  { value: plain, name: "GPT-5 Nano (openai)" },
  ...extra.map((value) => ({ value, name: "Extra" })),
];
let model = arg("--provider") ? JSON.stringify([arg("--provider"), arg("--model")]) : first;
let variant = "off";
const levels = () => model === first ? ["off", "low", "medium", "high", "max"]
  : model === second ? ["off", "high"]
  : ["off"];
const configOptions = () => {
  const options: object[] = [
    { id: "model", category: "model", type: "select", currentValue: model, options: models },
  ];
  const available = levels();
  if (available.some((level) => level !== "off")) {
    options.push({
      id: "thought_level", category: "thought_level", type: "select", currentValue: variant,
      options: available.map((value) => ({ value, name: value })),
    });
  }
  return options;
};
let sessionId: string | undefined;
let pending: number | undefined;
const send = (frame: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const reply = (id: number, result: object) => send({ id, result });
const fail = (id: number, data: object) => send({ id, error: { code: -32603, message: "Internal error", data } });
const chunk = (text: string) => send({ method: "session/update", params: { sessionId,
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    record(method);
    reply(id, { protocolVersion: 1, authMethods: [], _meta: { steering: { supported: true } },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true, embeddedContext: true } } });
  } else if (method === "session/new" || method === "session/load") {
    if (sessionId) { fail(id, { details: "One session per connection" }); continue; }
    if (discovery && env.FAKE_PRIME_DISCOVERY_FAIL) { fail(id, { category: "authentication" }); continue; }
    sessionId = method === "session/new" ? randomUUID() : params.sessionId;
    const mounts = params.mcpServers.map((mount: { name: string; type?: string; url?: string; headers?: unknown }) => ({
      name: mount.name, type: mount.type, url: mount.url, hasHeaders: Array.isArray(mount.headers),
    }));
    record(method, { sessionId, cwd: params.cwd, mounts });
    reply(id, { ...(method === "session/new" ? { sessionId } : {}), configOptions: configOptions() });
  } else if (method === "session/set_config_option") {
    const { configId, value } = params;
    record(method, { configId, value });
    if (configId === "model" && models.some((entry) => entry.value === value)) { model = value; variant = "off"; }
    else if (configId === "thought_level" && levels().includes(value)) variant = value;
    else { fail(id, { details: "Unsupported option" }); continue; }
    reply(id, { configOptions: configOptions() });
  } else if (method === "session/prompt") {
    record(method, { sessionId, model, variant, note: params.prompt.at(-1)?.text,
      image: params.prompt.some((item: { type: string }) => item.type === "image") });
    if (env.FAKE_PRIME_ERROR) fail(id, JSON.parse(env.FAKE_PRIME_ERROR));
    else if (env.FAKE_PRIME_STEER) { pending = id; chunk("working"); }
    else { chunk("Prime fixture reply"); reply(id, { stopReason: "end_turn" }); }
  } else if (method === "_session/steering") {
    record(method, { sessionId: params.sessionId, text: params.prompt[0].text });
    if (pending !== undefined && env.FAKE_PRIME_STEER !== "promptRequired") {
      reply(id, { outcome: "injected" });
      reply(pending, { stopReason: "end_turn" });
      pending = undefined;
    } else {
      reply(id, { outcome: "promptRequired", reason: "noRunningTurn" });
      if (pending !== undefined) {
        reply(pending, { stopReason: "end_turn" });
        pending = undefined;
      }
    }
  } else {
    record(method);
    send({ id, error: { code: -32601, message: "Unsupported method" } });
  }
}
