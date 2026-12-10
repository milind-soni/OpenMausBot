// A conversation's pi process, kept between its turns (per-chat in session-idle.ts): a completed turn leaves its process up
// for the conversation's next turn, which then starts no process, extension or MCP servers and sends no setup before its
// prompt. A process started ahead of a message (prestart) waits here too, until a turn takes it or its wait ends.
// Security invariant: a kept process is never handed to another conversation, and never to a turn whose launch contract
// (pi-launch.ts) differs or that resumes another session.
import { appendNative } from "./native.ts";
import type { PiProcess } from "./pi-process.ts";
import { armIdleClose, engineIdleMs, sessionIdlePolicy, stopIdleClose } from "./session-idle.ts";

/** `OMB_PI_SESSION_KEEP=0` ends every pi process with its turn, as before. */
const keepEnabled = (): boolean => process.env.OMB_PI_SESSION_KEEP !== "0";
/** A process started ahead is not taken once it has waited this much past its own wait by the wall clock (a sleep). */
const SPARE_LATE_MS = 5_000;

/** The names of what changed between two launch contracts (pi-launch.ts), never the values. */
export function contractDiff(previous: string, next: string): string[] {
  let before: Record<string, unknown>, after: Record<string, unknown>;
  try {
    before = JSON.parse(previous) as Record<string, unknown>;
    after = JSON.parse(next) as Record<string, unknown>;
  } catch {
    return [];
  }
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((field) => {
    const was = before[field], now = after[field];
    if (JSON.stringify(was) === JSON.stringify(now)) return [];
    if (!was || !now || typeof was !== "object" || typeof now !== "object") return [field];
    const old = was as Record<string, unknown>, current = now as Record<string, unknown>;
    return [...new Set([...Object.keys(old), ...Object.keys(current)])].filter((name) => old[name] !== current[name]).map((name) => `${field}:${name}`);
  });
}

export function piWarmProcesses(instanceId: string) {
  const policy = sessionIdlePolicy("PI");
  const kept = new Map<string, { proc: PiProcess; timer: ReturnType<typeof setTimeout> }>();
  const ending = new Set<Promise<boolean>>();
  const idleKey = (threadId: string) => `${instanceId}\0${threadId}`;

  const end = (proc: PiProcess): Promise<boolean> => {
    const stopped = proc.end();
    ending.add(stopped);
    void stopped.finally(() => ending.delete(stopped));
    return stopped;
  };

  const forget = (threadId: string, why: string, contractChanged: string[] = []): PiProcess | null => {
    const entry = kept.get(threadId);
    if (!entry) return null;
    kept.delete(threadId);
    stopIdleClose(idleKey(threadId), entry.timer);
    entry.proc.exitedIdle = null;
    appendNative(threadId, { dir: "out", source: "pi.session", msg: { close: why, ...(contractChanged.length ? { contractChanged } : {}) } });
    return entry.proc;
  };

  const close = async (threadId: string, why: string, contractChanged?: string[]): Promise<void> => {
    const proc = forget(threadId, why, contractChanged);
    if (proc) await end(proc);
  };

  const sessionMatches = (proc: PiProcess, sessionPath: string | null): boolean =>
    sessionPath === null ? proc.turns === 0 && !proc.resumed : proc.sessionFile === sessionPath;

  return {
    /** Keeps a process whose turn completed, or one started ahead (`spare`). False when it is not kept: the caller ends it. */
    keep(threadId: string, proc: PiProcess): boolean {
      if (!keepEnabled() || !proc.alive || proc.mcpFailed || kept.has(threadId)) return false;
      proc.detach();
      const spare = proc.spare && proc.turns === 0 ? proc.spare : null;
      const entry = {
        proc,
        timer: armIdleClose(idleKey(threadId), spare ? spare.ms : engineIdleMs(threadId, policy), {
          close: () => void close(threadId, spare ? "never used" : "idle"),
          idle: () => kept.get(threadId)?.proc === proc,
          spare: () => proc.turns === 0,
          threadId,
          policy,
        }),
      };
      kept.set(threadId, entry);
      proc.exitedIdle = () => {
        if (kept.get(threadId) === entry && forget(threadId, "exited while idle")) void end(proc);
      };
      return true;
    },

    /** The conversation's kept process when it can serve a turn with this contract on this session (null: a new one).
     * Any other kept process is ended first, so two never share the session. */
    async take(threadId: string, contract: string, sessionPath: string | null): Promise<PiProcess | null> {
      const entry = kept.get(threadId);
      if (!entry) return null;
      const { proc } = entry;
      const late = proc.spare !== null && proc.turns === 0 && Date.now() - proc.spare.at > proc.spare.ms + SPARE_LATE_MS;
      if (proc.alive && !late && proc.contract === contract && sessionMatches(proc, sessionPath)) {
        kept.delete(threadId);
        stopIdleClose(idleKey(threadId), entry.timer);
        proc.exitedIdle = null;
        appendNative(threadId, { dir: "out", source: "pi.session", msg: { took: proc.turns === 0 ? "prestarted" : "kept" } });
        return proc;
      }
      const changed = proc.contract !== contract ? contractDiff(proc.contract, contract) : [];
      await close(threadId, !proc.alive ? "exited" : late ? "never used" : changed.length ? "launch contract changed" : "another session", changed);
      return null;
    },

    close,

    /** The kept process, without taking it. */
    peek: (threadId: string): PiProcess | undefined => kept.get(threadId)?.proc,

    async closeAll(why: string): Promise<void> {
      await Promise.all([...[...kept.keys()].map((threadId) => close(threadId, why)), ...ending]);
    },
  };
}
export type PiWarmProcesses = ReturnType<typeof piWarmProcesses>;
