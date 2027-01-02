// Grok CLI 1.0 advertises `/compact`, answers `_x.ai/compact_conversation`, and reports auto-compact on
// `_x.ai/session_notification` (xai-org/grok-build). ACP puts the underscore on extension methods.
import type { EngineCompactResult } from "../../contracts.ts";

const COMPACT_METHODS = ["_x.ai/compact_conversation", "x.ai/compact_conversation"] as const;
const COMPACT_NOTIFY = new Set(["_x.ai/session_notification", "x.ai/session_notification"]);
const METHOD_NOT_FOUND = -32601;
const COMPACT_TIMEOUT_MS = 120_000;
const COMPACT_CANCEL_MS = 5_000;

const envMs = (key: string, fallback: number): number => {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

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

export function compactAcked(reply: unknown): boolean {
  const reason = (reply as { stopReason?: unknown } | null)?.stopReason;
  return reason === undefined || reason === "end_turn";
}

/** Empty Grok CLI extension acks succeed; a cancelled or other terminal stopReason does not. */
export function compactResult(reply: unknown, signal?: AbortSignal): EngineCompactResult {
  if (signal?.aborted) return { ok: false, reason: "stopped" };
  if (compactAcked(reply)) return { ok: true, usage: null, model: null };
  const reason = (reply as { stopReason?: unknown } | null)?.stopReason;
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
  retire?(threadId: string): void | Promise<unknown>;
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
    if (session.compacting) return fail("a compaction is already running on this session");
    if (!native() && !advertisesCompact(session.commands)) return fail("this agent does not compact its own session");

    session.compacting = true;
    deps.stopIdle(threadId);
    const sessionId = session.sessionId;
    const cancel = () => { session.acp.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }); };
    options.signal?.addEventListener("abort", cancel, { once: true });
    const succeed = (reply: unknown): EngineCompactResult => {
      if (compactAcked(reply)) deps.forget?.(threadId, sessionId);
      return compactResult(reply, options.signal);
    };
    const requestCompact = async (method: string, params: unknown): Promise<unknown> => {
      const pending = session.acp.request(method, params);
      void pending.catch(() => {});
      const settled = pending.then(
        (reply) => ({ kind: "reply" as const, reply }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      let requestTimer: ReturnType<typeof setTimeout> | undefined;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const arm = (ms: number, slot: "request" | "cancel") => new Promise<"timeout" | "unconfirmed">((resolve) => {
        const timer = setTimeout(() => resolve(slot === "request" ? "timeout" : "unconfirmed"), ms);
        timer.unref?.();
        if (slot === "request") requestTimer = timer;
        else cancelTimer = timer;
      });
      const aborted = options.signal
        ? new Promise<"abort">((resolve) => {
          if (options.signal!.aborted) { resolve("abort"); return; }
          onAbort = () => resolve("abort");
          options.signal!.addEventListener("abort", onAbort, { once: true });
        })
        : null;
      try {
        const first = await Promise.race([
          settled,
          arm(envMs("OMB_ACP_COMPACT_TIMEOUT_MS", COMPACT_TIMEOUT_MS), "request"),
          ...(aborted ? [aborted] : []),
        ]);
        if (first !== "timeout" && first !== "abort") {
          if (first.kind === "error") throw first.error;
          return first.reply;
        }
        if (requestTimer) { clearTimeout(requestTimer); requestTimer = undefined; }
        if (first === "timeout") cancel();
        const confirmed = await Promise.race([
          settled,
          arm(envMs("OMB_ACP_COMPACT_CANCEL_MS", COMPACT_CANCEL_MS), "cancel"),
        ]);
        if (confirmed === "unconfirmed") {
          await deps.retire?.(threadId);
          throw Object.assign(new Error(options.signal?.aborted ? "stopped" : `${method} timed out`), { acpSessionFailure: true });
        }
        if (confirmed.kind === "error") throw confirmed.error;
        return confirmed.reply;
      } finally {
        if (requestTimer) clearTimeout(requestTimer);
        if (cancelTimer) clearTimeout(cancelTimer);
        if (onAbort) options.signal?.removeEventListener("abort", onAbort);
      }
    };
    try {
      if (native()) {
        for (const method of COMPACT_METHODS) {
          if (options.signal?.aborted) return fail("stopped");
          try {
            return succeed(await requestCompact(method, { sessionId }));
          } catch (error) {
            if ((error as { code?: unknown } | null)?.code !== METHOD_NOT_FOUND) {
              return fail(options.signal?.aborted ? "stopped" : error instanceof Error ? error.message : "compaction failed");
            }
          }
        }
      }
      if (options.signal?.aborted) return fail("stopped");
      if (!advertisesCompact(session.commands)) return fail("this agent does not compact its own session");
      return succeed(await requestCompact("session/prompt", { sessionId, prompt: [{ type: "text", text: "/compact" }] }));
    } catch (error) {
      return fail(options.signal?.aborted ? "stopped" : error instanceof Error ? error.message : "compaction failed");
    } finally {
      session.compacting = false;
      options.signal?.removeEventListener("abort", cancel);
      if (deps.sessions.get(threadId) === session && !session.closing) deps.armIdle(threadId);
    }
  };
}
