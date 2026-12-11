import { randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { Duplex } from "node:stream";
import type { AppConfig } from "./config.ts";
import { json, readDecodedBody } from "./harness/http.ts";
import { killCliTree, spawnCli } from "./procs.ts";
import { ipcPeer, isLoopbackHost, isProxied, networkPeer } from "./request-auth.ts";
import { bindLocalActionTurn, type LocalActionBinding, type LocalActionTurn, type LocalActionTurnSource } from "./local-turn-action-binding.ts";
export { bindLocalActionTurn, type LocalActionBinding, type LocalActionTurn, type LocalActionTurnSource } from "./local-turn-action-binding.ts";

const PAYLOAD_LIMIT = 8192;
export const LOCAL_ACTION_REQUEST_LIMIT = PAYLOAD_LIMIT + 32;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type JsonObject = Record<string, unknown>;

function installedExecutable(path: string): boolean {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined || !isAbsolute(path)) return false;
  try {
    if (realpathSync(path) !== path) return false;
    let at = path;
    for (;;) {
      const stat = lstatSync(at);
      if ((stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022) ||
          !(at === path ? stat.isFile() : stat.isDirectory())) return false;
      if (at === "/") break;
      at = dirname(at);
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function startupLocalAction(config: AppConfig["localTurnAction"]) {
  if (!config?.enabled || !installedExecutable(config.executable)) return null;
  const { executable } = config;
  const botIds = new Set(config.botIds);
  return {
    allows: (botId: string) => botIds.has(botId),
    run: async (invocation: Parameters<LocalActionRun>[0], signal: AbortSignal): Promise<LocalActionResult> =>
      installedExecutable(executable) ? runLocalAction(executable, invocation, signal) : { outcome: "unknown" },
  };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strictJson(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw);
  const stack: (Set<string> | null)[] = [];
  let previous: string | undefined;
  // After syntax validation, a string immediately before a colon can only be an object key.
  for (const [token] of raw.matchAll(/"(?:[^"\\]|\\[^])*"|[{}[\]:,]/g)) {
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    else if (token === ":" && previous !== undefined) {
      const key: string = JSON.parse(previous);
      const keys = stack.at(-1);
      if (keys?.has(key)) throw new SyntaxError("duplicate JSON key");
      keys?.add(key);
    }
    previous = token;
  }
  return parsed;
}

type LocalActionRequest =
  | { kind: "accepted"; payload: JsonObject }
  | { kind: "refused"; status: 400; error: "invalid_request" }
  | { kind: "refused"; status: 413; error: "request_too_large" };

export function parseLocalActionRequest(bytes: Uint8Array): LocalActionRequest {
  const oversize = { kind: "refused", status: 413, error: "request_too_large" } as const;
  if (bytes.byteLength > LOCAL_ACTION_REQUEST_LIMIT) return oversize;
  const invalid = { kind: "refused", status: 400, error: "invalid_request" } as const;
  try {
    const raw = utf8.decode(bytes);
    const body = strictJson(raw);
    if (!isObject(body) || Object.keys(body).length !== 1 || !isObject(body.payload)) return invalid;
    // The sole validated key is "payload", so the next braces inside the envelope delimit its raw object bytes.
    const start = raw.indexOf("{", raw.indexOf("{") + 1);
    const end = raw.lastIndexOf("}", raw.lastIndexOf("}") - 1);
    if (Buffer.byteLength(raw.slice(start, end + 1)) > PAYLOAD_LIMIT) return oversize;
    return { kind: "accepted", payload: body.payload };
  } catch {
    return invalid;
  }
}

export type LocalActionResult =
  | { outcome: "completed"; result: JsonObject }
  | { outcome: "unknown" };

export type LocalActionRun = (invocation: {
  turn: LocalActionTurn;
  payload: JsonObject;
  recheck(): boolean;
}) => Promise<LocalActionResult>;

function actionFrame(bytes: Buffer, schema: string, key: string): JsonObject | null {
  if (bytes.indexOf(10) !== bytes.length - 1 || bytes[bytes.length - 1] !== 10) return null;
  try {
    const value = strictJson(utf8.decode(bytes.subarray(0, -1)));
    return isObject(value) && Object.keys(value).length === 2 && value.schema === schema &&
      Object.hasOwn(value, key) ? value : null;
  } catch {
    return null;
  }
}

export async function runLocalAction(
  executable: string, invocation: Parameters<LocalActionRun>[0], signal?: AbortSignal,
): Promise<LocalActionResult> {
  const unknown: LocalActionResult = { outcome: "unknown" };
  if (process.platform !== "linux" || !isAbsolute(executable) || signal?.aborted) return unknown;
  const nonce = randomBytes(32).toString("hex");
  const start = Buffer.from(JSON.stringify({
    schema: "local-turn-action/start-v1", nonce, turn: invocation.turn, payload: invocation.payload,
  }) + "\n");
  if (start.byteLength > 12288) return unknown;
  const helper = spawnCli(executable, [], {
    cwd: "/", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, stdio: ["ignore", "pipe", "ignore", "pipe"],
  }, "openmausbot", "literal");
  const control = helper.stdio[3];
  if (!(control instanceof Duplex)) {
    await killCliTree(helper);
    return unknown;
  }
  const result = await new Promise<LocalActionResult>((resolve) => {
    let finished = false;
    let seenCallback = false;
    let callbackTimer: ReturnType<typeof setTimeout> | undefined;
    let frame = Buffer.alloc(0);
    let output = Buffer.alloc(0);
    const fail = () => finish(unknown);
    const timeout = setTimeout(fail, 60_000);
    function finish(value: LocalActionResult) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(callbackTimer);
      signal?.removeEventListener("abort", fail);
      resolve(value);
    }
    signal?.addEventListener("abort", fail, { once: true });
    helper.once("error", fail);
    control.once("error", fail);
    control.once("end", () => {
      if (!seenCallback && frame.length) fail();
    });
    helper.stdout.on("data", (chunk: Buffer) => {
      if (finished) return;
      if (output.length + chunk.length > 512) return fail();
      output = Buffer.concat([output, chunk]);
    });
    helper.stdout.once("error", fail);
    helper.once("close", (code) => {
      const reply = code === 0 ? actionFrame(output, "local-turn-action/result-v1", "result") : null;
      finish(reply && isObject(reply.result) ? { outcome: "completed", result: reply.result } : unknown);
    });
    control.on("data", (chunk: Buffer) => {
      if (finished) return;
      if (seenCallback || frame.length + chunk.length > 2048) return fail();
      if (!frame.length) callbackTimer = setTimeout(fail, 2_000);
      frame = Buffer.concat([frame, chunk]);
      if (!frame.includes(10)) return;
      const request = actionFrame(frame, "local-turn-action/recheck-v1", "nonce");
      if (request?.nonce !== nonce) return fail();
      seenCallback = true;
      clearTimeout(callbackTimer);
      let allowed = false;
      try { allowed = !signal?.aborted && invocation.recheck(); } catch {}
      if (finished) return;
      control.end(JSON.stringify({
        schema: "local-turn-action/decision-v1", nonce, decision: allowed ? "allow" : "refuse",
      }) + "\n");
    });
    if (signal?.aborted) fail();
    else control.write(start);
  });
  control.destroy();
  return await killCliTree(helper) ? result : unknown;
}

export async function handleLocalActionPost(
  req: IncomingMessage,
  res: ServerResponse,
  bind: () => LocalActionBinding,
  run: LocalActionRun,
): Promise<void> {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { error: "method_not_allowed" });
  }
  let input: LocalActionRequest;
  try {
    input = await readDecodedBody(req, LOCAL_ACTION_REQUEST_LIMIT, parseLocalActionRequest);
  } catch (error) {
    if (isObject(error) && error.status === 413) return json(res, 413, { error: "request_too_large" });
    return json(res, 400, { error: "invalid_request" });
  }
  if (input.kind === "refused") return json(res, input.status, { error: input.error });
  const binding = bind();
  if (binding.kind === "refused") return json(res, 409, { error: binding.reason });
  const { turn } = binding;
  let spent = false;
  let result: LocalActionResult;
  try {
    result = await run({
      turn,
      payload: input.payload,
      recheck() {
        if (spent) return false;
        spent = true;
        const latest = bind();
        if (latest.kind !== "bound") return false;
        return latest.turn.bot_id === turn.bot_id &&
          latest.turn.thread_id === turn.thread_id &&
          latest.turn.generation === turn.generation &&
          latest.turn.provider_turn_id === turn.provider_turn_id &&
          latest.turn.native_handoff_id === turn.native_handoff_id;
      },
    });
  } catch {
    result = { outcome: "unknown" };
  }
  json(res, 200, result);
}

export type LocalActionTurnRef = { botId: string; threadId: string; generation: string; roomHandoffId?: string };

type StartupLocalAction = NonNullable<ReturnType<typeof startupLocalAction>>;

export type LocalActionRouteDeps<Capability extends LocalActionTurnRef> = {
  action: ReturnType<typeof startupLocalAction>;
  managedRefused(): boolean;
  signals: { signal(capability: Capability, res: ServerResponse): AbortSignal };
  coordinatedHandoffs: ReadonlyMap<string, { nodeId: string }>;
  isActive(capability: Capability): boolean;
  activeGenerations: ReadonlyMap<string, string>;
  providerTurns: { uniqueTurn(threadId: string, generation: string): string | undefined };
  nativeTurnId(threadId: string, turnId: string): string | undefined;
  runningEngines: ReadonlyMap<string, { adapter: { localActionTurnIsRunning?(threadId: string, turnId: string): boolean } }>;
  child: LocalActionTurnSource["child"];
};

export function createLocalActionRouteHandler<Capability extends LocalActionTurnRef>(deps: LocalActionRouteDeps<Capability>) {
  return {
    gate(req: IncomingMessage, res: ServerResponse, isRoute: boolean): StartupLocalAction | null {
      if (!isRoute) return null;
      const { action } = deps;
      if (!action || deps.managedRefused()) { json(res, 404, { error: "local_action_disabled" }); return null; }
      if (networkPeer(req) || ipcPeer(req) || isProxied(req) || !isLoopbackHost(req.headers.host)) {
        json(res, 403, { error: "local_action_requires_loopback" }); return null;
      }
      return action;
    },
    async handle(req: IncomingMessage, res: ServerResponse, action: StartupLocalAction, senderId: string, capability: Capability, url: URL): Promise<void> {
      if (!action.allows(senderId)) return json(res, 403, { error: "local_action_not_allowed" });
      if (url.search) return json(res, 400, { error: "invalid_request" });
      const signal = deps.signals.signal(capability, res);
      const { botId, threadId, generation, roomHandoffId } = capability;
      await handleLocalActionPost(req, res, () => bindLocalActionTurn({
        botId, threadId, generation, roomHandoffId, coordinatedHandoffId: deps.coordinatedHandoffs.get(generation)?.nodeId,
      }, {
        activeGeneration: (id) => !signal.aborted && deps.isActive(capability) && !deps.managedRefused() ? deps.activeGenerations.get(id) : undefined,
        providerTurn: (id, owner) => {
          const registered = deps.providerTurns.uniqueTurn(id, owner);
          return registered === undefined ? undefined : deps.nativeTurnId(id, registered);
        },
        nativeTurnIsRunning: (id) => deps.runningEngines.get(threadId)?.adapter.localActionTurnIsRunning?.(threadId, id) === true,
        child: deps.child,
      }), (invocation) => action.run(invocation, signal));
    },
  };
}
