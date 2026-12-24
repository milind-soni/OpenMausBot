import type { Json } from "./drivers/agents-client.ts";
import { harnessMcpTokenEnv, parseHarnessMcpKind, type HarnessMcpKind } from "./harness-mcp-token.ts";
import { textOnlyToolsFromEnv } from "./mcp-text-only.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { toolLimitFromEnv } from "./tool-count-limit.ts";
import { TOOL_SCHEMA_PROFILE_ENV } from "./tool-schema-profile.ts";

export interface GateUpstream {
  send(line: string): void;
  endInput(): void;
  stop(): Promise<void>;
  stopSync(): void;
  /** Exit code to report if a forced shutdown ends the gate before pending work drains. */
  forcedExitCode(): number;
}

export type BuiltinUpstreamTarget =
  | { kind: "agents" }
  | { kind: "harnessMcp"; family: HarnessMcpKind };

export interface BuiltinUpstreamSpec {
  command: string;
  args?: readonly string[];
  env?: unknown;
}

export interface BuiltinUpstreamOptions {
  name: string;
  onLine(line: string): void;
  onExit(code: number): void;
  flushOutput?(done: () => void): void;
  onViolation?(): void;
}

const MAX_PENDING = 16;
const VIOLATION_DRAIN_GRACE_MS = 5_000;
const GATE_HARNESS_KINDS: ReadonlySet<HarnessMcpKind> = new Set(["browser", "data", "email", "device", "icloudcalendar"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyBuiltinEnv(env: unknown): boolean {
  if (env === undefined) return true;
  if (!isRecord(env)) return false;
  return Object.entries(env).every(
    ([key, value]) => typeof value === "string" && (key.startsWith("OMB_") || (key === "ELECTRON_RUN_AS_NODE" && value === "1")),
  );
}

export function matchBuiltinUpstream(spec: BuiltinUpstreamSpec, ownExecPath = process.execPath): BuiltinUpstreamTarget | null {
  if (spec.command !== ownExecPath || !Array.isArray(spec.args) || !spec.args.every((arg) => typeof arg === "string")) return null;
  if (!hasOnlyBuiltinEnv(spec.env)) return null;
  if (spec.args.length === 1 && spec.args[0] === SPAWNED_PROXIES.agents) return { kind: "agents" };
  if (spec.args.length === 2 && spec.args[0] === SPAWNED_PROXIES.harnessMcp) {
    const family = parseHarnessMcpKind(spec.args[1]);
    return family && GATE_HARNESS_KINDS.has(family) ? { kind: "harnessMcp", family } : null;
  }
  return null;
}

type LineHandler = (line: string, onViolation: () => void) => Promise<void>;

async function loadAgentsHandler(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  emit: (reply: unknown) => void,
): Promise<LineHandler> {
  const { agentsMcp } = await import("./drivers/agents-mcp.ts");
  const handle = agentsMcp(env, signal);
  return async (line: string) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return; }
    if (!isRecord(parsed)) return;
    const msg = parsed as Json;
    let reply: Json | undefined;
    try {
      reply = await handle(msg);
    } catch (error) {
      if (msg.id !== undefined) {
        emit({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
      }
      return;
    }
    emit(reply);
  };
}

async function loadHarnessHandler(
  family: HarnessMcpKind,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  emit: (reply: unknown, maxOutputBytes: number) => void,
): Promise<LineHandler> {
  const mod = await import("./harness-mcp-request.ts");
  const connection = {
    url: env.OMB_HARNESS_URL ?? "",
    token: env[harnessMcpTokenEnv(family)] ?? "",
    kind: family,
    toolLimit: toolLimitFromEnv(env),
    schemaProfile: env[TOOL_SCHEMA_PROFILE_ENV],
    textOnly: textOnlyToolsFromEnv(env),
  };
  let pending = 0;
  return async (line, onViolation) => {
    if (Buffer.byteLength(line, "utf8") > mod.MAX_INPUT_BYTES) {
      onViolation();
      return;
    }
    if (!line.trim()) return;
    let frame: unknown;
    try { frame = JSON.parse(line); }
    catch {
      emit(mod.failure(null, null, "Parse error.", -32700), mod.MAX_OUTPUT_BYTES);
      return;
    }
    if (pending >= MAX_PENDING) {
      const request = isRecord(frame) ? frame as { id?: string | number | null; method?: unknown } : null;
      if (request && Object.hasOwn(request, "id")) {
        emit(mod.failure(request.id ?? null, request.method, `Too many pending ${family} requests.`), mod.MAX_OUTPUT_BYTES);
      }
      return;
    }
    pending++;
    let answer: unknown;
    try {
      answer = await mod.harnessMcpRequest(frame, connection, signal);
    } finally {
      pending--;
    }
    emit(answer, mod.MAX_OUTPUT_BYTES);
  };
}

export function createBuiltinUpstream(
  target: BuiltinUpstreamTarget,
  env: NodeJS.ProcessEnv,
  options: BuiltinUpstreamOptions,
): GateUpstream {
  const stopController = new AbortController();
  let inFlight = 0;
  let sent = 0;
  let violationSeq = Number.POSITIVE_INFINITY;
  let accepting = true;
  let violated = false;
  let inputEnded = false;
  let draining = false;
  let closed = false;
  let violationTimer: NodeJS.Timeout | undefined;

  const close = () => {
    closed = true;
    stopController.abort();
  };

  const exitOnce = (code: number) => {
    if (closed) return;
    if (violationTimer) {
      clearTimeout(violationTimer);
      violationTimer = undefined;
    }
    close();
    options.onExit(code);
  };

  const maybeDrainExit = () => {
    if ((!inputEnded && !violated) || inFlight > 0 || closed || draining) return;
    draining = true;
    const code = violated ? 1 : 0;
    if (options.flushOutput) options.flushOutput(() => exitOnce(code));
    else exitOnce(code);
  };

  const violate = (seq = Number.POSITIVE_INFINITY) => {
    if (closed) return;
    const first = !violated;
    violated = true;
    accepting = false;
    violationSeq = Math.min(violationSeq, seq);
    if (first) {
      options.onViolation?.();
      violationTimer = setTimeout(() => exitOnce(1), VIOLATION_DRAIN_GRACE_MS);
    }
    maybeDrainExit();
  };

  const emitReply = (reply: unknown, maxOutputBytes?: number) => {
    if (closed || reply === undefined) return;
    const encoded = JSON.stringify(reply);
    if (maxOutputBytes !== undefined && Buffer.byteLength(encoded, "utf8") + 1 > maxOutputBytes) {
      violate();
      return;
    }
    options.onLine(encoded);
  };

  const loaded = (target.kind === "agents"
    ? loadAgentsHandler(env, stopController.signal, emitReply)
    : loadHarnessHandler(target.family, env, stopController.signal, emitReply)
  ).catch((error: unknown) => {
    process.stderr.write(`mcp-gate(${options.name}): could not load built-in ${target.kind === "agents" ? "agents" : target.family}: ${String(error)}\n`);
    exitOnce(1);
    return null;
  });

  return {
    send(line: string) {
      if (closed || violated || draining || (!accepting && !inputEnded)) return;
      const seq = ++sent;
      inFlight++;
      void loaded
        .then((handle) => (!handle || closed || seq > violationSeq ? undefined : handle(line, () => violate(seq))))
        .catch((error: unknown) => {
          process.stderr.write(`mcp-gate(${options.name}): ${error instanceof Error ? error.message : String(error)}\n`);
          exitOnce(1);
        })
        .finally(() => {
          inFlight--;
          maybeDrainExit();
        });
    },
    endInput() {
      accepting = false;
      inputEnded = true;
      maybeDrainExit();
    },
    stop() {
      close();
      return Promise.resolve();
    },
    stopSync: close,
    forcedExitCode: () => (violated ? 1 : 0),
  };
}
