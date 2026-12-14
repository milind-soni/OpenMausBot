// Opt-in unattended work (`unattendedWork` in config.json). A routine decides an ordinary question itself.
// A question only a person can answer, a request for approval or consent, or a host-access requirement, stays unresolved.
// Work the completed reply already contains beside that question is still reported. The run has finished, so this does
// not start another turn for work it had not done. Approvals, sign-ins, credentials and payments stay on their own cards.
// Security: a bot cannot resolve a human blocker or stand in for the person's approval. One answer retries that one
// blocker once, the same wake key does not start a second run, a launch that did not start leaves the retry unused,
// and retries stop at UNATTENDED_RETRY_LIMIT. With the switch off, a saved blocker does not resolve or retry.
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
const STOP = new Set(["the", "and", "for", "that", "this", "with", "from", "your", "you", "are", "was", "were", "been", "have", "has", "had", "not", "but", "its", "into", "over", "than", "then", "them", "they", "our", "out", "all", "any", "can", "could", "would", "should", "still", "need", "needs", "needed", "required", "requirement", "please", "about", "what", "which", "when", "where", "who", "how", "does", "did", "doing", "again", "just", "also", "really", "simply"]);
const CONSENT = new RegExp([
  "may i", "can i", "could i", "am i allowed", "permission to", "do you approve", "your approval", "consent",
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

/** Permission or consent, however the report labels it. Deciding it would tell the person the choice was already made. */
export function asksConsent(question: string): boolean {
  return CONSENT.test(question);
}

function words(question: string): string[] {
  const cleaned = question.replace(/host[-\s]?panel/giu, "host panel");
  const seen = new Set<string>();
  for (const match of cleaned.matchAll(/[A-Za-z0-9]+/g)) {
    const raw = match[0]!;
    const word = raw.toLowerCase();
    if (STOP.has(word) || (word.length < 3 && !/[0-9]/.test(raw) && raw === word)) continue;
    seen.add(word);
  }
  return [...seen].sort();
}

function normalised(question: string): string {
  const tokens = words(question);
  return tokens.length ? tokens.join(" ") : question.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function blockerKey(routineId: string, question: string): string {
  return `${routineId}\0${normalised(question)}`;
}

/** The same wake key starts at most one run. A start that did not run can be tried again. */
export function startWake(seen: Set<string>, wakeKey: string, start: () => boolean): boolean {
  if (seen.has(wakeKey)) return false;
  seen.add(wakeKey);
  let started = false;
  try { started = start() === true; } catch { started = false; }
  if (!started) seen.delete(wakeKey);
  return started;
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
    if ((input.kind ?? "question") !== "question" || asksConsent(input.question)) return { action: "leave" };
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
        summary: input.question.trim(), notifiedSummary: normalised(input.question), firstSeen: at, lastSeen: at, count: 1, lastNotifiedAt: at,
        status: "open", retries: 0,
      };
      blockers.push(blocker);
      save();
      return { action: "post", blockerId: blocker.id, text: blockerNotice(blocker.summary, 1, at), ...reportOf(input.report) };
    }
    const returned = existing.status === "resolved";
    const nextSummary = normalised(input.question);
    const changed = nextSummary !== existing.notifiedSummary;
    const due = at - existing.lastNotifiedAt >= remindMs(deps.policy().remindMinutes);
    existing.status = "open";
    existing.summary = input.question.trim();
    existing.lastSeen = at;
    existing.count += 1;
    const notify = returned || changed || due;
    if (notify) {
      existing.lastNotifiedAt = at;
      existing.notifiedSummary = nextSummary;
    }
    save();
    const text = blockerNotice(existing.summary, existing.count, at);
    if (!existing.messageId) return { action: "post", blockerId: existing.id, text, ...reportOf(input.report) };
    return { action: "update", blockerId: existing.id, messageId: existing.messageId, text, notify, ...reportOf(input.report) };
  }

  const launching = new Set<string>();

  function finish(blocker: Blocker | undefined, by: "person" | "bot"): { woke: boolean; wakeKey?: string } {
    if (!deps.policy().enabled || !blocker || by !== "person") return { woke: false };
    if (blocker.status === "resolved") return { woke: false, wakeKey: blocker.wakeKey };
    if (launching.has(blocker.id)) return { woke: false };
    if (blocker.retries >= UNATTENDED_RETRY_LIMIT) {
      blocker.status = "resolved";
      save();
      return { woke: false };
    }
    const wakeKey = `${blocker.id}:${blocker.retries + 1}`;
    launching.add(blocker.id);
    let woke = false;
    try { woke = deps.run?.(blocker.routineId, wakeKey) === true; } catch { woke = false; }
    if (woke) {
      blocker.status = "resolved";
      blocker.retries += 1;
      blocker.wakeKey = wakeKey;
      save();
    }
    launching.delete(blocker.id);
    return woke ? { woke, wakeKey } : { woke: false };
  }

  const openIn = (threadId: string) => blockers.filter((blocker) => blocker.threadId === threadId && blocker.status === "open");

  function answeredBy(threadId: string, message?: { replyToId?: string }): Blocker | undefined {
    const open = openIn(threadId);
    if (message?.replyToId) return open.find((blocker) => blocker.messageId === message.replyToId);
    return open.length === 1 ? open[0] : undefined;
  }

  // Security: a teammate's line is not the person's approval, so it cannot clear a human blocker or start the retry.
  deps.store?.onChange((change) => {
    if (!deps.policy().enabled || change.type !== "message" || !personWrote(change.message)) return;
    finish(answeredBy(change.threadId, change.message), "person");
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
    blockerSeen(routineId: string): number | undefined {
      let seen = 0;
      for (const blocker of blockers) if (blocker.routineId === routineId && blocker.status === "open" && blocker.lastSeen > seen) seen = blocker.lastSeen;
      return seen > 0 ? seen : undefined;
    },
    /** A person marked the only open blocker in this chat done, or wrote there. A bot does neither. Several open blockers need a reply to one of them. */
    resolve(threadId: string, by: "person" | "bot"): { woke: boolean; wakeKey?: string } {
      if (by !== "person" || !deps.policy().enabled) return { woke: false };
      const open = openIn(threadId);
      if (open.length === 1) return finish(open[0], "person");
      if (open.length) return { woke: false };
      const done = blockers.findLast((blocker) => blocker.threadId === threadId && blocker.status === "resolved" && blocker.wakeKey);
      return done ? { woke: false, wakeKey: done.wakeKey } : { woke: false };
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
