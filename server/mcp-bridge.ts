import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import { CONTROL_ACT_WITHIN_MS, CONTROL_WAIT_MS, CONTROL_CALL_LATE, CONTROL_CALL_STOPPED, CONTROL_CALL_STOPPED_BY_PERSON, CONTROL_CALL_WITHDRAWN, CONTROL_RESTARTING, CONTROL_TURN_ENDED, CONTROL_UNCONFIRMED, controlRefusal, createControlClient, type ControlState } from "./control-client.ts";
import { augmentedPath, resolveCliSpawn } from "./env-path.ts";
import { textOnlyErrorResultLine } from "./mcp-error-result.ts";
import { createToolListNormalizer } from "./mcp-tool-schema.ts";
import { createJournalTap, postJournal } from "./saved-steps/journal-tap.ts";
import { toolSchemaProfileFromEnv } from "./tool-schema-profile.ts";
import { toolsForSessionShare } from "./tool-list-share.ts";
import { createListFront, listWaitFromEnv, secretValues } from "./mcp-list-front.ts";
import { cancelledKey, createCallTurns, frameKey, toolCallOf } from "./mcp-call-turns.ts";
import { createCallWatch, createStandingClient } from "./mcp-call-watch.ts";

export const BRIDGE_INACTIVITY_MS = 45_000;
const PROBE_TIMEOUT_MS = 10_000;
/** How long a child that was told to stop its call may take to pass that on before it is ended. */
const STOP_GRACE_MS = 500;

export interface BridgeLiveness {
  command: string;
  args: string[];
}

export function runLivenessProbe(probe: BridgeLiveness, timeoutMs = PROBE_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(probe.command, probe.args, {
      shell: false,
      windowsHide: true,
      env: env ?? { ...process.env, PATH: augmentedPath() },
      stdio: ["ignore", "ignore", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

export interface WatchdogHandle {
  touch: () => void;
  stop: () => void;
}

export function createInactivityWatchdog(options: {
  inactivityMs: number;
  probe: () => Promise<boolean>;
  onDead: () => void;
}): WatchdogHandle {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let probing = false;
  let touchedWhileProbing = false;

  const arm = () => {
    if (stopped) return;
    timer = setTimeout(fire, options.inactivityMs);
    timer.unref?.();
  };
  const settleProbe = (alive: boolean) => {
    probing = false;
    if (stopped) return;
    if (alive || touchedWhileProbing) {
      arm();
      return;
    }
    options.onDead();
  };
  const fire = () => {
    probing = true;
    touchedWhileProbing = false;
    void options.probe().then(settleProbe, () => settleProbe(false));
  };

  arm();
  return {
    touch() {
      if (stopped) return;
      if (probing) {
        touchedWhileProbing = true;
        return;
      }
      if (timer) clearTimeout(timer);
      arm();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** What a relay may do with the child: tools/call of its own, whose answers never reach the agent. */
export interface ChildCalls {
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** From the child's initialize answer, or its per-request metadata; undefined until one is seen. */
  readonly driverVersion: string | undefined;
}

export interface BridgeOptions {
  discovery?: ReturnType<typeof import("./local-vm-discovery.ts").vmDiscovery>;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  label: string;
  /** docker's ssh connection helper takes no ConnectTimeout/ServerAlive options, so a dropped VPS wedges silently without this. */
  liveness?: BridgeLiveness;
  /** The child is a console program (docker, podman, ssh): start it hidden, or Windows opens a terminal window for it. */
  consoleChild?: boolean;
  /** `describe`: what a tools/call would open, passed to the gate so the person can be asked in plain words. */
  gate?: { url: string; token: string; describe?: (frame: unknown) => Record<string, string> };
  journal?: { url: string; token: string };
  rewriteResponse?: (line: string) => string;
  /** A tools/call the bridge carries out itself through the child, answering the agent with what this resolves to; null
   * forwards the frame as it came. Frames after it wait, so the agent's calls still act in order. */
  relay?: (call: ToolCall, child: ChildCalls) => Promise<unknown> | null;
  /** Tools the bridge lists beside the child's, which `relay` answers. */
  ownTools?: readonly Record<string, unknown>[];
  /** The child can die and come back behind this bridge (the app restarts the driver), so the agent's connection stays up:
   * calls that were waiting are answered with `stopped` and never sent again, and the next call starts a new child. The
   * gate is asked again once that child is up: a person may have taken the computer while it started. `eachTurn`: a child
   * serves gated calls only in the turn it was started or first called in, as the gate's `turn` says, so a child that hangs
   * never outlasts that turn. Without a `turn` in the answer every call gets a new child. */
  respawn?: { stopped: string; eachTurn?: true };
  /** The child's driver ends an action when its call is cancelled (Cua Driver 0.79 does on Linux). A running call is then
   * cancelled when the agent cancels it or leaves, when its turn is over and when a person takes the computer. Without this
   * a running call is left to finish, and only calls that did not go out yet are dropped. */
  stopsCalls?: true;
  /** The file of the child's last answers, which the agent gets at once while the child starts (mcp-list-front.ts). */
  listCache?: string;
}

/** MCP stdio is one JSON-RPC frame per line, so line boundaries are the only safe place to inspect or inject. */
export function createLineSplitter(onLine: (line: string) => void): {
  push: (chunk: Buffer | string) => void;
  flush: () => void;
} {
  let pending = "";
  const decoder = new StringDecoder("utf8");
  return {
    push(chunk) {
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        onLine(line);
      }
    },
    flush() {
      pending += decoder.end();
      if (pending) onLine(pending);
      pending = "";
    },
  };
}

/** How long a call may still wait before it is too late to act, once the gate gave `state`; below zero it is too late. */
export type MsLeft = (state: ControlState) => number;

/** Serialized: the check is async, and answering frame N+1 before frame N would reorder the agent's protocol stream. */
export function createGateInterceptor(options: {
  /** `arrivedAt`: when the agent sent the call, which may have waited behind others since. */
  check: (frame: unknown, msLeft: MsLeft, arrivedAt: number) => Promise<ControlState>;
  /** `checked`: a tools/call the check let through. */
  forward: (line: string, checked?: boolean) => void | Promise<void>;
  refuse: (line: string) => void;
  actWithinMs?: number;
}): (line: string, arrivedAt?: number) => Promise<void> {
  const actWithinMs = options.actWithinMs ?? CONTROL_ACT_WITHIN_MS;
  let queue: Promise<void> = Promise.resolve();
  return (line, arrivedAt = Date.now()) => {
    const queuedAt = Date.now();
    queue = queue.then(async () => {
      let frame: any = null;
      try {
        frame = JSON.parse(line);
      } catch {
      }
      if (!frame || frame.method !== "tools/call") {
        await options.forward(line);
        return;
      }
      const checkingAt = Date.now();
      const msLeft: MsLeft = ({ startupMs = 0 }) => {
        const now = Date.now();
        return queuedAt - now + Math.min(CONTROL_WAIT_MS, actWithinMs + Math.min(startupMs, Math.max(0, now - checkingAt)));
      };
      const state = await options.check(frame, msLeft, arrivedAt).catch((): ControlState => ({ held: true, helpOpen: false, blockedReason: CONTROL_UNCONFIRMED }));
      if (!state.held && msLeft(state) >= 0) {
        // A relayed call is checked once, when it arrives; the next frame's check waits until it has acted.
        await options.forward(line, true);
        return;
      }
      options.refuse(
        JSON.stringify({
          jsonrpc: "2.0",
          id: frame.id ?? null,
          result: completeFor(frame.params?._meta, { content: [{ type: "text", text: state.held ? controlRefusal(state) : CONTROL_CALL_LATE }], isError: true }),
        }),
      );
    });
    return queue;
  };
}

export interface McpBridgeInterceptorOptions {
  answer: (line: string) => void;
  forward: (line: string, checked?: boolean) => void | Promise<void>;
  gate?: { check: (frame: unknown, msLeft: MsLeft, arrivedAt: number) => Promise<ControlState> };
}

/** The bundled cua-driver (through at least v0.22.1) answers MCP `ping` with -32601, so ping is answered here. */
export function createMcpBridgeInterceptor(
  options: McpBridgeInterceptorOptions,
): (line: string, arrivedAt?: number) => void | Promise<void> {
  const afterPing = options.gate
    ? createGateInterceptor({ check: options.gate.check, forward: options.forward, refuse: options.answer })
    : (line: string) => options.forward(line);
  return (line, arrivedAt) => {
    let frame: any = null;
    try {
      frame = JSON.parse(line);
    } catch {
    }
    if (frame && frame.method === "ping") {
      // Notifications have no `id` and require no response.
      if (frame.id !== undefined) {
        options.answer(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: completeFor(frame.params?._meta, {}) }));
      }
      return;
    }
    // The bridge cancels calls itself. Cua Driver before 0.79 ignores a cancel and queues the next call. 0.79.3 gives the
    // cancelled call up; on macOS and Windows its action goes on all the same, and on Windows the next call then acts at the same time.
    if (frame?.method === "notifications/cancelled") return frame.id == null ? undefined : options.answer(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not found" } }));
    return afterPing(line, arrivedAt);
  };
}

/** Without a tap, writes are synchronous. With one, a single chain keeps replies in order while each waits for its journal post; no failure in the tap may drop a reply. */
export function createReplyQueue(
  tap: { response(raw: string): Promise<void> } | null,
  write: (written: string) => void,
): (raw: string, written: string) => void {
  let chain: Promise<void> = Promise.resolve();
  return (raw, written) => {
    if (!tap) {
      write(written);
      return;
    }
    chain = chain
      .then(() => tap.response(raw))
      .catch(() => {})
      .then(() => write(written));
  };
}

const OWN_ID = "omb-bridge-";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function failed(text: string): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError: true };
}

const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion";

/** A client on protocol revision 2026-07-28 or later rejects a result without resultType (the driver sends one), so an
 * answer the bridge writes itself says it is complete. Older clients get the result as it was. */
export function completeFor(meta: unknown, result: unknown): unknown {
  const version = isObject(meta) ? meta[PROTOCOL_VERSION_META] : undefined;
  if (typeof version !== "string" || version < "2026-07-28" || !isObject(result) || "resultType" in result) return result;
  return { ...result, resultType: "complete" };
}

/** A tools/call request the agent waits on, as a relay sees it; anything else is not the relay's to answer. */
function relayableCall(line: string): { id: unknown; call: ToolCall; meta: unknown } | null {
  let frame: any = null;
  try {
    frame = JSON.parse(line);
  } catch {
    return null;
  }
  const params = frame?.method === "tools/call" && frame.id !== undefined && frame.id !== null ? frame.params : null;
  if (!isObject(params) || typeof params.name !== "string") return null;
  return { id: frame.id, call: { name: params.name, arguments: isObject(params.arguments) ? params.arguments : {} }, meta: params._meta };
}

/** The bridge's own calls on the child, under ids the agent never sees. */
export function createChildCalls(write: (line: string, owner?: string) => void, closedText = "Computer-control transport closed") {
  let sequence = 0;
  let driverVersion: string | undefined;
  let closed = false;
  const waiting = new Map<string, (result: Record<string, unknown>) => void>();
  return {
    /** Each call carries the agent's own `_meta`: a driver spoken to with per-request metadata refuses a call without it.
     * `owner`: the key of the agent's call these are made for. */
    forCall(meta: unknown, owner?: string): ChildCalls {
      return {
        call(name, args) {
          if (closed) return Promise.resolve(failed(closedText));
          const id = `${OWN_ID}${++sequence}`;
          return new Promise((resolve) => {
            waiting.set(id, resolve);
            write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) } }), owner);
          });
        },
        get driverVersion() {
          return driverVersion;
        },
      };
    },
    /** Notes the driver's version, and keeps an answer to one of the bridge's calls from the agent (true when it did). */
    take(line: string): boolean {
      const versioned = driverVersion === undefined && line.includes("serverInfo");
      const ours = waiting.size > 0 && line.includes(OWN_ID);
      if (!versioned && !ours) return false;
      let frame: any = null;
      try {
        frame = JSON.parse(line);
      } catch {
        return false;
      }
      const version = frame?.result?.serverInfo?.version ?? frame?.result?._meta?.[SERVER_INFO_META]?.version;
      if (versioned && typeof version === "string") driverVersion = version;
      const resolve = ours && typeof frame?.id === "string" ? waiting.get(frame.id) : undefined;
      if (!resolve) return false;
      waiting.delete(frame.id);
      resolve(isObject(frame.result) ? frame.result : failed(String(frame.error?.message ?? "Computer control returned no result")));
      return true;
    },
    /** The child is gone: every call still waiting, and any made later, ends as a failure. */
    close() {
      closed = true;
      for (const resolve of waiting.values()) resolve(failed(closedText));
      waiting.clear();
    },
  };
}

/** What `work` comes to, or null once `ms` are over; the work itself goes on. */
function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, ms)); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The waits before each try to bring a dead child back; after the last one the agent is told it stopped. */
const RESPAWN_WAITS_MS = [0, 500, 1_500, 3_000];
const RESPAWN_INITIALIZE_MS = 5_000;

export function spawnBridgeChild(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  windowsHide: boolean,
): ChildProcessWithoutNullStreams {
  const proc = spawn(command, args, { shell: false, windowsHide, env, stdio: ["pipe", "pipe", "pipe"] });
  // docker may exit before it drains stdin; pipe() leaves this error unhandled.
  proc.stdin.on("error", () => {});
  proc.stderr.pipe(process.stderr, { end: false });
  return proc;
}

/** A tools/call of the agent's that has no answer yet. */
interface OpenCall {
  id: unknown;
  meta: unknown;
  arrivedAt: number;
  /** What the gate said when it let the call through. */
  passed?: ControlState;
  /** The bridge carries this one out through the child, so no single cancel ends it. */
  relayed?: true;
  givenUp?: true;
}

export function runMcpBridge(options: BridgeOptions): void {
  const env = options.env ?? { ...process.env, PATH: augmentedPath() };
  const { command, args } = resolveCliSpawn(options.command, options.args, env);
  const respawn = options.respawn;
  const spawnChild = () => spawnBridgeChild(command, args, env, options.consoleChild === true);
  const discovery = options.discovery;
  if (discovery && (!options.gate || options.liveness || options.respawn || options.relay)) {
    throw new Error("Deferred discovery requires a gated Local VM");
  }
  const firstChildAt = Date.now();
  let child = discovery ? undefined : spawnChild();

  const leaving = new AbortController();
  const untilLeft: typeof fetch = (input, init) =>
    fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, leaving.signal]) : leaving.signal });
  const client = options.gate
    ? createControlClient({ url: options.gate.url, token: options.gate.token, fetchImpl: untilLeft })
    : null;
  const calls = new Map<string, OpenCall>();
  /** Calls answered before they went out: whatever is still said about one, or sent for it, is dropped. */
  const withdrawn = new Set<string>();

  const tap = options.journal
    ? createJournalTap({ post: postJournal(options.journal.url, options.journal.token) })
    : null;
  const front = createListFront({ file: options.listCache, label: options.label, waitMs: listWaitFromEnv(), secrets: secretValues({ ...env, ...process.env }),
    toClient: (line) => process.stdout.write(line + "\n"), toServer: (line, sentAt) => fromClient(line, sentAt) });
  const reply = createReplyQueue(tap, (written) => front.fromServer(written));
  const answer = (line: string) => {
    const key = frameKey(JSON.parse(line));
    if (key !== undefined && withdrawn.delete(key)) return;
    if (key !== undefined) calls.delete(key);
    reply(line, line);
  };
  const logList = (line: string) => process.stderr.write(`${options.label}: ${line}\n`);
  const toolLists = createToolListNormalizer(toolSchemaProfileFromEnv(), logList, options.ownTools, (tools) => toolsForSessionShare(tools, process.env, logList));
  // Injected responses must never land inside one of the child's half-written frames.
  const rewrite = options.rewriteResponse ?? ((line: string) => line);
  const respond = (line: string) => reply(line, textOnlyErrorResultLine(rewrite(toolLists.rewriteResponse(line))));
  const standing = options.gate && options.stopsCalls ? createStandingClient(options.gate, untilLeft) : null;
  const watch = standing && createCallWatch({
    ask: async (key) => {
      const call = calls.get(key);
      return call ? standing({ arrivedAt: call.arrivedAt, takes: call.passed?.takeSequence }) : null;
    },
    stop: (key, how) => stopCall(key, how === "person" ? CONTROL_CALL_STOPPED_BY_PERSON : CONTROL_CALL_STOPPED),
  });
  const newTurns = () => createCallTurns({
    write: (line) => child?.stdin.write(line + "\n"),
    ...(client ? { mayStillAct } : {}),
    ...(watch ? { onRunning: watch } : {}),
  });
  let turns = newTurns();
  const newChildCalls = () => createChildCalls((line, owner) => turns.send(line, owner), respawn?.stopped);
  let children = newChildCalls();

  let childGone = Boolean(discovery);
  let stopping = false;
  let revival: Promise<boolean> | null = null;
  let revivalFailed = false;
  let initializeParams: unknown;
  let childTurn: number | undefined;
  const childServes = (turn: number | undefined) => turn !== undefined && (childTurn === undefined ? firstChildAt >= turn : childTurn === turn);
  const waitingOnChild = new Map<string, { id: unknown; method: unknown; meta: unknown; line: string }>();
  const askedAgain = new Set<string>();

  const answerStopped = (id: unknown, method: unknown, meta: unknown, text: string) => {
    if (id === undefined || id === null) return;
    answer(JSON.stringify(method === "tools/call"
      ? { jsonrpc: "2.0", id, result: completeFor(meta, failed(text)) }
      : { jsonrpc: "2.0", id, error: { code: -32000, message: text } }));
  };
  const noteRequest = (line: string) => {
    let frame: any = null;
    try {
      frame = JSON.parse(line);
    } catch {
      return null;
    }
    if (frame?.method === "initialize") initializeParams = frame.params;
    if (frame?.id !== undefined && frame.id !== null && frame.method) {
      waitingOnChild.set(JSON.stringify(frame.id), { id: frame.id, method: frame.method, meta: frame.params?._meta, line });
    }
    return frame;
  };
  /** False when the line answers a call that was cancelled, or that is sent again. */
  const noteResponse = (line: string): boolean => {
    let frame: any = null;
    try {
      frame = JSON.parse(line);
    } catch {}
    const key = frame?.method === undefined ? frameKey(frame) : undefined;
    if (key === undefined) return true;
    if (!turns.answered(key, frame.error?.message)) return false;
    waitingOnChild.delete(key);
    calls.delete(key);
    return true;
  };

  /** Ends a call the agent still waits on and answers it: cancelled in the driver when it runs there, else never sent. */
  function stopCall(key: string, text: string): void {
    const call = calls.get(key);
    if (!call) return;
    const runs = turns.running() === key;
    if (call.relayed || (runs && !options.stopsCalls)) {
      call.givenUp = true;
      return;
    }
    if (runs) turns.cancel(key);
    else if (!turns.withdraw(key)) withdrawn.add(key);
    calls.delete(key);
    waitingOnChild.delete(key);
    tap?.leaveOut(call.id);
    const line = JSON.stringify({ jsonrpc: "2.0", id: call.id, result: completeFor(call.meta, failed(runs ? text : CONTROL_CALL_WITHDRAWN)) });
    reply(line, line);
  }
  /** The agent is gone or going: nobody waits for its calls any more. */
  const leave = () => {
    leaving.abort();
    const runs = turns.running();
    for (const key of calls.keys()) if (key !== runs) stopCall(key, CONTROL_CALL_STOPPED);
    if (runs !== undefined) stopCall(runs, CONTROL_CALL_STOPPED);
  };

  /** A new child, past its initialize handshake (the proxy refuses calls before it), or false when it did not come up. */
  const startChild = () => new Promise<boolean>((resolve) => {
    const proc = spawnChild();
    const handshake = `${OWN_ID}init-${Date.now()}`;
    let settled = false;
    const finish = (up: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!up) proc.kill("SIGKILL");
      resolve(up);
    };
    const timer = setTimeout(() => finish(false), RESPAWN_INITIALIZE_MS);
    timer.unref?.();
    const adopt = () => {
      child = proc;
      turns = newTurns();
      children = newChildCalls();
      childGone = false;
      watchChild(proc);
      finish(true);
    };
    proc.once("error", () => finish(false));
    proc.once("close", () => finish(false));
    wireChildOutput(proc, (line) => {
      if (discovery) {
        if (settled) return false;
        try {
          const message = JSON.parse(line);
          if (message.id === handshake && discovery.matches("initialize", message.result)) {
            proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
            proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: handshake + "-list", method: "tools/list" }) + "\n");
          } else if (message.id === handshake + "-list" && discovery.matches("list", message.result)) {
            adopt();
          } else {
            finish(false);
          }
        } catch { finish(false); }
        return true;
      }
      if (!line.includes(handshake)) return false;
      proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      adopt();
      children.take(line);
      return true;
    });
    if (initializeParams === undefined) {
      adopt();
      return;
    }
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: handshake, method: "initialize", params: initializeParams }) + "\n");
  });

  const reviveChild = async () => {
    for (const wait of RESPAWN_WAITS_MS) {
      await new Promise((settle) => setTimeout(settle, wait));
      if (await startChild()) {
        revivalFailed = false;
        return true;
      }
    }
    revivalFailed = true;
    process.stderr.write(`${options.label}: its helper did not come back\n`);
    return false;
  };
  /** Waits for a dead child to come back, joining a revival that an earlier call stopped waiting for. */
  const childAlive = () => (childGone ? (revival ??= reviveChild().finally(() => { revival = null; })) : Promise.resolve(true));

  const ownNames = new Set((options.ownTools ?? []).map((tool) => tool.name));
  const send = async (line: string, checked = false) => {
    const frame = checked || line.includes('"tools/call"') ? relayableCall(line) : null;
    const key = frame ? frameKey(frame) : undefined;
    // A checked call had its helper up, so a helper that died since is not waited for here.
    if (respawn && !(frame && ownNames.has(frame.call.name)) && !(checked ? !childGone : await childAlive())) {
      const request = noteRequest(line);
      if (request) answerStopped(request.id, request.method, request.params?._meta, respawn.stopped);
      waitingOnChild.clear();
      return;
    }
    if (key !== undefined && withdrawn.delete(key)) return;
    const relayed = frame && options.relay?.(frame.call, children.forCall(frame.meta, key));
    if (!frame || !relayed) {
      if (respawn) noteRequest(line);
      turns.send(line);
      return;
    }
    // Fail-closed: a relayed answer is the bridge's, never the driver's, so it is not journalled. The gate check the call
    // passed is then left without an entry, which keeps its request's journal incomplete, and an incomplete one never saves.
    tap?.leaveOut(frame.id);
    const call = key === undefined ? undefined : calls.get(key);
    if (call) call.relayed = true;
    const result = completeFor(frame.meta, await relayed.catch((error: unknown) => failed(error instanceof Error ? error.message : String(error))));
    if (key !== undefined) calls.delete(key);
    respond(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
  };
  let sending: Promise<void> = Promise.resolve();
  const forward = (line: string, checked?: boolean): void | Promise<void> => {
    if (!options.relay && !respawn) {
      const key = withdrawn.size ? toolCallOf(line)?.key : undefined;
      if (key === undefined || !withdrawn.delete(key)) turns.send(line);
      return;
    }
    sending = sending.then(() => send(line, checked)).catch(() => {});
    return sending;
  };
  /** Asks the gate again about a call it let through as `passed`; it refuses when a person took this computer since. */
  const checkAgain = async (passed: ControlState, arrivedAt: number): Promise<ControlState> => {
    if (!client || passed.takeSequence === undefined) return { held: true, helpOpen: false, blockedReason: CONTROL_UNCONFIRMED };
    const current = await client.state(true, { takes: String(passed.takeSequence), arrived: String(arrivedAt) });
    if (current.held) return current;
    if (current.turn !== passed.turn) return { held: true, helpOpen: false, blockedReason: CONTROL_TURN_ENDED };
    if (current.takeSequence !== passed.takeSequence) return { held: true, helpOpen: false, blockedReason: CONTROL_UNCONFIRMED };
    return passed;
  };
  /** The time a waiting call has to act counts from when its turn came: the call before it may rightly take long. */
  async function mayStillAct(key: string, owner: string): Promise<boolean> {
    const call = calls.get(owner);
    if (!call) return false;
    const askedAt = Date.now();
    const state = await checkAgain(call.passed ?? { held: true, helpOpen: false }, call.arrivedAt);
    if (calls.get(owner) !== call) return false;
    const refusal = call.givenUp ? CONTROL_CALL_WITHDRAWN : state.held ? controlRefusal(state)
      : Date.now() - askedAt > CONTROL_ACT_WITHIN_MS ? CONTROL_CALL_LATE : null;
    if (refusal === null) return true;
    if (key === owner) {
      waitingOnChild.delete(key);
      answerStopped(call.id, "tools/call", call.meta, refusal);
    } else {
      children.take(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(key), result: failed(refusal) }));
    }
    return false;
  }
  const check = async (frame: unknown, msLeft: MsLeft, arrivedAt: number): Promise<ControlState> => {
    const state = await checkCall(frame, msLeft, arrivedAt);
    const call = calls.get(frameKey(frame) ?? "");
    if (call) call.passed = state;
    return state;
  };
  const checkCall = async (frame: unknown, msLeft: MsLeft, arrivedAt: number): Promise<ControlState> => {
    if (!client) return { held: true, helpOpen: false, blockedReason: CONTROL_UNCONFIRMED };
    const asked = childGone ? null : child;
    const state = await client.state(true, { ...options.gate?.describe?.(frame), takes: "", arrived: String(arrivedAt) });
    if (state.held || ownNames.has((frame as { params?: { name?: string } }).params?.name ?? "")) return state;
    if (respawn?.eachTurn) {
      if (!childGone && !childServes(state.turn)) dropChild();
      childTurn = state.turn;
    }
    if (!childGone && child === asked) return state;
    if (state.takeSequence === undefined || (discovery && initializeParams === undefined)) {
      return { held: true, helpOpen: false, blockedReason: CONTROL_UNCONFIRMED };
    }
    const up = await (discovery ? startChild() : within(childAlive(), msLeft(state)));
    if (!up) {
      const mayStillCome = up === null && !revivalFailed;
      return { held: true, helpOpen: false, blockedReason: mayStillCome ? CONTROL_RESTARTING : respawn?.stopped ?? CONTROL_UNCONFIRMED };
    }
    return checkAgain(state, arrivedAt);
  };
  const intercept = createMcpBridgeInterceptor({
    answer,
    forward,
    ...(client ? { gate: { check } } : {}),
  });
  let pendingInput = Promise.resolve();
  function fromClient(line: string, arrivedAt = Date.now()): void {
    const cancelled = cancelledKey(line);
    if (cancelled !== undefined) return stopCall(cancelled, CONTROL_CALL_STOPPED);
    const asked = toolCallOf(line);
    if (asked) {
      if (leaving.signal.aborted) return;
      withdrawn.delete(asked.key);
      calls.set(asked.key, { id: asked.id, meta: asked.meta, arrivedAt });
    }
    toolLists.observeRequest(line);
    if (discovery && childGone) {
      let request;
      try { request = JSON.parse(line); } catch { return; }
      if (request?.method !== "tools/call") {
        if (request?.id == null) return;
        const { method, id } = request;
        if (method === "initialize") initializeParams = request.params;
        const result = method === "initialize" ? discovery.initialize : method === "tools/list" ? discovery.list :
          method === "ping" ? {} : method === "resources/list" ? { resources: [] } : undefined;
        respond(JSON.stringify(result ? { jsonrpc: "2.0", id, result } :
          { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
        return;
      }
    }
    tap?.request(line, arrivedAt);
    const completion = intercept(line, arrivedAt);
    if (completion) pendingInput = completion;
  }
  const inbound = createLineSplitter((line) => front.fromClient(line));

  const onStdin = (chunk: Buffer) => inbound.push(chunk);
  process.stdin.on("data", onStdin);
  process.stdin.on("end", () => {
    inbound.flush();
    leave();
    // The far end of a child still starting is closed once it is up.
    void pendingInput.finally(() => revival).finally(() => {
      turns.close();
      child?.stdin.end();
    });
  });

  const wireChildOutput = (proc: ReturnType<typeof spawnChild>, take: (line: string) => boolean) => {
    const outbound = createLineSplitter((line) => {
      if (take(line) || !noteResponse(line)) return;
      if (!children.take(line)) respond(line);
    });
    proc.stdout.on("data", (chunk) => outbound.push(chunk));
    proc.stdout.on("end", () => outbound.flush());
  };
  if (child) wireChildOutput(child, () => false);

  const detach = () => {
    process.stdin.off("data", onStdin);
    process.stdin.pause();
  };

  let watchdog: WatchdogHandle | null = null;
  if (options.liveness && child) {
    const liveness = options.liveness;
    watchdog = createInactivityWatchdog({
      inactivityMs: BRIDGE_INACTIVITY_MS,
      probe: () => runLivenessProbe(liveness, PROBE_TIMEOUT_MS, options.env),
      onDead: () => {
        process.stderr.write(
          `${options.label} transport went silent and stopped answering liveness probes; ending the bridge\n`,
        );
        process.exitCode = 1;
        detach();
        child?.kill("SIGKILL");
        // A docker wedged on a dead ssh link may never deliver close; after 45 quiet seconds nothing is buffered to truncate.
        const failsafe = setTimeout(() => process.exit(1), 2_000);
        failsafe.unref?.();
      },
    });
    const touch = () => watchdog?.touch();
    process.stdin.on("data", touch);
    child.stdout.on("data", touch);
    child.stderr.on("data", touch);
  }

  const childLost = (proc: ReturnType<typeof spawnChild>) => {
    if (!respawn || proc !== child || childGone) return;
    childGone = true;
    turns.close();
    children.close();
    const waiting = [...waitingOnChild];
    waitingOnChild.clear();
    for (const [key, { id, method, meta, line }] of waiting) {
      // An agent that hears its `initialize` or a list fail goes without this server for as long as it runs. Neither acts, so each is asked once more.
      if (method === "tools/call" || stopping || process.stdin.readableEnded || askedAgain.has(key)) {
        answerStopped(id, method, meta, respawn.stopped);
        continue;
      }
      askedAgain.add(key);
      if (method === "initialize") initializeParams = undefined;
      pendingInput = Promise.all([pendingInput, send(line)]).then(() => {});
    }
    process.stderr.write(`${options.label}: its helper stopped; a new one starts on the next call\n`);
    if (stopping) detach();
  };
  const endSoon = (proc: ReturnType<typeof spawnChild>, signal: NodeJS.Signals) => {
    proc.stdin.end();
    setTimeout(() => proc.kill(signal), STOP_GRACE_MS).unref();
  };
  function dropChild() {
    const proc = child;
    if (!proc) return;
    // What it still says answers calls that are answered as stopped here.
    proc.stdout.destroy();
    const running = options.stopsCalls ? turns.running() : undefined;
    if (running === undefined) {
      proc.kill("SIGKILL");
    } else {
      stopCall(running, CONTROL_CALL_STOPPED);
      endSoon(proc, "SIGKILL");
    }
    childLost(proc);
  }
  function watchChild(proc: ReturnType<typeof spawnChild>) {
    proc.on("error", (error) => {
      process.stderr.write(`could not connect to ${options.label}: ${error.message}\n`);
      if (respawn) {
        childLost(proc);
        return;
      }
      process.exitCode = 1;
      watchdog?.stop();
      turns.close();
      children.close();
      detach();
    });
    proc.on("close", (code, signal) => {
      if (respawn) {
        childLost(proc);
        return;
      }
      if (signal) process.stderr.write(`${options.label} connection ended with ${signal}\n`);
      front.ended();
      // process.exit() here would discard buffered stdout mid-frame: set exitCode and let stdio drain.
      process.exitCode = process.exitCode ?? code ?? 1;
      watchdog?.stop();
      turns.close();
      children.close();
      detach();
    });
  }
  if (child) watchChild(child);

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      stopping = true;
      if (childGone || !child) process.exit(0);
      const stops = options.stopsCalls && turns.running() !== undefined;
      leave();
      if (stops) endSoon(child, signal);
      else child.kill(signal);
    });
  }
}
