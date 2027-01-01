// Grok CLI 1.0 advertises `/compact`, answers `_x.ai/compact_conversation`, and reports auto-compact on
// `_x.ai/session_notification` (xai-org/grok-build). ACP puts the underscore on extension methods.
import type { EngineCompactResult } from "../../contracts.ts";

const COMPACT_METHODS = ["_x.ai/compact_conversation", "x.ai/compact_conversation"] as const;
const COMPACT_NOTIFY = new Set(["_x.ai/session_notification", "x.ai/session_notification"]);
const METHOD_NOT_FOUND = -32601;
const COMPACT_TIMEOUT_MS = 120_000;

const updateOf = (msg: unknown): { sessionUpdate?: unknown } | null => {
  const update = (msg as { params?: { update?: unknown } } | null)?.params?.update;
  return update && typeof update === "object" ? update as { sessionUpdate?: unknown } : null;
};

export function grokCompactCompleted(msg: unknown): boolean {
  const method = (msg as { method?: unknown } | null)?.method;
  return typeof method === "string" && COMPACT_NOTIFY.has(method) && updateOf(msg)?.sessionUpdate === "auto_compact_completed";
}

export function acpCompactionUpdate(update: unknown): boolean {
  return (update as { sessionUpdate?: unknown } | null)?.sessionUpdate === "compaction";
}

export function advertisesCompact(commands: ReadonlySet<string> | undefined): boolean {
  return commands?.has("compact") === true;
}

/** Empty Grok CLI extension acks succeed; a cancelled or other terminal stopReason does not. */
export function compactResult(reply: unknown, signal?: AbortSignal): EngineCompactResult {
  if (signal?.aborted) return { ok: false, reason: "stopped" };
  const reason = (reply as { stopReason?: unknown } | null)?.stopReason;
  if (reason === undefined || reason === "end_turn") return { ok: true, usage: null, model: null };
  return { ok: false, reason: reason === "cancelled" ? "stopped" : "compaction failed" };
}

interface CompactSession {
  sessionId: string | null;
  closing: boolean;
  dead: boolean;
  current: unknown;
  compacting?: boolean;
  commands?: ReadonlySet<string>;
  acp: {
    request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
    send(obj: unknown): void;
  };
}

export function createAcpCompactSession(deps: {
  native: boolean | (() => boolean);
  sessions: Map<string, CompactSession>;
  active: Map<string, unknown>;
  armIdle(threadId: string): void;
  stopIdle(threadId: string): void;
  forget?(threadId: string, sessionId: string): void;
}) {
  const native = () => typeof deps.native === "function" ? deps.native() : deps.native;
  return async (threadId: string, options: { session: string; signal?: AbortSignal }): Promise<EngineCompactResult> => {
    const fail = (reason: string): EngineCompactResult => ({ ok: false, reason });
    if (options.signal?.aborted) return fail("stopped");
    if (deps.active.has(threadId)) return fail("a turn is running on this thread");
    const session = deps.sessions.get(threadId);
    if (!session || session.closing || session.dead || session.current || session.sessionId !== options.session) {
      return fail("no kept ACP process holds this session");
    }
    if (!native() && !advertisesCompact(session.commands)) return fail("this agent does not compact its own session");

    session.compacting = true;
    deps.stopIdle(threadId);
    const sessionId = session.sessionId;
    const onAbort = () => { session.acp.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const succeed = (reply: unknown): EngineCompactResult => {
      const done = compactResult(reply, options.signal);
      if (done.ok) deps.forget?.(threadId, sessionId);
      return done;
    };
    try {
      if (native()) {
        for (const method of COMPACT_METHODS) {
          if (options.signal?.aborted) return fail("stopped");
          try {
            return succeed(await session.acp.request(method, { sessionId }, COMPACT_TIMEOUT_MS));
          } catch (error) {
            if ((error as { code?: unknown } | null)?.code !== METHOD_NOT_FOUND) {
              return fail(options.signal?.aborted ? "stopped" : error instanceof Error ? error.message : "compaction failed");
            }
          }
        }
      }
      if (options.signal?.aborted) return fail("stopped");
      if (!advertisesCompact(session.commands)) return fail("this agent does not compact its own session");
      return succeed(await session.acp.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "/compact" }] }, COMPACT_TIMEOUT_MS));
    } catch (error) {
      return fail(options.signal?.aborted ? "stopped" : error instanceof Error ? error.message : "compaction failed");
    } finally {
      session.compacting = false;
      options.signal?.removeEventListener("abort", onAbort);
      if (deps.sessions.get(threadId) === session && !session.closing) deps.armIdle(threadId);
    }
  };
}
