// The Claude CLI waits for every MCP server to answer `initialize` and its lists before it sends the first request, so one
// slow server (connected apps listing over the network, the host computer's driver, a person's own server) holds the
// first reply. This front sits in OpenMausBot's own stdio proxy, between the CLI and that server, and answers the CLI
// at once from what the same server answered last time, kept on disk per bot and per configuration, while the real
// server starts behind it. Everything else the CLI sends waits until the real server has answered its own `tools/list`;
// a list that came out different replaces the saved one and the CLI is told (`notifications/tools/list_changed`, which
// Claude Code 2.1.337 honours from a server that declares `tools.listChanged`, as the saved answer always does).
//
// Security: a saved list never makes a tool callable. No call reaches the server before its real list is read, and a call
// to a tool only the saved list had fails here. Nothing secret is written: the file holds the server's answers only,
// and is not written when any of the proxy's credentials appears in them.
//
// With no file named (every engine but Claude, and Claude's own servers) the front passes every line through unchanged.
// Answers are recorded from the CLI's own requests the first time, so a first start behaves as before.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** The file this mount's answers are kept in; set by the server only for the mounts it serves this way. */
export const LIST_CACHE_ENV = "OMB_MCP_LIST_CACHE";
/** How long a call waits for the real server, in ms (tests shorten it). */
export const LIST_WAIT_ENV = "OMB_MCP_LIST_WAIT_MS";
export const LIST_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_WAIT_MS = 90_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const OWN_ID = "omb-list-front-";
/** What the CLI asks as it connects a server, before its first request. */
const CONNECT = ["server/discover", "initialize", "tools/list", "prompts/list", "resources/list", "resources/templates/list"] as const;
type ConnectMethod = (typeof CONNECT)[number];
const LISTS: readonly ConnectMethod[] = ["tools/list", "prompts/list", "resources/list", "resources/templates/list"];
const CHANGED: Partial<Record<ConnectMethod, { capability: string; notification: string }>> = {
  "tools/list": { capability: "tools", notification: "notifications/tools/list_changed" },
  "prompts/list": { capability: "prompts", notification: "notifications/prompts/list_changed" },
  "resources/list": { capability: "resources", notification: "notifications/resources/list_changed" },
};

type Json = Record<string, unknown>;
type Answer = { result: unknown } | { error: unknown };
export interface ListRecord {
  v: 1;
  savedAt: number;
  /** The protocol revision the client asked for: a client asking another is not answered from this record. */
  protocol: string | null;
  answers: Partial<Record<ConnectMethod, Answer>>;
}

const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const key = (id: unknown): string | undefined =>
  typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? `${typeof id}:${id}` : undefined;
const isConnect = (method: unknown): method is ConnectMethod => CONNECT.includes(method as ConnectMethod);
const paged = (answer: Answer | undefined): boolean => Boolean(answer && "result" in answer && isRecord(answer.result) && answer.result.nextCursor !== undefined);

/** Values of credential-named entries, also inside JSON-valued ones (a gate's upstream spec, a header map): none may be
 * written to the record. */
export function secretValues(env: Readonly<Record<string, string | undefined>>): string[] {
  const out = new Set<string>();
  const walk = (name: string, value: unknown, depth: number) => {
    if (depth > 6) return;
    if (typeof value === "string") {
      if (/key|token|secret|pass|auth|cookie|credential|session|bearer|header/i.test(name) && value.length >= 8) out.add(value);
      const bearer = /Bearer\s+(\S{8,})/i.exec(value);
      if (bearer) out.add(bearer[1]!);
      if (/^\s*[[{]/.test(value)) { try { walk(name, JSON.parse(value), depth + 1); } catch {} }
      return;
    }
    if (Array.isArray(value)) for (const item of value) walk(name, item, depth + 1);
    else if (isRecord(value)) for (const [inner, item] of Object.entries(value)) walk(inner, item, depth + 1);
  };
  for (const [name, value] of Object.entries(env)) walk(name, value, 0);
  return [...out];
}

/** The record at `file` while it is younger than `maxAgeMs`; an expired or unreadable one is removed. */
export function readListRecord(file: string, now = Date.now(), maxAgeMs = LIST_MAX_AGE_MS): ListRecord | null {
  try {
    if (statSync(file).size > MAX_FILE_BYTES) throw new Error("too big");
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<ListRecord>;
    const tools = raw.answers?.["tools/list"];
    if (raw.v !== 1 || typeof raw.savedAt !== "number" || !isRecord(raw.answers) || !raw.answers.initialize || !tools || !("result" in tools)
      || !isRecord(tools.result) || !Array.isArray(tools.result.tools)) throw new Error("not a record");
    if (now - raw.savedAt > maxAgeMs || raw.savedAt > now + 60_000) throw new Error("expired");
    return { v: 1, savedAt: raw.savedAt, protocol: typeof raw.protocol === "string" ? raw.protocol : null, answers: raw.answers };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") dropListRecord(file);
    return null;
  }
}

export function dropListRecord(file: string): void {
  try { rmSync(file, { force: true }); } catch {}
}

/** Writes the record 0600 in a 0700 folder and removes the same server's records for other configurations. False, and
 * nothing kept, when a secret would be written or the record is too big. */
export function writeListRecord(file: string, record: ListRecord, secrets: readonly string[]): boolean {
  const text = JSON.stringify(record);
  if (Buffer.byteLength(text) > MAX_FILE_BYTES || secrets.some((secret) => text.includes(secret))) {
    dropListRecord(file);
    return false;
  }
  try {
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
    const server = basename(file).split(".")[0];
    for (const other of readdirSync(dir)) {
      if (other !== basename(file) && other.startsWith(`${server}.`) && other.endsWith(".json")) dropListRecord(join(dir, other));
    }
    return true;
  } catch {
    return false;
  }
}

function sameJson(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, canonical(value[name])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical(a))).digest("hex") === createHash("sha256").update(JSON.stringify(canonical(b))).digest("hex");
}

function toolNames(answer: Answer | undefined): Set<string> {
  const tools = answer && "result" in answer && isRecord(answer.result) && Array.isArray(answer.result.tools) ? answer.result.tools : [];
  return new Set(tools.flatMap((tool) => (isRecord(tool) && typeof tool.name === "string" ? [tool.name] : [])));
}

/** Why a listing the proxy answered is not the server's own list: refused (the harness answers only during a turn) or a
 * stand-in for an outage. Neither is recorded; an outage also drops the record. */
export type ListingNote = "refused" | "failed";

export interface ListFrontOptions {
  /** The record's file; absent: every line passes through. */
  file?: string;
  /** Plain words for the server in an error a call gets ("Connected apps", "This tool server"). */
  label: string;
  toClient(line: string): void;
  /** `sentAt`: when the client sent a line that was held back until now. */
  toServer(line: string, sentAt?: number): void;
  /** Credentials that must never be written. */
  secrets?: readonly string[];
  /** The client got its tool list. */
  onListed?(): void;
  waitMs?: number;
  now?: () => number;
}

export interface ListFront {
  /** Served from the saved answers. */
  readonly served: boolean;
  /** A line from the client. */
  fromClient(line: string): void;
  /** A line the proxy would write to the client. */
  fromServer(line: string, note?: ListingNote): void;
  /** The server behind is gone: what still waits is answered. */
  ended(): void;
}

export function listWaitFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env[LIST_WAIT_ENV]);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WAIT_MS;
}

export function createListFront(options: ListFrontOptions): ListFront {
  const { file, label, toClient, toServer } = options;
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const secrets = options.secrets ?? [];
  const saved = file ? readListRecord(file, now()) : null;
  /** Answers seen this session, written once tools/list is among them. */
  const fresh: ListRecord = { v: 1, savedAt: 0, protocol: null, answers: {} };
  /** The client's own connect requests passing through, by id. */
  const asked = new Map<string, ConnectMethod>();
  /** This front's own requests to the server, by id. */
  const own = new Map<string, ConnectMethod>();
  let sequence = 0;
  let mode: "pass" | "early" | "live" = saved ? "early" : "pass";
  let discarded = false;
  let serverUp = false;
  const held: Array<{ line: string; sentAt: number; id?: unknown; method?: string; name?: string; timer?: ReturnType<typeof setTimeout> }> = [];
  /** Tools only the saved list had, once the real list is known. */
  let stale = new Set<string>();

  const send = (message: Json) => toClient(JSON.stringify(message));
  const fail = (id: unknown, method: string | undefined, text: string) => {
    if (id === undefined || id === null) return;
    send(method === "tools/call" ? { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } }
      : { jsonrpc: "2.0", id, error: { code: -32000, message: text } });
  };
  const discard = () => {
    discarded = true;
    if (file) dropListRecord(file);
  };
  const save = () => {
    if (!file || discarded || !fresh.answers.initialize || !fresh.answers["tools/list"]) return;
    const discover = fresh.answers["server/discover"];
    // A server that speaks the discovery revision is not answered from a record: the client would not ask it initialize.
    if ((discover && "result" in discover) || Object.values(fresh.answers).some(paged)) return discard();
    fresh.savedAt = now();
    writeListRecord(file, fresh, secrets);
  };
  const ownRequest = (method: ConnectMethod, params?: unknown) => {
    const id = `${OWN_ID}${++sequence}`;
    own.set(key(id)!, method);
    toServer(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
  };
  const goLive = () => {
    if (mode === "live") return;
    mode = "live";
    for (const one of held.splice(0)) {
      if (one.timer) clearTimeout(one.timer);
      if (one.method === "tools/call" && one.name !== undefined && stale.has(one.name)) {
        fail(one.id, one.method, `${one.name} is not offered by this tool server now. Use the tools it lists.`);
      } else toServer(one.line, one.sentAt);
    }
  };
  const gone = (text: string) => {
    discard();
    for (const one of held.splice(0)) {
      if (one.timer) clearTimeout(one.timer);
      fail(one.id, one.method, text);
    }
  };

  const answerSaved = (id: unknown, method: ConnectMethod) => {
    const answer = saved!.answers[method];
    if (method === "initialize" && answer && "result" in answer && isRecord(answer.result)) {
      // Declared so the client asks again when the real list differs.
      const capabilities = isRecord(answer.result.capabilities) ? { ...answer.result.capabilities } : {};
      for (const { capability } of Object.values(CHANGED)) {
        if (isRecord(capabilities[capability])) capabilities[capability] = { ...(capabilities[capability] as Json), listChanged: true };
      }
      return send({ jsonrpc: "2.0", id, result: { ...answer.result, capabilities } });
    }
    if (answer) return send({ jsonrpc: "2.0", id, ...answer });
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  };

  const hold = (line: string, message: Json | undefined) => {
    const id = message?.id;
    const method = typeof message?.method === "string" ? message.method : undefined;
    const params = isRecord(message?.params) ? message.params : undefined;
    const entry: (typeof held)[number] = { line, sentAt: now(), id, method, ...(typeof params?.name === "string" ? { name: params.name } : {}) };
    if (key(id) !== undefined && method) {
      entry.timer = setTimeout(() => {
        const at = held.indexOf(entry);
        if (at < 0) return;
        held.splice(at, 1);
        discard();
        fail(id, method, `${label} did not start within ${Math.round(waitMs / 1000)} s. Try again in a new conversation.`);
      }, waitMs);
      entry.timer.unref?.();
    }
    held.push(entry);
  };

  const fromEarlyClient = (line: string, message: Json | undefined) => {
    const method = message?.method;
    const id = message?.id;
    if (message && method === undefined && key(id) !== undefined) return toServer(line); // the client answering the server
    if (method === "ping" && key(id) !== undefined) return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "server/discover" && key(id) !== undefined) return answerSaved(id, method);
    if (method === "initialize" && key(id) !== undefined) {
      const params = isRecord(message!.params) ? message!.params : {};
      if ((typeof params.protocolVersion === "string" ? params.protocolVersion : null) !== saved!.protocol) {
        // Another revision than the record's: the server answers itself, as without a record.
        mode = "pass";
        return fromClient(line);
      }
      answerSaved(id, "initialize");
      fresh.protocol = saved!.protocol;
      return ownRequest("initialize", message!.params);
    }
    if (method === "notifications/initialized" && !serverUp) return hold(line, message);
    if (isConnect(method) && method !== "initialize" && key(id) !== undefined && saved!.answers[method]
      && !(isRecord(message!.params) && message!.params.cursor !== undefined)) {
      answerSaved(id, method);
      if (method === "tools/list") options.onListed?.();
      return;
    }
    hold(line, message);
  };

  const fromClient = (line: string): void => {
    let message: Json | undefined;
    try { const parsed: unknown = JSON.parse(line); if (isRecord(parsed)) message = parsed; } catch {}
    if (mode === "early") return fromEarlyClient(line, message);
    const id = key(message?.id);
    if (mode === "pass" && id !== undefined && isConnect(message?.method)) {
      asked.set(id, message!.method as ConnectMethod);
      if (message!.method === "initialize" && isRecord(message!.params)) fresh.protocol = typeof message!.params.protocolVersion === "string" ? message!.params.protocolVersion : null;
    }
    if (message?.method === "tools/call" && isRecord(message.params) && typeof message.params.name === "string" && stale.has(message.params.name)) {
      return fail(message.id, "tools/call", `${message.params.name} is not offered by this tool server now. Use the tools it lists.`);
    }
    if (id !== undefined && isConnect(message?.method)) asked.set(id, message!.method as ConnectMethod);
    toServer(line);
  };

  /** The server's answer to one of this front's own requests. */
  const ownAnswer = (method: ConnectMethod, answer: Answer, note: ListingNote | undefined) => {
    if (method === "initialize") {
      if ("error" in answer) { discard(); return goLive(); }
      fresh.answers.initialize = answer;
      serverUp = true;
      const waiting = held.findIndex((one) => one.method === "notifications/initialized");
      toServer(waiting >= 0 ? held.splice(waiting, 1)[0]!.line : JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      for (const list of LISTS) if (list === "tools/list" || saved!.answers[list]) ownRequest(list);
      return;
    }
    if (note === "refused") return method === "tools/list" ? goLive() : undefined;
    if (note === "failed" || "error" in answer || paged(answer)) {
      discard();
      if (method === "tools/list") { send({ jsonrpc: "2.0", method: CHANGED["tools/list"]!.notification }); goLive(); }
      return;
    }
    fresh.answers[method] = answer;
    const before = saved!.answers[method];
    const changed = !before || !sameJson(before, answer);
    if (method === "tools/list") {
      const real = toolNames(answer);
      stale = new Set([...toolNames(before)].filter((name) => !real.has(name)));
    }
    const discover = saved!.answers["server/discover"];
    if (discover && !fresh.answers["server/discover"]) fresh.answers["server/discover"] = discover;
    save();
    if (changed && CHANGED[method]) send({ jsonrpc: "2.0", method: CHANGED[method]!.notification });
    if (method === "tools/list") goLive();
  };

  return {
    get served() { return saved !== null && mode !== "pass"; },
    fromClient(line) {
      if (!file) return toServer(line);
      fromClient(line);
    },
    fromServer(line, note) {
      if (!file) return toClient(line);
      let message: Json | undefined;
      try { const parsed: unknown = JSON.parse(line); if (isRecord(parsed)) message = parsed; } catch {}
      const id = message && message.method === undefined ? key(message.id) : undefined;
      const answer: Answer | undefined = message && "error" in message ? { error: message.error } : message && "result" in message ? { result: message.result } : undefined;
      if (id !== undefined && own.has(id)) {
        const method = own.get(id)!;
        own.delete(id);
        if (answer) ownAnswer(method, answer, note);
        return;
      }
      if (id !== undefined && asked.has(id)) {
        const method = asked.get(id)!;
        asked.delete(id);
        if (answer && !note && !("error" in answer && method !== "server/discover")) {
          fresh.answers[method] = answer;
          if (method === "tools/list") {
            stale = new Set();
            save();
          } else if (fresh.answers["tools/list"]) save();
        } else if (note === "failed" || (answer && "error" in answer && method === "tools/list")) discard();
      }
      toClient(line);
    },
    ended() {
      if (mode === "early") gone(`${label} stopped before it was ready. Try again in a new conversation.`);
    },
  };
}
