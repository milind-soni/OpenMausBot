// Opt-in unattended work (`unattendedWork` in config.json). A routine decides an ordinary question itself.
// A question only a person can answer, or a host-access requirement, stays one unresolved item across runs, and the
// run's other work is still reported. Approvals, sign-ins, credentials and payments stay on their own cards.
// Security: a bot cannot resolve a human blocker or stand in for the person's approval. Resolving one retries that
// routine once, the same wake key does not start a second run, and retries stop at UNATTENDED_RETRY_LIMIT.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { personWrote } from "../shared/person-wait.ts";
import { writeFileAtomic } from "./atomic.ts";
import { personOnly, withDefault } from "./runtime/questions.ts";
import type { StoreChange } from "./store.ts";

export const UNATTENDED_RETRY_LIMIT = 3;
const FILE = "unattended-work.json";
const MAX_BLOCKERS = 200;
const HOST_ACCESS = /\b(?:host[-\s]?panel|panel access|grant access)\b/iu;
const STOP = new Set(["the", "and", "for", "that", "this", "with", "from", "your", "you", "are", "was", "were", "been", "have", "has", "had", "not", "but", "its", "into", "over", "than", "then", "them", "they", "our", "out", "all", "any", "can", "could", "would", "should", "still", "need", "needs", "needed", "required", "requirement", "please", "about", "what", "which", "when", "where", "who", "how", "does", "did", "doing"]);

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
  key: string;
  routineId: string;
  botId: string;
  threadId: string;
  approvalMode: string;
  summary: string;
  notifiedSummary: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  lastNotifiedAt: number;
  status: "open" | "resolved";
  retries: number;
  wakeKey?: string;
  messageId?: string;
}

export interface UnattendedWorkDeps {
  dir?: string;
  policy(): { enabled: boolean; remindMinutes?: number };
  /** Starts the routine again. False when it did not start. The wake key makes a repeat a no-op here. */
  run?(routineId: string, wakeKey: string): boolean;
  store?: { onChange(listener: (change: StoreChange) => void): () => void };
}

/** A question the routine must not decide: only the person can answer it, or it is access they have to grant. */
export function humanOnlyQuestion(question: string): boolean {
  return personOnly(question) || HOST_ACCESS.test(question);
}

function words(question: string): string[] {
  const cleaned = question.toLowerCase().replace(/host[-\s]?panel/g, "host panel").replace(/[^a-z0-9]+/g, " ");
  const seen = new Set<string>();
  for (const word of cleaned.split(" ")) {
    if (word.length < 3 || STOP.has(word)) continue;
    seen.add(word);
  }
  return [...seen].sort();
}

function blockerKey(routineId: string, question: string): string {
  const tokens = words(question);
  const body = tokens.length ? tokens.join(" ") : question.trim().toLowerCase().replace(/\s+/g, " ");
  return `${routineId}\0${body}`;
}

function sentence(question: string): string {
  return question.trim().toLowerCase().replace(/\s+/g, " ");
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
  return typeof row.id === "string" && typeof row.key === "string" && typeof row.routineId === "string"
    && typeof row.botId === "string" && typeof row.threadId === "string" && typeof row.approvalMode === "string"
    && typeof row.summary === "string" && typeof row.notifiedSummary === "string"
    && Number.isSafeInteger(row.firstSeen) && Number.isSafeInteger(row.lastSeen) && Number.isSafeInteger(row.count) && row.count! >= 1
    && Number.isSafeInteger(row.lastNotifiedAt) && (row.status === "open" || row.status === "resolved")
    && Number.isSafeInteger(row.retries) && row.retries! >= 0 && row.retries! <= UNATTENDED_RETRY_LIMIT;
}

function loadBlockers(dir: string | undefined): { blockers: Blocker[]; save: boolean } {
  if (!dir) return { blockers: [], save: false };
  const path = join(dir, FILE);
  if (!existsSync(path)) return { blockers: [], save: true };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; blockers?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.blockers)) return { blockers: [], save: false };
    return { blockers: parsed.blockers.filter(isBlocker).slice(-MAX_BLOCKERS), save: true };
  } catch {
    console.warn(`unattended work: ignoring ${path}`);
    return { blockers: [], save: false };
  }
}

export function createUnattendedWork(deps: UnattendedWorkDeps) {
  const loaded = loadBlockers(deps.dir);
  const blockers = loaded.blockers;
  let canSave = loaded.save;
  const latest = new Map<string, { runId: string; state: "active" | "idle" }>();
  const openRoutine = (routineId: string) => blockers.some((blocker) => blocker.routineId === routineId && blocker.status === "open");

  const save = () => {
    if (!deps.dir || !canSave) return;
    mkdirSync(deps.dir, { recursive: true });
    if (blockers.length > MAX_BLOCKERS) {
      const open = blockers.filter((blocker) => blocker.status === "open");
      const resolved = blockers.filter((blocker) => blocker.status === "resolved");
      const next = [...resolved.slice(-(Math.max(0, MAX_BLOCKERS - open.length))), ...open].slice(-MAX_BLOCKERS);
      blockers.splice(0, blockers.length, ...next);
    }
    writeFileAtomic(join(deps.dir, FILE), JSON.stringify({ version: 1, blockers }));
  };

  const viewOf = (blocker: Blocker): BlockerView => ({
    id: blocker.id, routineId: blocker.routineId, summary: blocker.summary, count: blocker.count,
    firstSeen: blocker.firstSeen, lastSeen: blocker.lastSeen, approvalMode: blocker.approvalMode, threadId: blocker.threadId, state: "blocked",
  });

  const reportOf = (report: string) => {
    const text = report.trim();
    return text ? { report: text } : {};
  };

  function consider(input: RoutineAsk): Considered {
    if (!deps.policy().enabled) return { action: "leave" };
    if ((input.kind ?? "question") !== "question") return { action: "leave" };
    if (!humanOnlyQuestion(input.question)) {
      latest.set(input.routineId, { runId: input.runId, state: "active" });
      return { action: "decide", text: decidedText(input.report, input.question) };
    }
    const key = blockerKey(input.routineId, input.question);
    const at = input.at;
    if (input.report.trim()) latest.set(input.routineId, { runId: input.runId, state: "active" });
    const existing = blockers.find((blocker) => blocker.key === key);
    if (!existing) {
      const blocker: Blocker = {
        id: randomUUID(), key, routineId: input.routineId, botId: input.botId, threadId: input.threadId, approvalMode: input.approvalMode,
        summary: input.question.trim(), notifiedSummary: sentence(input.question), firstSeen: at, lastSeen: at, count: 1, lastNotifiedAt: at,
        status: "open", retries: 0,
      };
      blockers.push(blocker);
      save();
      return { action: "post", blockerId: blocker.id, text: blockerNotice(blocker.summary, 1, at), ...reportOf(input.report) };
    }
    const returned = existing.status === "resolved";
    const changed = sentence(input.question) !== existing.notifiedSummary;
    const due = at - existing.lastNotifiedAt >= remindMs(deps.policy().remindMinutes);
    existing.status = "open";
    existing.summary = input.question.trim();
    existing.lastSeen = at;
    existing.count += 1;
    const notify = returned || changed || due;
    if (notify) {
      existing.lastNotifiedAt = at;
      existing.notifiedSummary = sentence(input.question);
    }
    save();
    const text = blockerNotice(existing.summary, existing.count, at);
    if (!existing.messageId) return { action: "post", blockerId: existing.id, text, ...reportOf(input.report) };
    return { action: "update", blockerId: existing.id, messageId: existing.messageId, text, notify, ...reportOf(input.report) };
  }

  function finish(blocker: Blocker | undefined, by: "person" | "bot"): { woke: boolean; wakeKey?: string } {
    if (!blocker || by !== "person") return { woke: false };
    if (blocker.status === "resolved") return { woke: false, wakeKey: blocker.wakeKey };
    blocker.status = "resolved";
    if (blocker.retries >= UNATTENDED_RETRY_LIMIT) {
      save();
      return { woke: false };
    }
    blocker.retries += 1;
    const wakeKey = `${blocker.id}:${blocker.retries}`;
    blocker.wakeKey = wakeKey;
    save();
    let woke = false;
    try { woke = deps.run?.(blocker.routineId, wakeKey) === true; } catch { woke = false; }
    return { woke, wakeKey };
  }

  // Security: a teammate's line is not the person's approval, so it cannot clear a human blocker or start the retry.
  deps.store?.onChange((change) => {
    if (change.type !== "message" || !personWrote(change.message)) return;
    for (const blocker of blockers) if (blocker.threadId === change.threadId && blocker.status === "open") finish(blocker, "person");
  });

  return {
    consider,
    attached(blockerId: string, messageId: string): void {
      const blocker = blockers.find((one) => one.id === blockerId);
      if (!blocker) return;
      blocker.messageId = messageId;
      save();
    },
    isOpen(messageId: string): boolean {
      return blockers.some((blocker) => blocker.status === "open" && blocker.messageId === messageId);
    },
    routineBlocked(routineId: string): boolean {
      return openRoutine(routineId);
    },
    /** A person marked the blocker done, or wrote in its chat. A bot does neither. */
    resolve(threadId: string, by: "person" | "bot"): { woke: boolean; wakeKey?: string } {
      if (by !== "person") return { woke: false };
      const open = blockers.filter((blocker) => blocker.threadId === threadId && blocker.status === "open");
      if (!open.length) {
        const done = blockers.findLast((blocker) => blocker.threadId === threadId && blocker.wakeKey);
        return done ? { woke: false, wakeKey: done.wakeKey } : { woke: false };
      }
      let last: { woke: boolean; wakeKey?: string } = { woke: false };
      for (const blocker of open) last = finish(blocker, "person");
      return last;
    },
    settledByPerson(messageId: string): { woke: boolean; wakeKey?: string } {
      const blocker = blockers.find((one) => one.messageId === messageId);
      return finish(blocker, "person");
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
