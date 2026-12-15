// Security: a bot cannot resolve a human blocker or stand in for the person's approval. One answer retries that one
// blocker once, the same wake key does not start a second run, a launch that did not start leaves the retry unused,
// and retries stop at UNATTENDED_RETRY_LIMIT. With the switch off, a saved blocker does not resolve or retry.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { personWrote } from "../shared/person-wait.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { RoutineRun } from "./routines.ts";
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

export type HumanAskKind = "question" | "approval" | "sign-in" | "secret" | "payment";
export type WorkState = "blocked" | "active" | "idle";

export interface RoutineAsk {
  routineId: string;
  runId: string;
  routineName: string;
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
  | { action: "post"; blockerId: string; text: string; report?: string }
  | { action: "update"; blockerId: string; messageId: string; text: string; notify: boolean; report?: string };

interface Blocker {
  id: string;
  routineId: string;
  botId: string;
  threadId: string;
  approvalMode: string;
  summary: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  lastNotifiedAt: number;
  status: "open" | "resolved";
  retries: number;
  wakeKey?: string;
  pendingRunId?: string;
  messageId?: string;
}

export interface UnattendedRetry {
  runId: string;
  botId: string;
  answer?: { question: string; text: string };
}

export interface UnattendedWorkDeps {
  dir?: string;
  policy(): { enabled: boolean; remindMinutes?: number };
  /** The queued run, a confirmed synchronous start, or a refusal. */
  run?(routineId: string, wakeKey: string, retry: UnattendedRetry): { id: string } | boolean | null;
  routineExists?(routineId: string): boolean | undefined;
  closed?(threadId: string, messageId: string): void;
  store?: Pick<Store, "activePath" | "onChange">;
}

export type BlockerSettlement = "untracked" | "queued" | "settled" | "refused";
type WakeResult = { woke: boolean; wakeKey?: string };

/** A question the routine must not decide: only the person can answer it, or it is access they have to grant. */
export function humanOnlyQuestion(question: string): boolean {
  return personOnly(question) || HOST_ACCESS.test(question);
}

/** Permission or consent, however the report labels it. Deciding it would tell the person the choice was already made. */
export function asksConsent(question: string): boolean {
  return CONSENT.test(question);
}

function normalised(question: string): string {
  const words = question.toLowerCase().replace(/host[-\s]?panel/gu, "host panel").match(/[\p{L}\p{N}]+/gu) ?? [];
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
  const named = withDefault(question);
  const choice = named.default ? `Continued with ${named.default}.` : "Continued without asking.";
  const body = report.trim();
  return body ? `${body}\n\n${choice}` : choice;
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
    && Number.isSafeInteger(row.firstSeen) && Number.isSafeInteger(row.lastSeen) && Number.isSafeInteger(row.count) && row.count! >= 1
    && Number.isSafeInteger(row.lastNotifiedAt) && (row.status === "open" || row.status === "resolved")
    && Number.isSafeInteger(row.retries) && row.retries! >= 0 && row.retries! <= UNATTENDED_RETRY_LIMIT
    && (row.pendingRunId === undefined || typeof row.pendingRunId === "string");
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
  const blockers = loaded.blockers;
  const latest = new Map<string, { runId: string; state: "active" | "idle" }>();
  const openRoutine = (routineId: string) => blockers.some((blocker) => blocker.routineId === routineId && blocker.status === "open");

  const save = () => {
    if (!deps.dir || !loaded.save) return;
    mkdirSync(deps.dir, { recursive: true });
    writeFileAtomic(join(deps.dir, FILE), JSON.stringify({ version: 1, blockers }), { mode: 0o600 });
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

  function consider(input: RoutineAsk): Considered {
    if (!deps.policy().enabled) return { action: "leave" };
    if ((input.kind ?? "question") !== "question" || asksConsent(input.question)) return { action: "leave" };
    if (!humanOnlyQuestion(input.question)) {
      latest.set(input.routineId, { runId: input.runId, state: "active" });
      return { action: "decide", text: decidedText(input.report, input.question) };
    }
    const key = normalised(input.question);
    const at = input.at;
    if (input.report.trim()) latest.set(input.routineId, { runId: input.runId, state: "active" });
    const existing = blockers.find((blocker) => blocker.routineId === input.routineId && blocker.threadId === input.threadId && normalised(blocker.summary) === key);
    if (!existing) {
      if (blockers.length >= MAX_BLOCKERS) {
        const oldestResolved = blockers.findIndex((blocker) => blocker.status === "resolved");
        if (oldestResolved < 0) return { action: "leave" };
        blockers.splice(oldestResolved, 1);
      }
      const blocker: Blocker = {
        id: randomUUID(), routineId: input.routineId, botId: input.botId, threadId: input.threadId, approvalMode: input.approvalMode,
        summary: input.question.trim(), firstSeen: at, lastSeen: at, count: 1, lastNotifiedAt: at,
        status: "open", retries: 0,
      };
      blockers.push(blocker);
      save();
      return { ...questionFor(blocker, true), ...reportOf(input.report) };
    }
    const returned = existing.status === "resolved";
    const due = at - existing.lastNotifiedAt >= remindMs(deps.policy().remindMinutes);
    existing.status = "open";
    existing.summary = input.question.trim();
    existing.lastSeen = at;
    existing.count += 1;
    const notify = returned || due;
    if (notify) existing.lastNotifiedAt = at;
    save();
    return { ...questionFor(existing, notify), ...reportOf(input.report) };
  }

  const launching = new Set<string>();
  const wakeKeyOf = (blocker: Blocker) => `${blocker.id}:${blocker.retries + 1}`;

  function close(blocker: Blocker) {
    delete blocker.pendingRunId;
    blocker.status = "resolved";
    save();
    if (blocker.messageId) deps.closed?.(blocker.threadId, blocker.messageId);
  }

  function started(blocker: Blocker, wakeKey: string) {
    blocker.retries += 1;
    blocker.wakeKey = wakeKey;
    close(blocker);
  }

  function finish(blocker: Blocker | undefined, answer?: string): WakeResult & { outcome: BlockerSettlement } {
    if (!deps.policy().enabled || !blocker) return { outcome: "untracked", woke: false };
    if (blocker.status === "resolved") return { outcome: "settled", woke: false, wakeKey: blocker.wakeKey };
    if (launching.has(blocker.id) || blocker.pendingRunId) return { outcome: "queued", woke: false };
    if (blocker.retries >= UNATTENDED_RETRY_LIMIT) {
      close(blocker);
      return { outcome: "settled", woke: false };
    }
    if (!deps.run) return { outcome: "refused", woke: false };
    const wakeKey = wakeKeyOf(blocker);
    const runId = randomUUID();
    launching.add(blocker.id);
    try {
      blocker.pendingRunId = runId;
      try { save(); } catch (error) { delete blocker.pendingRunId; throw error; }
      let result: ReturnType<NonNullable<UnattendedWorkDeps["run"]>> = null;
      try {
        result = deps.run(blocker.routineId, wakeKey, {
          runId, botId: blocker.botId,
          ...(answer?.trim() ? { answer: { question: blocker.summary, text: answer.trim() } } : {}),
        });
      } catch { result = false; }
      if (result && result !== true && result.id === runId) return { outcome: "queued", woke: false };
      if (result === true) {
        started(blocker, wakeKey);
        return { outcome: "settled", woke: true, wakeKey };
      }
      delete blocker.pendingRunId;
      save();
      return { outcome: "refused", woke: false };
    } finally {
      launching.delete(blocker.id);
    }
  }

  function releaseWake(blocker: Blocker, run: Pick<RoutineRun, "status"> | undefined) {
    if (run?.status === "queued" || run?.status === "waiting" || run?.status === "running") return;
    delete blocker.pendingRunId;
    save();
  }

  const openIn = (threadId: string) => blockers.filter((blocker) => blocker.threadId === threadId && blocker.status === "open");

  function answeredBy(threadId: string, message?: { replyToId?: string }): Blocker | undefined {
    const open = openIn(threadId);
    if (message?.replyToId) return open.find((blocker) => blocker.messageId === message.replyToId);
    if (open.length !== 1) return undefined;
    const blocker = open[0]!;
    if (blockers.length >= MAX_BLOCKERS && deps.store?.activePath(threadId).some((row) => {
      const line = row.automation;
      return row.id !== blocker.messageId && row.kind === "text" && line?.needsYou && !line.copyOf
        && line.question && humanOnlyQuestion(line.question) && !asksConsent(line.question);
    })) return undefined;
    return blocker;
  }

  // Security: a teammate's line is not the person's approval, so it cannot clear a human blocker or start the retry.
  deps.store?.onChange((change) => {
    if (!deps.policy().enabled || change.type !== "message" || !personWrote(change.message)) return;
    finish(answeredBy(change.threadId, change.message), change.message.text);
  });

  return {
    consider,
    runDispatched(runId: string): void {
      const blocker = blockers.find((one) => one.pendingRunId === runId);
      if (blocker) started(blocker, wakeKeyOf(blocker));
    },
    runChanged(run: Pick<RoutineRun, "id" | "status">): void {
      const blocker = blockers.find((one) => one.pendingRunId === run.id);
      if (blocker) releaseWake(blocker, run);
    },
    restoreWakes(runById: (id: string) => Pick<RoutineRun, "status"> | undefined): void {
      for (const blocker of blockers) if (blocker.pendingRunId) releaseWake(blocker, runById(blocker.pendingRunId));
    },
    resumeQuestion(blockerId: string, notify: boolean) {
      const blocker = blockers.find((one) => one.id === blockerId && one.status === "open");
      return blocker && questionFor(blocker, notify);
    },
    attached(blockerId: string, messageId: string): void {
      const blocker = blockers.find((one) => one.id === blockerId);
      if (!blocker) return;
      blocker.messageId = messageId;
      save();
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
