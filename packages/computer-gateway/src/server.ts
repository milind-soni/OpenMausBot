import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { open, mkdir, rename, unlink, lstat, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve, normalize, relative, dirname, basename, sep } from "node:path";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { Buffer } from "node:buffer";
import { jsonError, jsonOk, httpStatusFromCode } from "./response.ts";
import { isValidBase64, validatePng, validateJpeg } from "./image.ts";
import { parseS3Config, createS3SnapshotManager, type S3SnapshotManager } from "./s3-snapshot.ts";

export interface ProcessSpawner {
  spawn(command: string, args: string[], options: { cwd: string; env: Record<string, string>; detached: boolean; signal: AbortSignal }): ChildProcess;
}

export interface CuaSpawner {
  spawnCua(executable: string, socket: string, signal: AbortSignal): ChildProcess;
}

export const realProcessSpawner: ProcessSpawner = {
  spawn(command: string, args: string[], options: { cwd: string; env: Record<string, string>; detached: boolean; signal: AbortSignal }): ChildProcess {
    return spawn(command, args, { cwd: options.cwd, env: options.env, detached: options.detached, signal: options.signal, stdio: ["ignore", "pipe", "pipe"] });
  },
};

export const realCuaSpawner: CuaSpawner = {
  spawnCua(executable: string, socket: string, signal: AbortSignal): ChildProcess {
    return spawn(executable, ["mcp", "--socket", socket], { env: cuaMinimalEnv(), detached: false, signal, stdio: ["pipe", "pipe", "pipe"] });
  },
};

function cuaMinimalEnv(): Record<string, string> {
  return { HOME: "/home/cua", USER: "cua", DISPLAY: ":1", PATH: "/usr/local/bin:/usr/bin:/bin" };
}

function execMinimalEnv(): Record<string, string> {
  return { HOME: "/home/cua", USER: "cua", DISPLAY: ":1", PATH: "/usr/local/bin:/usr/bin:/bin" };
}

function constantTimeDigestEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}



interface RouteMatch {
  route: string;
  params: Record<string, string>;
}

function matchRoute(pathname: string): RouteMatch | null {
  if (pathname === "/health") return { route: "health", params: {} };
  if (pathname === "/v1/capabilities") return { route: "capabilities", params: {} };
  if (pathname === "/v1/exec") return { route: "exec", params: {} };
  if (pathname === "/v1/mcp") return { route: "mcp", params: {} };
  if (pathname === "/v1/screenshot") return { route: "screenshot", params: {} };
  if (pathname === "/v1/files") return { route: "files", params: {} };
  return null;
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes && !aborted) {
        aborted = true;
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
        req.resume();
        reject(new Error("body too large"));
        return;
      }
      if (!aborted) chunks.push(chunk);
    };
    const onEnd = () => { if (!aborted) resolve(Buffer.concat(chunks)); };
    const onError = (err: Error) => { if (!aborted) reject(err); };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function authHeader(req: IncomingMessage): string | null {
  const auth = req.headers["authorization"];
  if (!auth || typeof auth !== "string") return null;
  if (!auth.startsWith("Bearer ")) return null;
  return auth.slice(7);
}

function requireAuth(req: IncomingMessage, res: ServerResponse, tokenSha256: string): boolean {
  const provided = authHeader(req);
  if (!provided) {
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    res.end(jsonError("unauthorized", "unauthorized"));
    return false;
  }
  if (Buffer.byteLength(provided, "utf8") < 32) {
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    res.end(jsonError("unauthorized", "unauthorized"));
    return false;
  }
  const providedHash = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = Buffer.from(tokenSha256, "hex");
  if (!constantTimeDigestEqual(providedHash, expectedDigest)) {
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
    res.end(jsonError("unauthorized", "unauthorized"));
    return false;
  }
  return true;
}

function resolveWorkspacePath(workspace: string, rawPath: string | null): { resolved: string } | { error: { code: string; message: string } } {
  if (!rawPath) return { error: { code: "bad_request", message: "missing path query parameter" } };
  if (rawPath.length > 4096) return { error: { code: "bad_request", message: "path too long" } };
  if (rawPath.includes("\\")) return { error: { code: "bad_request", message: "invalid path" } };
  if (rawPath.includes("\0")) return { error: { code: "bad_request", message: "invalid path" } };
  if (rawPath.startsWith("/")) return { error: { code: "bad_request", message: "absolute path not allowed" } };
  const normalized = normalize(rawPath);
  if (normalized.startsWith("..") || normalized === "..") return { error: { code: "bad_request", message: "path traversal" } };
  const full = resolve(workspace, normalized);
  const workspaceResolved = resolve(workspace) + sep;
  if (!full.startsWith(workspaceResolved) && full !== resolve(workspace)) return { error: { code: "bad_request", message: "path traversal" } };
  return { resolved: full };
}

async function resolveSafeParent(workspace: string, childPath: string, createDirs: boolean): Promise<{ safeParent: string; fileName: string } | { error: { code: string; message: string } }> {
  const workspaceReal = await realpath(workspace);
  const fileName = basename(childPath);
  const parentDir = dirname(childPath);
  const rel = relative(workspaceReal, parentDir);
  if (rel === "" || rel === ".") {
    return { safeParent: workspaceReal, fileName };
  }
  const parts = rel.split(sep).filter(Boolean);
  let current = workspaceReal;

  for (const part of parts) {
    const next = resolve(current, part);
    try {
      const st = await lstat(next);
      if (st.isSymbolicLink()) {
        return { error: { code: "forbidden", message: "symlink in path" } };
      }
      if (!st.isDirectory()) {
        return { error: { code: "bad_request", message: "non-directory in path" } };
      }
      current = next;
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT" && createDirs) {
        await mkdir(next, { recursive: false });
        current = next;
      } else if (nodeErr.code === "ENOENT") {
        return { error: { code: "not_found", message: "not found" } };
      } else {
        return { error: { code: "internal_error", message: "filesystem error" } };
      }
    }
  }

  let resolvedParent: string;
  try {
    resolvedParent = await realpath(current);
  } catch {
    return { error: { code: "internal_error", message: "filesystem error" } };
  }

  const relCheck = relative(workspaceReal, resolvedParent);
  if (relCheck.startsWith("..") || (relCheck === "" && resolvedParent !== workspaceReal)) {
    return { error: { code: "forbidden", message: "symlink escape" } };
  }

  return { safeParent: resolvedParent, fileName };
}

interface ExecChild {
  child: ChildProcess;
  killTimer: ReturnType<typeof setTimeout> | null;
}

type PendingKey = string | number;

interface McpPending {
  id: PendingKey;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface McpState {
  child: ChildProcess | null;
  pending: Map<PendingKey, McpPending>;
  nextId: number;
  screenshotSeq: number;
  chunks: Buffer[];
  decoder: StringDecoder;
  childSignal: AbortController;
  closing: boolean;
}

function createMcpState(): McpState {
  return { child: null, pending: new Map(), nextId: 1, screenshotSeq: 1, chunks: [], decoder: new StringDecoder("utf8"), childSignal: new AbortController(), closing: false };
}

const MAX_MCP_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_MCP_PENDING = 16;
const MCP_TIMEOUT_MS = 300_000;

function spawnCuaChild(state: McpState, executable: string, socket: string, cuaSpawner: CuaSpawner): void {
  if (state.child) return;
  if (state.closing) return;
  state.childSignal = new AbortController();
  const child = cuaSpawner.spawnCua(executable, socket, state.childSignal.signal);
  state.child = child;
  state.chunks = [];
  state.decoder = new StringDecoder("utf8");

  child.stdout?.on("data", (chunk: Buffer) => {
    state.chunks.push(chunk);
    const totalBytes = state.chunks.reduce((s, c) => s + c.length, 0);
    if (totalBytes > MAX_MCP_FRAME_BYTES) {
      failAllPending(state, new Error("MCP frame too large"));
      killCuaChild(state);
      return;
    }
    const allText = Buffer.concat(state.chunks).toString("utf8");
    processBuffer(state, allText);
  });

  child.stderr?.on("data", () => {
  });

  child.on("exit", () => {
    state.child = null;
    failAllPending(state, new Error("Cua child exited"));
  });

  child.on("error", () => {
    state.child = null;
    failAllPending(state, new Error("Cua child error"));
  });
}

function processBuffer(state: McpState, text: string): void {
  let idx: number;
  while ((idx = text.indexOf("\n")) !== -1) {
    const line = text.slice(0, idx);
    text = text.slice(idx + 1);
    if (!line.trim()) continue;
    processFrame(state, line);
  }
  const remainingBytes = Buffer.byteLength(text, "utf8");
  if (remainingBytes > 0) {
    state.chunks = [Buffer.from(text, "utf8")];
  } else {
    state.chunks = [];
  }
}

function processFrame(state: McpState, line: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const msg = parsed as Record<string, unknown>;
  if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined)) {
    const id = msg.id as PendingKey;
    const pending = state.pending.get(id);
    if (pending) {
      state.pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(line);
    }
  }
}

function failAllPending(state: McpState, error: Error): void {
  for (const entry of state.pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  state.pending.clear();
}

function killCuaChild(state: McpState): void {
  state.childSignal.abort();
  state.child = null;
  failAllPending(state, new Error("Cua child killed"));
}



export interface GatewayConfig {
  tokenSha256: string;
  port: number;
  workspace: string;
  cuaExecutable: string;
  cuaSocket: string;
  processSpawner?: ProcessSpawner;
  cuaSpawner?: CuaSpawner;
  s3SnapshotManager?: S3SnapshotManager;
  onActivity?: () => void;
}

export interface GatewayHandle {
  server: Server;
  close(): Promise<void>;
}

export function createGateway(config: GatewayConfig): GatewayHandle {
  const tokenSha256 = config.tokenSha256;
  const workspace = config.workspace;
  const cuaExecutable = config.cuaExecutable;
  const cuaSocket = config.cuaSocket;
  const processSpawner = config.processSpawner ?? realProcessSpawner;
  const cuaSpawner = config.cuaSpawner ?? realCuaSpawner;
  const s3Manager: S3SnapshotManager | null = config.s3SnapshotManager ?? null;

  function authenticate(req: IncomingMessage, res: ServerResponse): boolean {
    if (!requireAuth(req, res, tokenSha256)) return false;
    config.onActivity?.();
    return true;
  }

  const mcpState = createMcpState();

  const execChildren = new Set<ExecChild>();
  let execCount = 0;
  const execMax = 4;

  function acquireExecSlot(): boolean {
    if (execCount >= execMax) return false;
    execCount++;
    return true;
  }

  function releaseExecSlot(): void {
    execCount--;
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      await handleRequest(req, res);
    } catch {
      if (!res.writableEnded) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(jsonError("internal_error", "internal error"));
      }
    }
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    if (rawUrl.length > 8192) {
      res.writeHead(414, { "content-type": "application/json" });
      res.end(jsonError("uri_too_long", "URI too long"));
      return;
    }
    const url = new URL(rawUrl, `http://${req.headers.host ?? "localhost"}`);
    const match = matchRoute(url.pathname);

    if (!match) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(jsonError("not_found", "not found"));
      return;
    }

    switch (match.route) {
      case "health":
        return handleHealth(req, res);
      case "capabilities":
        return handleCapabilities(req, res);
      case "exec":
        return handleExec(req, res);
      case "mcp":
        return handleMcp(req, res);
      case "screenshot":
        return handleScreenshot(req, res);
      case "files":
        return handleFiles(req, res, url);
      default:
        res.writeHead(404, { "content-type": "application/json" });
        res.end(jsonError("not_found", "not found"));
    }
  }

  function handleHealth(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(jsonError("method_not_allowed", "method not allowed"));
      return;
    }
    const healthData: Record<string, unknown> = { ok: true, protocolVersion: 1 };
    if (s3Manager) {
      const s3Health = s3Manager.healthInfo();
      Object.assign(healthData, s3Health);
      if (s3Manager.isConflict()) {
        healthData.ok = false;
      }
    }
    const statusCode = s3Manager?.isConflict() ? 503 : 200;
    res.writeHead(statusCode, { "content-type": "application/json" });
    res.end(jsonOk(healthData));
  }

  function handleCapabilities(req: IncomingMessage, res: ServerResponse): void {
    if (!authenticate(req, res)) return;
    const caps: Record<string, unknown> = {
      protocolVersion: 1,
      workspace: ".",
      exec: { defaultTimeoutSeconds: 60, maxTimeoutSeconds: 300, maxOutputBytes: 20000 },
      files: { maxBytes: 16777216 },
      screenshot: { maxBytes: 16777216 },
      mcp: { transport: "streamable-http", maxFrameBytes: 33554432 },
    };
    if (s3Manager) {
      const s3Caps = s3Manager.capabilitiesAdditions();
      Object.assign(caps, s3Caps);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(jsonOk(caps));
  }

  async function handleExec(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authenticate(req, res)) return;
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(jsonError("method_not_allowed", "method not allowed"));
      return;
    }
    if (s3Manager?.isConflict()) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(jsonError("service_unavailable", "workspace conflict: another instance holds the lease"));
      return;
    }
    const ct = (req.headers["content-type"] ?? "").toLowerCase();
    if (ct !== "application/json" && ct !== "application/json; charset=utf-8") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(jsonError("bad_request", "content-type must be application/json"));
      return;
    }

    const body = await readBody(req, 21000);
    let parsed: { command?: unknown; timeoutSeconds?: unknown };
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(jsonError("bad_request", "invalid JSON"));
      return;
    }
    if (typeof parsed.command !== "string" || parsed.command.trim().length === 0) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(jsonError("bad_request", "command must be a non-blank string"));
      return;
    }
    if (parsed.command.length > 20000) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(jsonError("bad_request", "command too long"));
      return;
    }

    let timeout = 60;
    if (typeof parsed.timeoutSeconds === "number") {
      if (!Number.isFinite(parsed.timeoutSeconds)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(jsonError("bad_request", "invalid timeoutSeconds"));
        return;
      }
      timeout = Math.max(1, Math.min(300, Math.floor(parsed.timeoutSeconds)));
    }

    if (!acquireExecSlot()) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(jsonError("too_many_requests", "too many concurrent execs"));
      return;
    }

    const abortController = new AbortController();
    let execChild: ExecChild | null = null;

    try {
      const child = processSpawner.spawn("sh", ["-lc", parsed.command], {
        cwd: resolve(workspace),
        env: execMinimalEnv(),
        detached: true,
        signal: abortController.signal,
      });

      execChild = { child, killTimer: null };
      execChildren.add(execChild);

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      const maxOutput = 20000;

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes < maxOutput) {
          const remaining = maxOutput - stdoutBytes;
          if (chunk.length <= remaining) {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.length;
          } else {
            stdoutChunks.push(chunk.subarray(0, remaining));
            stdoutBytes = maxOutput;
            stdoutTruncated = true;
          }
        } else {
          stdoutTruncated = true;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes < maxOutput) {
          const remaining = maxOutput - stderrBytes;
          if (chunk.length <= remaining) {
            stderrChunks.push(chunk);
            stderrBytes += chunk.length;
          } else {
            stderrChunks.push(chunk.subarray(0, remaining));
            stderrBytes = maxOutput;
            stderrTruncated = true;
          }
        } else {
          stderrTruncated = true;
        }
      });

      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid!, "SIGTERM");
        } catch { }
        const killTimer = setTimeout(() => {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch { }
        }, 2000).unref();
        if (execChild) execChild.killTimer = killTimer;
      }, timeout * 1000);
      timeoutId.unref();

      const exitCode = await new Promise<number>((resolveExit) => {
        child.on("exit", (code) => {
          if (execChild && execChild.killTimer) {
            clearTimeout(execChild.killTimer);
            execChild.killTimer = null;
          }
          resolveExit(code ?? -1);
        });
        child.on("error", () => {
          if (execChild && execChild.killTimer) {
            clearTimeout(execChild.killTimer);
            execChild.killTimer = null;
          }
          resolveExit(-1);
        });
      });

      clearTimeout(timeoutId);

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      res.writeHead(200, { "content-type": "application/json" });
      res.end(jsonOk({
        exitCode,
        stdout,
        stderr,
        timedOut,
        stdoutTruncated,
        stderrTruncated,
      }));
    } finally {
      if (execChild) {
        execChildren.delete(execChild);
      }
      releaseExecSlot();
    }
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authenticate(req, res)) return;
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(jsonError("method_not_allowed", "method not allowed"));
      return;
    }
    if (mcpState.closing) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Server closing" } }));
      return;
    }

    const body = await readBody(req, MAX_MCP_FRAME_BYTES);
    let frame: unknown;
    try {
      frame = JSON.parse(body.toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    if (typeof frame !== "object" || frame === null) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }));
      return;
    }

    const msg = frame as Record<string, unknown>;

    if (msg.id === undefined || msg.id === null) {
      if (mcpState.child && mcpState.child.stdin) {
        const frameStr = JSON.stringify(msg) + "\n";
        try {
          mcpState.child.stdin.write(frameStr);
        } catch {
        }
      }
      res.writeHead(202, { "content-type": "application/json" });
      res.end("");
      return;
    }

    if (msg.method === "ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      return;
    }

    const id = msg.id as PendingKey;
    if (mcpState.pending.size >= MAX_MCP_PENDING) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Too many pending requests" } }));
      return;
    }

    if (!mcpState.child) {
      spawnCuaChild(mcpState, cuaExecutable, cuaSocket, cuaSpawner);
    }

    if (!mcpState.child) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Failed to spawn Cua child" } }));
      return;
    }

    const frameStr = JSON.stringify(msg);
    if (Buffer.byteLength(frameStr, "utf8") > MAX_MCP_FRAME_BYTES) {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Frame too large" } }));
      return;
    }

    const timer = setTimeout(() => {
      mcpState.pending.delete(id);
      if (!res.writableEnded) {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Request timed out" } }));
      }
    }, MCP_TIMEOUT_MS);
    timer.unref();

    const onResClose = () => {
      mcpState.pending.delete(id);
      clearTimeout(timer);
      if (!res.writableEnded) {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Client disconnected" } }));
      }
    };
    res.on("close", onResClose);

    mcpState.pending.set(id, {
      id,
      resolve: (responseLine: string) => {
        res.removeListener("close", onResClose);
        clearTimeout(timer);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(responseLine);
      },
      reject: (error: Error) => {
        res.removeListener("close", onResClose);
        clearTimeout(timer);
        if (!res.writableEnded) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: error.message } }));
        }
      },
      timer,
    });

    try {
      mcpState.child.stdin!.write(frameStr + "\n");
    } catch {
      mcpState.pending.delete(id);
      clearTimeout(timer);
      res.removeListener("close", onResClose);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Failed to write to Cua child" } }));
    }
  }

  async function handleScreenshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authenticate(req, res)) return;
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(jsonError("method_not_allowed", "method not allowed"));
      return;
    }
    if (mcpState.closing) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(jsonError("service_unavailable", "Server closing"));
      return;
    }

    if (!mcpState.child) {
      spawnCuaChild(mcpState, cuaExecutable, cuaSocket, cuaSpawner);
    }

    if (!mcpState.child) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "failed to spawn Cua child"));
      return;
    }

    if (mcpState.pending.size >= MAX_MCP_PENDING) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(jsonError("too_many_requests", "too many pending requests"));
      return;
    }

    const screenshotId = "screenshot-" + mcpState.screenshotSeq++;
    const frame = {
      jsonrpc: "2.0",
      id: screenshotId,
      method: "tools/call",
      params: {
        name: "get_desktop_state",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const frameStr = JSON.stringify(frame);
    const child = mcpState.child;

    const result = await new Promise<string>((resolveResult, rejectResult) => {
      const timer = setTimeout(() => {
        mcpState.pending.delete(screenshotId);
        rejectResult(new Error("screenshot request timed out"));
      }, MCP_TIMEOUT_MS);
      timer.unref();

      const onResClose = () => {
        mcpState.pending.delete(screenshotId);
        clearTimeout(timer);
        rejectResult(new Error("client disconnected"));
      };
      res.on("close", onResClose);

      mcpState.pending.set(screenshotId, {
        id: screenshotId,
        resolve: (responseLine: string) => {
          res.removeListener("close", onResClose);
          clearTimeout(timer);
          resolveResult(responseLine);
        },
        reject: (error: Error) => {
          res.removeListener("close", onResClose);
          clearTimeout(timer);
          rejectResult(error);
        },
        timer,
      });

      try {
        child.stdin!.write(frameStr + "\n");
      } catch {
        mcpState.pending.delete(screenshotId);
        clearTimeout(timer);
        res.removeListener("close", onResClose);
        rejectResult(new Error("failed to write to Cua child"));
      }
    });

    let parsed: { result?: { content?: Array<{ type?: string; data?: string; mimeType?: string }> }; error?: { code?: number; message?: string } };
    try {
      parsed = JSON.parse(result);
    } catch {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "invalid response from Cua"));
      return;
    }

    if (parsed.error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", parsed.error.message ?? "upstream error"));
      return;
    }

    const content = parsed.result?.content;
    const imageItem = Array.isArray(content) ? content.find((item) => {
      const type = item.mimeType ?? item.type ?? "";
      return type === "image/png" || type === "image/jpeg";
    }) : undefined;
    if (!imageItem) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "content must be image/png or image/jpeg"));
      return;
    }

    const mt = imageItem.mimeType ?? imageItem.type ?? "";
    if (typeof imageItem.data !== "string") {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "no image data from Cua"));
      return;
    }

    if (!isValidBase64(imageItem.data)) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "malformed base64 image data"));
      return;
    }

    const imageData = Buffer.from(imageItem.data, "base64");
    if (imageData.length > 16 * 1024 * 1024) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "image too large"));
      return;
    }

    const mimeType = mt;

    if (mimeType === "image/png" && !validatePng(imageData)) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "invalid PNG image"));
      return;
    }
    if (mimeType === "image/jpeg" && !validateJpeg(imageData)) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(jsonError("upstream_error", "invalid JPEG image"));
      return;
    }

    res.writeHead(200, { "content-type": mimeType, "content-length": imageData.length });
    res.end(imageData);
  }

  async function handleFiles(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!authenticate(req, res)) return;

    const rawPath = url.searchParams.get("path");
    const resolution = resolveWorkspacePath(workspace, rawPath);
    if ("error" in resolution) {
      const httpCode = httpStatusFromCode(resolution.error.code);
      res.writeHead(httpCode, { "content-type": "application/json" });
      res.end(jsonError(resolution.error.code, resolution.error.message));
      return;
    }
    const resolvedPath = resolution.resolved;

    if (req.method === "PUT") {
      return handleFilePut(req, res, resolvedPath);
    }
    if (req.method === "GET") {
      return handleFileGet(req, res, resolvedPath);
    }

    res.writeHead(405, { "content-type": "application/json" });
    res.end(jsonError("method_not_allowed", "method not allowed"));
  }

  async function handleFilePut(req: IncomingMessage, res: ServerResponse, resolvedPath: string): Promise<void> {
    const maxFileBytes = 16 * 1024 * 1024;

    const contentLength = req.headers["content-length"];
    if (contentLength) {
      const len = parseInt(contentLength, 10);
      if (!isNaN(len) && len > maxFileBytes) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(jsonError("file_too_large", "file too large"));
        return;
      }
    }

    const safeRes = await resolveSafeParent(workspace, resolvedPath, true);
    if ("error" in safeRes) {
      const httpCode = httpStatusFromCode(safeRes.error.code);
      res.writeHead(httpCode, { "content-type": "application/json" });
      res.end(jsonError(safeRes.error.code, safeRes.error.message));
      return;
    }

    const { safeParent, fileName } = safeRes;
    const destPath = resolve(safeParent, fileName);

    try {
      const existingStat = await lstat(destPath);
      if (existingStat.isSymbolicLink()) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(jsonError("forbidden", "destination is a symlink"));
        return;
      }
      if (!existingStat.isFile()) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(jsonError("forbidden", "destination exists and is not a regular file"));
        return;
      }
    } catch {
    }

    const tmpPath = resolve(safeParent, "." + fileName + "." + randomBytes(8).toString("hex") + ".tmp");

    try {
      const body = await readBody(req, maxFileBytes + 1);
      if (body.length > maxFileBytes) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(jsonError("file_too_large", "file too large"));
        return;
      }

      const fd = await open(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        await fd.writeFile(body);
        await fd.sync();
      } finally {
        await fd.close();
      }

      await rename(tmpPath, destPath);

      res.writeHead(201, { "content-type": "application/json" });
      res.end(jsonOk({ path: relative(workspace, destPath), bytes: body.length }));
    } catch (err: unknown) {
      try { await unlink(tmpPath); } catch { }
      const msg = err instanceof Error ? err.message : "";
      if (msg === "body too large") {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(jsonError("file_too_large", "file too large"));
      } else {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(jsonError("internal_error", "failed to write file"));
      }
    }
  }

  async function handleFileGet(_req: IncomingMessage, res: ServerResponse, resolvedPath: string): Promise<void> {
    const safeRes = await resolveSafeParent(workspace, resolvedPath, false);
    if ("error" in safeRes) {
      const httpCode = httpStatusFromCode(safeRes.error.code);
      res.writeHead(httpCode, { "content-type": "application/json" });
      res.end(jsonError(safeRes.error.code, safeRes.error.message));
      return;
    }

    const { safeParent, fileName } = safeRes;
    const filePath = resolve(safeParent, fileName);

    try {
      const fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stats = await fd.stat();
        if (!stats.isFile()) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(jsonError("forbidden", "not a regular file"));
          return;
        }
        if (stats.size > 16 * 1024 * 1024) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(jsonError("file_too_large", "file too large"));
          return;
        }

        const data = await fd.readFile();
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": data.length });
        res.end(data);
      } finally {
        await fd.close();
      }
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(jsonError("not_found", "not found"));
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(jsonError("forbidden", "access denied"));
      }
    }
  }

  const handle: GatewayHandle = {
    server,
    async close(): Promise<void> {
      mcpState.closing = true;
      killCuaChild(mcpState);
      for (const ec of execChildren) {
        if (ec.child.pid && (ec.child.exitCode === null && ec.child.signalCode === null)) {
          try {
            process.kill(-ec.child.pid, "SIGKILL");
          } catch { }
        }
        if (ec.killTimer) {
          clearTimeout(ec.killTimer);
          ec.killTimer = null;
        }
      }
      execChildren.clear();
      if (s3Manager) {
        s3Manager.stopPeriodicSync();
        await s3Manager.finalSync(30000);
        await s3Manager.releaseLease();
      }
      return new Promise((resolve) => {
        server.close(() => resolve());
        setTimeout(() => resolve(), 5000).unref();
      });
    },
  };

  if (s3Manager) {
    s3Manager.startPeriodicSync();
  }

  return handle;
}

export { parseS3Config, createS3SnapshotManager };
export type { S3SnapshotManager };