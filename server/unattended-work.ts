// Security: a bot cannot resolve a human blocker or stand in for the person's approval. One answer retries that one
// blocker once, the same wake key does not start a second run, a launch that did not start leaves the retry unused,
// and retries stop at UNATTENDED_RETRY_LIMIT. With the switch off, a saved blocker does not resolve or retry.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runsOnce } from "../shared/limit-reset.ts";
import { personWrote, restingOnPerson } from "../shared/person-wait.ts";
import { writeFileAtomic } from "./atomic.ts";
import { restingRoutineAsk } from "./host/person-waits.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { personOnly, withDefault } from "./runtime/questions.ts";
import type { Store } from "./store.ts";

export const UNATTENDED_RETRY_LIMIT = 3;
const FILE = "unattended-work.json";
const MAX_BLOCKERS = 200;
const HOST_ACCESS = /\b(?:host[-\s]?panel|panel access|grant access)\b/iu;
const STOP = new Set(["the", "and", "for", "that", "this", "with", "your", "you", "is", "are", "was", "were", "been", "have", "has", "had", "but", "its", "into", "over", "than", "then", "them", "they", "our", "out", "all", "any", "can", "could", "would", "should", "still", "need", "needs", "needed", "required", "requirement", "please", "about", "what", "which", "when", "where", "who", "how", "does", "did", "doing", "again", "just", "also", "really", "simply"]);
const CONSENT = new RegExp([
  "may i", "can i", "could i", "am i allowed", "permission to", "do you approve", "your approval", "consent",
  "(?:would|will|are|do) you (?:be )?(?:ok|okay|fine|alright) with",
  "authori[sz]e", "is it (?:ok|okay)\\b", "darf ich", "genehmig", "einwilligung", "zustimmung", "erlaubnis",
  "(?:should|shall) i\\b[\\s\\S]{0,80}\\b(?:delet|remov|eras|destroy|wipe)",
].map((stem) => `\\b${stem}`).join("|"), "iu");
const SEND_CONSENT = /(?:^|[.!?]\s+)(?:should|shall)\s+i\s+(?:go ahead and\s+)?(?:send|publish)\b/iu;

export type HumanAskKind = "question" | "approval" | "sign-in" | "secret" | "payment";
export type WorkState = "blocked" | "active" | "idle";

export interface RoutineAsk {
  routineId: string;
  runId: string;
  taskKey?: string;
  schedule: Routine["schedule"] | undefined;
  botId: string;
  threadId: string;
  /** The approval level the run already had. A retry does not change it. */
  approvalMode: string;
  question: string;
  /** Work the same run finished apart from the question. */
  report: string;
  at: number;
  kind?: HumanAskKind;
}

export interface BlockerView {
  id: string;
  routineId: string;
  summary: string;
  count: number;
  firstSeen: number;
  lastSeen: number;
  approvalMode: string;
  threadId: string;
  state: "blocked";
}

export interface WorkView {
  blocked: BlockerView[];
  active: Array<{ routineId: string; runId: string; state: "active" }>;
  idle: Array<{ routineId: string; runId: string; state: "idle" }>;
}

export type Considered =
  | { action: "leave" }
  | { action: "decide"; text: string }
  | { action: "settled"; blockerId: string; messageId?: string; report?: string }
  | { action: "post"; blockerId: string; text: string; report?: string }
  | { action: "update"; blockerId: string; messageId: string; text: string; notify: boolean; report?: string };

interface Occurrence {
  runId: string;
  notify: boolean;
  delivered?: true;
  settled?: true;
}

interface Blocker {
  id: string;
  routineId: string;
  botId: string;
  threadId: string;
  approvalMode: string;
  summary: string;
  taskKey?: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  lastNotifiedAt: number;
  occurrences?: Occurrence[];
  status: "open" | "resolved";
  retries: number;
  wakeKey?: string;
  pendingRunId?: string;
  messageId?: string;
}

export interface UnattendedRetry {
  runId: string;
  botId: string;
  taskKey?: string;
  answer?: { question: string; text: string };
}

export interface UnattendedWorkDeps {
  dir?: string;
  policy(): { enabled: boolean; remindMinutes?: number };
  /** The queued run, a confirmed synchronous start, or a refusal. */
  run?(routineId: string, wakeKey: string, retry: UnattendedRetry): { id: string } | boolean | null;
  routineExists?(routineId: string): boolean | undefined;
  retryRun?(runId: string): RetryRun | undefined;
  closed?(threadId: string, messageId: string): void;
  store?: Pick<Store, "activePath" | "onChange">;
}

export type BlockerSettlement = "untracked" | "queued" | "settled" | "refused";
type RetryRun = Pick<RoutineRun, "status" | "unattendedRetry">;
type WakeResult = { woke: boolean; wakeKey?: string };

/** A question the routine must not decide: only the person can answer it, or it is access they have to grant. */
export function humanOnlyQuestion(question: string): boolean {
  return personOnly(question) || HOST_ACCESS.test(question);
}

/** Permission or consent, however the report labels it. Deciding it would tell the person the choice was already made. */
export function asksConsent(question: string): boolean {
  return CONSENT.test(question) || SEND_CONSENT.test(question.trim());
}

function normalised(question: string): string {
  const words = question.toLowerCase().replace(/\b(grant access|(?:host[-\s]?panel|panel) access)\s*:/gu, "$1 ")
    .match(/[\p{L}\p{N}]+(?:[^\s\p{L}\p{N}]+[\p{L}\p{N}]+)*/gu) ?? [];
  for (const [index, word] of words.entries()) {
    if (word === "host-panel" || word === "hostpanel") words[index] = "host panel";
  }
  const meaningful = words.filter((word) => !STOP.has(word));
  return (meaningful.length ? meaningful : words).join(" ");
}

function stamp(at: number): string {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

export function blockerNotice(summary: string, count: number, lastSeen: number): string {
  const times = count === 1 ? "time" : "times";
  return `Blocked, seen ${count} ${times}, last seen ${stamp(lastSeen)}: ${summary.trim()}`;
}

function decidedText(report: string, question: string): string {
  const { default: proposed } = withDefault(question);
  const body = report.trim();
  return proposed ? [body, `Proposed default: ${proposed}.`].filter(Boolean).join("\n\n") : body || "No default was proposed.";
}

function remindMs(minutes: number | undefined): number {
  return minutes !== undefined && minutes > 0 ? minutes * 60_000 : Number.POSITIVE_INFINITY;
}

function isBlocker(value: unknown): value is Blocker {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<Blocker>;
  return typeof row.id === "string" && typeof row.routineId === "string"
    && typeof row.botId === "string" && typeof row.threadId === "string" && typeof row.approvalMode === "string"
    && typeof row.summary === "string"
    && (row.taskKey === undefined || typeof row.taskKey === "string")
    && Number.isSafeInteger(row.firstSeen) && Number.isSafeInteger(row.lastSeen) && Number.isSafeInteger(row.count) && row.count! >= 1
    && Number.isSafeInteger(row.lastNotifiedAt) && (row.status === "open" || row.status === "resolved")
    && Number.isSafeInteger(row.retries) && row.retries! >= 0 && row.retries! <= UNATTENDED_RETRY_LIMIT
    && (row.pendingRunId === undefined || typeof row.pendingRunId === "string")
    && (row.occurrences === undefined || (Array.isArray(row.occurrences)
      && row.occurrences.every((one) => one && typeof one.runId === "string" && typeof one.notify === "boolean")));
}

function loadBlockers(dir: string | undefined): { blockers: Blocker[]; save: boolean } {
  if (!dir) return { blockers: [], save: false };
  const path = join(dir, FILE);
  if (!existsSync(path)) return { blockers: [], save: true };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; blockers?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.blockers)) return { blockers: [], save: false };
    return { blockers: parsed.blockers.filter(isBlocker), save: true };
  } catch {
    console.warn(`unattended work: ignoring ${path}`);
    return { blockers: [], save: false };
  }
}

export function createUnattendedWork(deps: UnattendedWorkDeps) {
  const loaded = loadBlockers(deps.dir);
  let blockers = loaded.blockers;
  const available = !deps.dir || loaded.save;
  const latest = new Map<string, { runId: string; state: "active" | "idle" }>();
  const openRoutine = (routineId: string) => blockers.some((blocker) => blocker.routineId === routineId && blocker.status === "open");

  const save = (next: Blocker[]) => {
    if (!deps.dir) return;
    mkdirSync(deps.dir, { recursive: true });
    writeFileAtomic(join(deps.dir, FILE), JSON.stringify({ version: 1, blockers: next }), { mode: 0o600 });
  };

  const replace = (next: Blocker[]) => {
    save(next);
    blockers = next;
  };

  const update = (blocker: Blocker, patch: Partial<Blocker>) => {
    save(blockers.map((one) => one === blocker ? { ...blocker, ...patch } : one));
    Object.assign(blocker, patch);
  };

  const viewOf = (blocker: Blocker): BlockerView => ({
    id: blocker.id, routineId: blocker.routineId, summary: blocker.summary, count: blocker.count,
    firstSeen: blocker.firstSeen, lastSeen: blocker.lastSeen, approvalMode: blocker.approvalMode, threadId: blocker.threadId, state: "blocked",
  });

  const reportOf = (report: string) => {
    const text = report.trim();
    return text ? { report: text } : {};
  };

  const questionFor = (blocker: Blocker, notify: boolean): Extract<Considered, { action: "post" | "update" }> => {
    const text = blockerNotice(blocker.summary, blocker.count, blocker.lastSeen);
    return blocker.messageId
      ? { action: "update", blockerId: blocker.id, messageId: blocker.messageId, text, notify }
      : { action: "post", blockerId: blocker.id, text };
  };

  function resumeOccurrence(runId: string): Extract<Considered, { action: "post" | "update" | "settled" }> | undefined {
    for (const blocker of blockers) {
      const occurrence = blocker.occurrences?.find((one) => one.runId === runId);
      if (!occurrence) continue;
      return blocker.status === "resolved" || occurrence.settled
        ? { action: "settled", blockerId: blocker.id, messageId: blocker.messageId }
        : questionFor(blocker, occurrence.notify && !occurrence.delivered);
    }
  }

  function consider(input: RoutineAsk, persistReport?: () => void): Considered {
    const prior = resumeOccurrence(input.runId);
    if (prior) return { ...prior, ...reportOf(input.report) };

    const policy = deps.policy();
    if (!available || !policy.enabled || !input.schedule || runsOnce(input.schedule)) return { action: "leave" };
    if ((input.kind ?? "question") !== "question" || asksConsent(input.question)) return { action: "leave" };
    if (!humanOnlyQuestion(input.question)) {
      latest.set(input.routineId, { runId: input.runId, state: "active" });
      return { action: "decide", text: decidedText(input.report, input.question) };
    }
    const key = normalised(input.question);
    const at = input.at;
    const existing = blockers.find((blocker) => blocker.routineId === input.routineId && blocker.botId === input.botId && blocker.threadId === input.threadId
      && blocker.taskKey === input.taskKey && normalised(blocker.summary) === key);
    const notify = !existing || existing.status === "resolved" || !existing.lastNotifiedAt || at - existing.lastNotifiedAt >= remindMs(policy.remindMinutes);
    const receipt = { runId: input.runId, notify };
    persistReport?.();
    try {
      if (existing) {
        update(existing, {
          status: "open", summary: input.question.trim(), lastSeen: at, count: existing.count + 1,
          occurrences: [...existing.occurrences ?? [], receipt],
        });
      } else {
        const next = [...blockers];
        if (next.length >= MAX_BLOCKERS) {
          const oldestResolved = next.findIndex((blocker) => blocker.status === "resolved" && !blocker.occurrences?.length);
          if (oldestResolved < 0) return { action: "leave" };
          next.splice(oldestResolved, 1);
        }
        next.push({
          id: randomUUID(), routineId: input.routineId, botId: input.botId, threadId: input.threadId, approvalMode: input.approvalMode,
          taskKey: input.taskKey,
          summary: input.question.trim(), firstSeen: at, lastSeen: at, count: 1, lastNotifiedAt: 0,
          status: "open", retries: 0, occurrences: [receipt],
        });
        replace(next);
      }
    } catch (error) {
      console.error("unattended work: could not save blocker", error);
      return { action: "leave" };
    }
    if (input.report.trim()) latest.set(input.routineId, { runId: input.runId, state: "active" });
    return { ...questionFor(existing ?? blockers.at(-1)!, notify), ...reportOf(input.report) };
  }

  const launching = new Set<string>();
  const wakeKeyOf = (blocker: Blocker) => `${blocker.id}:${blocker.retries + 1}`;

  function close(blocker: Blocker, patch: Partial<Blocker> = {}) {
    update(blocker, { ...patch, pendingRunId: undefined, status: "resolved",
      occurrences: blocker.occurrences?.map((one) => ({ ...one, settled: true })),
    });
    if (blocker.messageId) deps.closed?.(blocker.threadId, blocker.messageId);
  }

  function started(blocker: Blocker, wakeKey: string) {
    if (!deps.policy().enabled) {
      update(blocker, { pendingRunId: undefined });
      return;
    }
    close(blocker, { retries: blocker.retries + 1, wakeKey });
  }

  function reconcileWake(blocker: Blocker, run: RetryRun | undefined) {
    if (run?.unattendedRetry === "dispatched") {
      started(blocker, wakeKeyOf(blocker));
    } else if (run?.status !== "queued" && run?.status !== "waiting" && run?.status !== "running") {
      update(blocker, { pendingRunId: undefined });
    }
  }

  function finish(blocker: Blocker | undefined, answer?: string): WakeResult & { outcome: BlockerSettlement } {
    if (!available || !deps.policy().enabled || !blocker) return { outcome: "untracked", woke: false };
    if (launching.has(blocker.id)) return { outcome: "queued", woke: false };
    if (blocker.pendingRunId && deps.retryRun) reconcileWake(blocker, deps.retryRun(blocker.pendingRunId));
    if (blocker.status === "resolved") return { outcome: "settled", woke: false, wakeKey: blocker.wakeKey };
    if (blocker.pendingRunId) return { outcome: "queued", woke: false };
    if (blocker.retries >= UNATTENDED_RETRY_LIMIT) {
      close(blocker);
      return { outcome: "settled", woke: false };
    }
    if (!deps.run) return { outcome: "refused", woke: false };
    const wakeKey = wakeKeyOf(blocker);
    const runId = randomUUID();
    launching.add(blocker.id);
    try {
      try { update(blocker, { pendingRunId: runId }); }
      catch (error) {
        console.error("unattended work: could not reserve retry", error);
        return { outcome: "refused", woke: false };
      }
      let result: ReturnType<NonNullable<UnattendedWorkDeps["run"]>> = null;
      try {
        result = deps.run(blocker.routineId, wakeKey, {
          runId, botId: blocker.botId, taskKey: blocker.taskKey,
          ...(answer?.trim() ? { answer: { question: blocker.summary, text: answer.trim() } } : {}),
        });
      } catch { result = false; }
      if (result && result !== true && result.id === runId) return { outcome: "queued", woke: false };
      if (result === true) {
        started(blocker, wakeKey);
        return { outcome: "settled", woke: true, wakeKey };
      }
      update(blocker, { pendingRunId: undefined });
      return { outcome: "refused", woke: false };
    } finally {
      launching.delete(blocker.id);
    }
  }

  const openIn = (threadId: string) => blockers.filter((blocker) => blocker.threadId === threadId && blocker.status === "open");

  function answeredBy(threadId: string, message?: { id: string; replyToId?: string }): Blocker | undefined {
    const open = openIn(threadId);
    if (message?.replyToId) return open.find((blocker) => blocker.messageId === message.replyToId);
    if (open.length !== 1) return undefined;
    const blocker = open[0]!;
    const path = deps.store?.activePath(threadId).filter((row) => row.id !== blocker.messageId && row.id !== message?.id);
    if (path && (restingRoutineAsk(path, 0) || restingOnPerson(path) || path.some((row) => row.automation?.copyOf && row.automation.needsYou))) return undefined;
    return blocker;
  }

  // Security: a teammate's line is not the person's approval, so it cannot clear a human blocker or start the retry.
  deps.store?.onChange((change) => {
    if (change.type === "thread.deleted") {
      const next = blockers.filter((blocker) => blocker.threadId !== change.threadId);
      if (next.length !== blockers.length) replace(next);
      return;
    }
    if (!deps.policy().enabled || change.type !== "message" || !personWrote(change.message)) return;
    finish(answeredBy(change.threadId, change.message), change.message.text);
  });

  return {
    consider,
    retryPending: (id: string) => blockers.some((blocker) => blocker.pendingRunId === id),
    runDispatched(runId: string): void {
      const blocker = blockers.find((one) => one.pendingRunId === runId);
      if (blocker) started(blocker, wakeKeyOf(blocker));
    },
    runChanged(run: RetryRun & { id: string }): void {
      const blocker = blockers.find((one) => one.pendingRunId === run.id);
      if (blocker) reconcileWake(blocker, run);
    },
    restoreWakes(runById: (id: string) => RetryRun | undefined): void {
      for (const blocker of blockers) if (blocker.pendingRunId) reconcileWake(blocker, runById(blocker.pendingRunId));
    },
    resumeOccurrence,
    notified(blockerId: string, runId: string, at = Date.now()): void {
      const blocker = blockers.find((one) => one.id === blockerId);
      if (!blocker) return;
      update(blocker, {
        lastNotifiedAt: at,
        occurrences: blocker.occurrences?.map((one) => one.runId === runId ? { ...one, delivered: true } : one),
      });
    },
    clearReported(posted: ReadonlySet<string>): void {
      const cleared = new Map<Blocker, Occurrence[]>();
      const next = blockers.map((blocker) => {
        const occurrences = blocker.occurrences?.filter((one) => !posted.has(one.runId));
        if (!occurrences || occurrences.length === blocker.occurrences?.length) return blocker;
        cleared.set(blocker, occurrences);
        return { ...blocker, occurrences };
      });
      if (!cleared.size) return;
      save(next);
      for (const [blocker, occurrences] of cleared) blocker.occurrences = occurrences;
    },
    attached(blockerId: string, messageId: string): void {
      const blocker = blockers.find((one) => one.id === blockerId);
      if (blocker && blocker.messageId !== messageId) update(blocker, { messageId });
    },
    isOpen(messageId: string): boolean {
      return blockers.some((blocker) => blocker.status === "open" && blocker.messageId === messageId);
    },
    blockerSeen(messageId: string): number | undefined {
      return blockers.find((blocker) => blocker.messageId === messageId && blocker.status === "open")?.lastSeen;
    },
    recentBlockerThreads(since: number): string[] {
      return blockers.filter((blocker) => blocker.status === "open" && blocker.lastSeen >= since).map((blocker) => blocker.threadId);
    },
    /** A person marked the only open blocker in this chat done, or wrote there. A bot does neither. Several open blockers need a reply to one of them. */
    resolve(threadId: string, by: "person" | "bot"): WakeResult {
      if (by !== "person" || !deps.policy().enabled) return { woke: false };
      const open = openIn(threadId);
      if (open.length === 1) {
        const { outcome: _outcome, ...wake } = finish(answeredBy(threadId));
        return wake;
      }
      if (open.length) return { woke: false };
      const done = blockers.findLast((blocker) => blocker.threadId === threadId && blocker.status === "resolved" && blocker.wakeKey);
      return done ? { woke: false, wakeKey: done.wakeKey } : { woke: false };
    },
    settledByPerson(messageId: string): WakeResult & { outcome: BlockerSettlement } {
      const blocker = blockers.find((one) => one.messageId === messageId);
      if (deps.policy().enabled && blocker) {
        if (blocker.status === "resolved") deps.closed?.(blocker.threadId, messageId);
        else if (deps.routineExists?.(blocker.routineId) === false) {
          close(blocker);
          return { outcome: "settled", woke: false };
        }
      }
      return finish(blocker);
    },
    touch(routineId: string, runId: string, state: "active" | "idle"): void {
      if (!deps.policy().enabled) return;
      if (state === "idle" && openRoutine(routineId)) return;
      latest.set(routineId, { runId, state });
    },
    work(): WorkView {
      return {
        blocked: blockers.filter((blocker) => blocker.status === "open").map(viewOf),
        active: [...latest].flatMap(([routineId, row]) => row.state === "active" ? [{ routineId, runId: row.runId, state: "active" as const }] : []),
        idle: [...latest].flatMap(([routineId, row]) => row.state === "idle" && !openRoutine(routineId) ? [{ routineId, runId: row.runId, state: "idle" as const }] : []),
      };
    },
  };
}

export type UnattendedWork = ReturnType<typeof createUnattendedWork>;
