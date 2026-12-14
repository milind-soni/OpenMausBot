// The store is the only state: tick() is the only place work is admitted or dispatched, and no timer lives here.
import { randomUUID } from "node:crypto";
import { redactSecretsInText } from "../../shared/redact.ts";

import { hostFaultOf, retryCannotFix } from "../host-fault.ts";
import { composeEnvelope } from "./envelope.ts";
import { assignmentLevel } from "./level.ts";
import type { RuntimeStore } from "./store.ts";
import { answersSender, asking, awaited, childrenSince, settledSince, clip, continuations, CUT_TWICE, duration, isTerminal, loopStop, nextGuard, outwardDetail, ownsConversation, ownThread, path, restartNote, wakeOwner } from "./tree.ts";
import { DEFAULT_LIMITS, STOPPED_BEFORE_RESUME, STOPPED_BEFORE_START, STOPPED_BY_USER, STOPPED_WITH_REQUEST, type Answerer, type Assignment, type Assignee, type Clock, type EndResult, type EnqueueRequest, type EnqueueResult, type EnvelopeNames,
  type EventKind, type InboxItem, type InboxKind, type Level, type Limits, type LiveEdge, type Origin, type Outcome, type Owner,
  type Reply, type Requester, type ReviewAttempt, type RunInput, type RunResult, type StatusView, type TurnRunner } from "./types.ts";

export interface RuntimeOptions {
  /** Default: Date.now and performance.now. */
  clock?: Clock;
  /** Merged over DEFAULT_LIMITS. */
  limits?: Partial<Limits>;
  level?: typeof assignmentLevel;
  log?: (line: string) => void;
  /** Turns a restart cut start again at most one per this many ms (default RERUN_GAP_MS). */
  rerunGapMs?: number;
  /** What a turn a restart cut, which would start again, ends with instead; null to start it again (memory-freeze-restart.ts:
   * a turn that browsed when the server froze for want of memory). */
  restartCut?: (threadId: string, startedAt: number | undefined) => string | null;
}

/** After a restart, the first RERUN_BURST turns it cut start again at once and the rest one at a time this far apart: a
 * server that fell under the load of many turns does not meet it again in its first second, and a fall during the
 * reruns cuts only those already started (a turn cut twice fails; one still waiting here was not cut again). Of 34 cut
 * turns, the last starts 15 s after the first. */
export const RERUN_GAP_MS = 500;
export const RERUN_BURST = 4;
export const RERUN_HELD = "waiting its turn to start again after the restart";
/** A cut turn is not run again once newer work in its conversation started first: it would answer out of order. */
export const RERUN_SUPERSEDED = "cut by a restart; newer work in this conversation started before it could run again, so it was not run again";

export interface BeginRequest {
  /** The host's own id for the requesting turn (its generation); default a fresh uuid. */
  id?: string;
  origin: Origin;
  /** person | routine_run | external_runtime */
  requester: Requester;
  /** The requesting conversation's own bot and thread. */
  assignee: Assignee;
  /** The person's message or the routine's instructions (at most 12 000 characters). */
  brief: string;
  level: Level;
  /** Default "resume"; external runtimes use "poll". */
  reply?: Reply;
  goalRunId?: string;
  supervisorMode?: true;
}

const BRIEF_MAX = 12_000;
const RESULT_MAX = 12_000;
const DETAIL_MAX = 400;
const MAX_REVIEW_ATTEMPTS = 2;
/** Ticks a settlement the store refused is retried on; past them it is dropped, so the tree's own expiry ends it. */
const SETTLE_RETRIES = 5;
/** progress() runs once per runtime event; lastActivityAt catches up at this cadence, not per event. */
export const PROGRESS_WRITE_MS = 10_000;

const defaultClock: Clock = { now: () => Date.now(), monotonic: () => performance.now() };

/** `interruption`: a resume for a teammate's question while other work is still out; the node's restart note waits for its real resume.
 * `carried`: the settled children whose results the turn's input carried; one that settles later owes the node another resume. */
interface LiveTurn { controller: AbortController; rootId: string; activeAt: number; interruption: boolean; carried: ReadonlySet<string>; review?: ReviewAttempt }

type TerminalStatus = "completed" | "failed" | "cancelled";

/** Work nobody is waiting on (a routine's, a webhook's): the caps that only failures in a row or a total can end apply to
 * it alone. A person's request always gets its requester's turn to react. */
const unattendedRoot = (root: Assignment | undefined): boolean => root !== undefined && root.origin.kind !== "person";

export class Runtime {
  readonly limits: Limits;
  private readonly store: RuntimeStore;
  private readonly runner: TurnRunner;
  private readonly clock: Clock;
  private readonly level: typeof assignmentLevel;
  private readonly log: (line: string) => void;
  private readonly bootAt: number;
  private opened = false;
  private closing = false;
  private ticking = false;
  private readonly turns = new Map<string, LiveTurn>();
  private readonly rootActivity = new Map<string, number>();
  private readonly heldFor = new Map<string, string>();
  private readonly reportDue = new Set<string>();
  /** Results whose SQLite settlement threw: retried each tick, deleted only once the transition commits. */
  private readonly pendingSettlements = new Map<string, { live: LiveTurn | undefined; result: RunResult; executions: number; attempts: number }>();
  private batch: Map<string, Assignment> | null = null;
  private lastThrew = false;
  private readonly rerunGapMs: number;
  /** Monotonic: no turn a restart cut starts before this. */
  private nextRerunAt = Number.NEGATIVE_INFINITY;
  private rerunsStarted = 0;
  private readonly restartCut: RuntimeOptions["restartCut"];

  constructor(store: RuntimeStore, runner: TurnRunner, options: RuntimeOptions = {}) {
    this.store = store;
    this.runner = runner;
    this.clock = options.clock ?? defaultClock;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.level = options.level ?? assignmentLevel;
    this.log = options.log ?? (line => console.error("runtime:", line));
    this.bootAt = this.clock.now();
    this.rerunGapMs = options.rerunGapMs ?? RERUN_GAP_MS;
    this.restartCut = options.restartCut;
  }

  /** Restart reconciliation and re-park of needs_input, from stored data only. Idempotent; runs before the first tick. */
  open(): void {
    if (this.opened) return;
    this.opened = true;
    const now = this.clock.now();
    // Deepest first: a child's fate marks its parent before the parent's own turn is judged.
    const live = this.store.all({ nonTerminal: true }).sort((a, b) => b.depth - a.depth);
    this.withBatch(() => {
      for (const snapshot of live) {
        const n = this.store.get(snapshot.id);
        if (!n || isTerminal(n)) continue;
        if (n.status === "needs_input") {
          this.store.update(n, { kind: "restart_reconciled", at: now, detail: "needs_input: parked again" });
          this.touch(n);
          this.safe("park", () => this.runner.park(n, n.question ?? "", true));
          continue;
        }
        if (n.status !== "running") continue;
        const carried = n.carrying ?? [];
        let stop: string | null;
        const handedOut = childrenSince(this.store, n).length > 0;
        const outward = handedOut ? [] : this.outwardOf(n);
        if (n.reviewAttempt && (n.reviewAttempt.sideEffects || handedOut || outward.length)) {
          const attempt = n.reviewAttempt;
          delete n.reviewAttempt;
          const children = awaited(this.store.children(n.id));
          const rework = attempt.withholdResult || childrenSince(this.store, n).some(child => child.reply !== "none");
          if (rework) n.reviewedReports = [...new Set([...(n.reviewedReports ?? []), ...attempt.reports])];
          else n.reviewFailures = { ...n.reviewFailures, ...Object.fromEntries(attempt.reports.map(id => [id, MAX_REVIEW_ATTEMPTS])) };
          if (children.some(child => !isTerminal(child)) || this.reportsToReview(n, children).length) {
            n.status = "waiting"; n.restart = "cut"; n.lastActivityAt = now;
            this.store.update(n, { kind: "restart_reconciled", at: now, detail: "waiting: interrupted review already acted" });
            this.touch(n);
          } else {
            this.settle(n, "failed", "interrupted", "The review was interrupted after taking action. It was not repeated.");
          }
        } else if (handedOut) {
          n.status = "waiting"; n.restart = "cut"; n.lastActivityAt = now;
          this.store.update(n, { kind: "restart_reconciled", at: now, detail: "waiting: cut after handing out work" });
          this.touch(n);
        } else if (outward.length > 0) {
          this.store.update(n, { kind: "restart_reconciled", at: now, detail: "failed: outward action done" });
          this.settle(n, "failed", "interrupted", outwardDetail(outward));
        } else if (n.restart === "rerun") {
          this.store.update(n, { kind: "restart_reconciled", at: now, detail: "failed: cut twice" });
          this.settle(n, "failed", "interrupted", CUT_TWICE);
        } else if ((stop = this.safe("restartCut", () => this.restartCut?.(n.assignee.destination.threadId, n.startedAt)) ?? null) !== null) {
          this.store.update(n, { kind: "restart_reconciled", at: now, detail: "failed: froze for want of memory" });
          this.settle(n, "failed", "interrupted", stop);
        } else {
          n.restart = "rerun"; n.restarts += 1; n.lastActivityAt = now;
          n.status = this.store.children(n.id).length ? "resume" : "queued";
          this.store.update(n, { kind: "restart_reconciled", at: now, detail: `${n.status}: rerun ${n.restarts}` });
          this.touch(n);
        }
        if (n.restart !== "rerun") this.decideCarried(carried);
        const parent = n.parentId ? this.store.get(n.parentId) : undefined;
        if (parent && !isTerminal(parent) && !parent.restart) {
          parent.restart = "teammates";
          this.store.update(parent, { kind: "restart_reconciled", at: now, detail: `${parent.status}: teammates cut` });
          this.touch(parent);
        }
      }
      for (const id of this.store.unreportedTerminalIds()) this.reportDue.add(id);
    });
  }

  /** A requesting turn starts: the root, already running. The host runs that turn and ends it with end(). */
  begin(req: BeginRequest): Assignment {
    const now = this.clock.now();
    const id = req.id ?? randomUUID();
    const root: Assignment = {
      id, rootId: id, depth: 0, origin: req.origin, requester: req.requester, assignee: req.assignee,
      mode: "work", reply: req.reply ?? "resume", brief: clip(req.brief, BRIEF_MAX), status: "running",
      level: req.level, levelSource: "own", executions: 1, restarts: 0, createdAt: now, startedAt: now, lastActivityAt: now,
      result: "", rework: false, budgets: { since: now, requests: 0, executions: 1, wakes: 0, total: 1 }, version: 1,
      ...(req.goalRunId ? { goalRunId: req.goalRunId } : {}),
      ...(req.supervisorMode ? { supervisorMode: true as const } : {}),
    };
    this.store.transaction(() => {
      this.store.insert(root, { kind: "enqueued", at: now, detail: "queued: root" });
      this.store.update(root, { kind: "started", at: now, detail: `running: turn 1 (host), level ${root.level}` });
    });
    this.touch(root);
    return root;
  }

  /** Never throws: an unknown id, a child or a root that is not running is logged and left alone. */
  end(rootId: string, result: EndResult): void {
    const n = this.store.get(rootId);
    if (!n || n.parentId !== undefined || n.status !== "running") { this.log(`end(${rootId}): not a running root`); return; }
    if (!result.ok && !result.needsInput && !result.continue && this.closing) return;
    const live = this.turns.get(rootId);
    // Dropping the handle without an abort makes turnEnded ignore the run() result that follows.
    this.turns.delete(rootId);
    const evidence = result.evidence ? { evidence: result.evidence } : {};
    const outcome: RunResult = result.needsInput
      ? { kind: "needs_input", question: result.needsInput.question, ...(result.needsInput.cards ? { cards: result.needsInput.cards } : {}), ...evidence }
      : result.continue
        ? { kind: "continue", text: result.text, note: result.continue.note, ...(result.continue.handoffPath ? { handoffPath: result.continue.handoffPath } : {}), ...evidence }
        : result.ok
          ? { kind: "completed", text: result.text, ...evidence }
          : { kind: "failed", outcome: result.stalled ? "stalled" : "provider_error", text: result.text, ...evidence };
    try {
      this.withBatch(() => this.finishTurn(n, outcome, live));
    } catch (error) {
      // The same loss as turnEnded: keep the outcome and settle it on a later tick.
      this.pendingSettlements.set(rootId, { live, result: outcome, executions: n.executions, attempts: 0 });
      this.log(`end(${rootId}) failed, will retry: ${String(error)}`);
    }
  }

  /** Remove terminal trees that finished before `before`. Returns rows removed. */
  prune(before: number): number {
    return this.store.prune(before);
  }

  /** Hand work to a teammate from a running node. Never throws. */
  enqueue(req: EnqueueRequest): EnqueueResult {
    try {
      return this.withBatch(() => this.admit(req));
    } catch (error) {
      this.log(`enqueue failed: ${String(error)}`);
      return { ok: false, reason: `The request could not be recorded: ${String(error)}`, outcome: "refused" };
    }
  }

  private admit(req: EnqueueRequest): EnqueueResult {
    const refuse = (reason: string, outcome: "refused" | "budget" = "refused"): EnqueueResult => ({ ok: false, reason, outcome });
    const now = this.clock.now();
    const parent = req.parentId ? this.store.get(req.parentId) : undefined;
    if (req.parentId && !parent) return refuse("The requesting turn no longer exists");
    if (parent && parent.status !== "running") return refuse("The requesting turn is not running");
    const brief = clip(req.brief, BRIEF_MAX);
    const mode = req.mode ?? "work";
    const reply = req.reply ?? (mode === "notify" ? "none" : "resume");
    const lineage = parent ? path(this.store, parent) : [];
    const root = lineage[0];
    const target = req.assignee;
    let sameCall = false;
    const ancestors = ownThread(lineage, target, req.ownThread) ? lineage.slice(0, -1) : lineage;
    // Work that would wait on an ancestor's completion closes the wait cycle the delegation already opened; a reply
    // that cannot wait on it (none, poll) cannot, so an ancestor may take it.
    if (!answersSender(parent, mode, { botId: target.botId, ...target.destination }) && reply === "resume" && ancestors.some(a => a.assignee.botId === target.botId &&
      (!a.assignee.destination.groupId || !target.destination.groupId || a.assignee.destination.groupId === target.destination.groupId))) {
      return refuse("Cannot assign work back to an ancestor; results return automatically");
    }
    if (parent) {
      const siblings = this.store.children(parent.id);
      const existing = siblings.findLast(c => c.brief === brief && c.mode === mode && c.assignee.botId === target.botId &&
        c.assignee.destination.threadId === target.destination.threadId && c.assignee.destination.groupId === target.destination.groupId);
      if (existing && !(req.rework && isTerminal(existing))) return { ok: true, assignment: existing, duplicate: true };
      if (parent.depth + 1 > this.limits.depth) return refuse(`Assignment depth limit reached (${this.limits.depth})`);
      sameCall = req.fanOut !== undefined && siblings.some(c => c.fanOut === req.fanOut);
      if (!sameCall && unattendedRoot(root) && root?.budgets && (root.budgets.total ?? 0) >= this.limits.totalExecutions) {
        this.store.update(root, { kind: "budget", at: now, detail: `turns: ${root.budgets.total} in all` });
        return refuse(`Request budget exhausted: ${this.limits.totalExecutions} turns in all`, "budget");
      }
      if (!sameCall && root?.budgets && root.budgets.requests + 1 > this.limits.requests) {
        this.store.update(root, { kind: "budget", at: now, detail: `requests: ${root.budgets.requests} since last progress` });
        return refuse(`Request budget exhausted: ${this.limits.requests} requests without progress`, "budget");
      }
    }
    const chiefLineage = Boolean(req.requester.chief) || lineage.some(a => a.requester.chief === true);
    const { level, source } = this.level({ own: req.levels.own, chief: req.levels.chief, origin: (root ?? req).origin.kind, chiefLineage,
      driverKind: req.driverKind });
    const node: Assignment = {
      id: randomUUID(), rootId: parent ? parent.rootId : "", ...(parent ? { parentId: parent.id } : {}), depth: parent ? parent.depth + 1 : 0,
      origin: root ? root.origin : req.origin, requester: req.requester, assignee: target, mode,
      reply, brief, ...(req.doneWhen ? { doneWhen: req.doneWhen } : {}),
      status: "queued", level, levelSource: source, executions: 0, restarts: 0, createdAt: now, lastActivityAt: now, result: "",
      rework: Boolean(req.rework), ...(req.approved !== undefined ? { approved: req.approved } : {}),
      ...(req.batchKey !== undefined ? { batchKey: req.batchKey } : {}), ...(req.fanOut !== undefined ? { fanOut: req.fanOut } : {}), version: 1,
    };
    if (!parent) { node.rootId = node.id; node.budgets = { since: now, requests: 0, executions: 0, wakes: 0 }; }
    const problem = this.safe("validate", () => this.runner.validate(node, parent));
    if (this.lastThrew) return refuse("The host could not validate the request now");
    if (problem) return refuse(problem);
    this.store.transaction(() => {
      this.store.insert(node, { kind: "enqueued", at: now, detail: "queued" });
      if (root?.budgets && !sameCall) { root.budgets.requests += 1; this.store.update(root); }
    });
    this.touch(node, ...root ? [root] : []);
    return { ok: true, assignment: node, duplicate: false };
  }

  /** How soon the next tick() matters: "busy" while work may move without a call in here (a turn, a queued or resumable
   * assignment, a report to send); "parked" while live assignments only wait on a person, a teammate or a time limit. */
  pace(): "busy" | "parked" | "idle" {
    if (!this.opened) this.open();
    if (this.reportDue.size > 0) return "busy";
    const live = this.store.all({ nonTerminal: true });
    if (live.some(n => n.status === "resume" || ((n.status === "queued" || n.status === "running") && !this.away(n)))) return "busy";
    if ([...this.turns.keys()].some(id => !live.some(n => n.id === id))) return "busy";
    return live.length > 0 ? "parked" : "idle";
  }

  /** Never overlaps itself; does nothing after close(). */
  tick(): void {
    if (!this.opened) this.open();
    if (this.closing || this.ticking) return;
    this.ticking = true;
    try {
      this.withBatch(() => this.tickBody());
    } finally {
      this.ticking = false;
    }
  }

  /** When each node was last seen held for a place that could not be reached, queued for it or running there, or first
   * seen with that place back: no window counts time up to then. */
  private readonly heldAway = new Map<string, number>();
  /** The nodes whose place was away when last asked. */
  private readonly awayNow = new Set<string>();

  private away(n: Assignment): boolean {
    if ((n.status !== "queued" && n.status !== "running") || this.runner.away === undefined) return false;
    if (this.safe("away", () => this.runner.away!(n)) !== true) {
      // The place is back: its windows start when that is first seen, not when it was last seen away. However long this
      // look took to come (a slow disk, a busy host), the node is not expired by the look that finds its place again.
      if (this.awayNow.delete(n.id)) this.heldAway.set(n.id, this.clock.now());
      return false;
    }
    this.heldAway.set(n.id, this.clock.now());
    this.awayNow.add(n.id);
    return true;
  }

  private tickBody(): void {
    // First: settle any result the store refused earlier, before the windows below read it as stalled.
    this.retrySettlements();
    const now = this.clock.now();
    const mono = this.clock.monotonic();
    const live = this.store.all({ nonTerminal: true });
    if (this.heldAway.size > 0) { const ids = new Set(live.map(n => n.id)); for (const id of this.heldAway.keys()) if (!ids.has(id)) { this.heldAway.delete(id); this.awayNow.delete(id); } }
    // Deepest first, so each node fails with its own reason.
    for (const snapshot of [...live].sort((a, b) => b.depth - a.depth)) {
      const n = this.store.get(snapshot.id);
      if (!n || isTerminal(n)) continue;
      if (n.status === "queued" && !n.continuation && !this.away(n) && now - Math.max(this.since(n.lastActivityAt), this.heldAway.get(n.id) ?? 0) > this.limits.queueMs) {
        this.cancelTree(n, n.executions > 0 ? "not resumed" : "never started", "failed", "expired");
      } else if (n.status === "needs_input" && this.inputExpires(n)) {
        this.chaseParked(n, now);
      } else if (n.status === "running") {
        const turn = this.turns.get(n.id);
        if (turn && this.away(n)) turn.activeAt = mono;
        else if (turn && mono - turn.activeAt > this.limits.turnStallMs) {
          this.cancelTree(n, `no activity for ${duration(this.limits.turnStallMs)}`, "failed", "stalled");
        }
      }
    }
    // Access is rechecked every tick, not only at dispatch, so no result crosses a boundary that closed under it.
    for (const snapshot of [...live].sort((a, b) => b.depth - a.depth)) {
      const n = this.store.get(snapshot.id);
      if (!n || isTerminal(n)) continue;
      const parent = n.parentId ? this.store.get(n.parentId) : undefined;
      const problem = this.safe("validate", () => this.runner.validate(n, parent));
      if (this.lastThrew || !problem) continue;
      this.cancelTree(n, problem, "failed", "refused");
    }
    for (const rootId of new Set(live.map(n => n.rootId))) {
      const root = this.store.get(rootId);
      if (!root || isTerminal(root)) continue;
      const anchor = Math.max(this.since(root.lastActivityAt), this.rootActivity.get(rootId) ?? 0);
      if (now - anchor <= this.limits.stallMs) continue;
      const tree = this.store.all({ rootId });
      if (tree.some(n => n.status === "needs_input" || (n.status === "queued" && (n.continuation !== undefined || this.away(n))) || (n.status === "running" && this.away(n))) || tree.some(n => this.pendingSettlements.has(n.id))) continue;
      if (now - Math.max(anchor, ...tree.map(n => this.heldAway.get(n.id) ?? 0)) <= this.limits.stallMs) continue;
      this.store.update(root, { kind: "stalled", at: now, detail: `no progress for ${duration(now - anchor)}` });
      this.cancelTree(root, `no progress for ${duration(this.limits.stallMs)}`, "failed", "stalled");
    }
    for (const id of Array.from(this.reportDue)) {
      const n = this.store.get(id);
      if (!n || !isTerminal(n)) { this.reportDue.delete(id); continue; }
      this.report(n, false);
    }
    for (const snapshot of live) {
      if (snapshot.status !== "waiting") continue;
      const n = this.store.get(snapshot.id);
      if (!n || n.status !== "waiting") continue;
      const due = this.resumeReason(n);
      if (!due) continue;
      if (due === "settled" && this.progressiveReview(n)
        && this.reportsToReview(n, awaited(this.store.children(n.id))).length === 0
        && Object.keys(n.reviewFailures ?? {}).some(id => !n.reviewedReports?.includes(id))) {
        this.settle(n, "failed", "provider_error", "A teammate finished, but its result could not be reviewed.");
      } else if (due === "settled" && !n.parentId && (n.reply === "poll" || this.nothingToAnswer(n))) {
        this.settle(n, "completed", "done");
      } else {
        n.status = "resume";
        this.store.update(n, { kind: "resume_due", at: now, detail: due === "asked" ? "resume: a teammate asks" : due === "review" ? "resume: independent result ready" : "resume" });
        this.touch(n);
      }
    }
    this.dispatchDue();
  }

  private dispatchDue(): void {
    const live = this.store.all({ nonTerminal: true });
    const busyThreads = new Set(live.filter(n => n.status === "running").map(n => n.assignee.destination.threadId));
    for (const snapshot of live) {
      if (snapshot.status !== "queued" && snapshot.status !== "resume") continue;
      const n = this.store.get(snapshot.id);
      if (!n || (n.status !== "queued" && n.status !== "resume")) continue;
      if (n.status === "resume" && n.restart !== "rerun" && !this.resumeReason(n)) {
        n.status = "waiting";
        this.store.update(n, { kind: "waiting", at: this.clock.now(), detail: "waiting: nothing left to resume for" });
        this.touch(n);
        continue;
      }
      const thread = n.assignee.destination.threadId;
      if (n.restart === "rerun" && this.store.hasOtherRootInThreadSince(thread, this.bootAt, n.rootId)) {
        this.cancelTree(n, RERUN_SUPERSEDED, "failed", "interrupted");
        continue;
      }
      // Same-conversation turns never overlap; same-room speakers take turns.
      if (busyThreads.has(thread)) { this.heldBehindTurn(n, "an earlier turn in its conversation is running"); continue; }
      const parent = n.parentId ? this.store.get(n.parentId) : undefined;
      const group = n.assignee.destination.groupId;
      if (parent?.status === "running" && group !== undefined && parent.assignee.destination.groupId === group) { this.heldBehindTurn(n, "its requester's turn in the room is running"); continue; }
      const rerun = n.restart === "rerun";
      if (rerun && this.clock.monotonic() < this.nextRerunAt) { this.held(n.id, RERUN_HELD); busyThreads.add(thread); continue; }
      const resumed = n.status === "resume";
      const root = n.parentId ? this.store.get(n.rootId) : n;
      // The root's own resume is let through: it wraps up what came back, and can start nothing more.
      if (unattendedRoot(root) && !(resumed && root?.id === n.id) && root?.budgets && (root.budgets.total ?? 0) + 1 > this.limits.totalExecutions) {
        this.cancelTree(root, `${this.limits.totalExecutions} turns in all, the most one request may take`, "failed", "budget");
        continue;
      }
      if (!resumed) {
        if (root?.budgets && root.budgets.executions + 1 > this.limits.executions) {
          this.cancelTree(n, `${this.limits.executions} turns without progress`, "failed", "budget");
          continue;
        }
      }
      const problem = this.safe("validate", () => this.runner.validate(n, parent));
      if (this.lastThrew) continue;
      if (problem) { this.cancelTree(n, problem, "failed", "refused"); continue; }
      const can = this.safe("canStart", () => this.runner.canStart(n));
      if (can !== true) {
        if (typeof can === "string") this.held(n.id, can);
        continue;
      }
      if (!this.dispatch(n, parent, resumed)) continue;
      busyThreads.add(thread);
      if (rerun && ++this.rerunsStarted >= RERUN_BURST) this.nextRerunAt = this.clock.monotonic() + this.rerunGapMs;
    }
  }

  private dispatch(n: Assignment, parent: Assignment | undefined, resumed: boolean): boolean {
    const now = this.clock.now();
    const root = n.parentId ? this.store.get(n.rootId) : n;
    if (!root) { this.log(`dispatch(${n.id}): root ${n.rootId} is missing`); return false; }
    let input: RunInput;
    let delivered: string[];
    let carrying: string[];
    let carried: Set<string>;
    let interruption: boolean;
    let review: ReviewAttempt | undefined;
    try {
      const children = this.store.children(n.id);
      const work = awaited(children);
      const continuedReview = this.progressiveReview(n) ? n.reviewAttempt : undefined;
      const settled = this.progressiveReview(n)
        ? continuedReview ? work.filter(c => continuedReview.reports.includes(c.id) && isTerminal(c)) : resumed ? this.reportsToReview(n, work) : []
        : work.filter(isTerminal);
      review = continuedReview ?? (this.progressiveReview(n) && resumed && settled.length
        ? { reports: settled.map(child => child.id), sideEffects: false, withholdResult: false }
        : undefined);
      const partialReview = (resumed && this.progressiveReview(n) || continuedReview !== undefined)
        && work.some(c => !n.reviewedReports?.includes(c.id) && !settled.some(report => report.id === c.id));
      const ids = new Set(children.map(c => c.id));
      const inbox = this.store.inbox({ threadId: n.assignee.destination.threadId }, true).filter(i => ids.has(i.assignmentId));
      const fresh = new Set(inbox.filter(i => i.kind === "needs_input").map(i => i.assignmentId));
      const again = new Set(n.restart === "rerun" ? n.carrying : undefined);
      const asked = awaited(children).filter(c => asking(c) && (fresh.has(c.id) || again.has(c.id)));
      interruption = resumed && n.restart !== "rerun" && asked.length > 0;
      const names = this.names(n, parent);
      const turn: RunInput["turn"] = resumed ? "resume" : n.restart === "rerun" ? "rerun" : n.answer !== undefined ? "answered"
        : n.continuation ? "continued" : "first";
      input = {
        turn,
        resumed: turn !== "first",
        restartNote: interruption ? "" : restartNote(n, children, child => this.names(child, n).assignee),
        envelope: composeEnvelope(n, names, parent),
        ...(n.answer !== undefined ? { answer: n.answer } : {}),
        ...(n.continuation ? { continuation: { note: n.continuation.note, ...(n.continuation.handoffPath ? { handoffPath: n.continuation.handoffPath } : {}) } } : {}),
        ...(settled.length ? { settled } : {}),
        ...(partialReview ? { partialReview: true } : {}),
        ...(continuedReview ? { reviewContinuation: { withholdResult: continuedReview.withholdResult } } : {}),
        ...(asked.length ? { asked } : {}),
        level: n.level, mode: n.mode,
      };
      delivered = inbox.map(i => i.id);
      carrying = asked.map(c => c.id);
      carried = new Set(settled.map(c => c.id));
    } catch (error) {
      this.log(`dispatch(${n.id}) could not compose the turn: ${String(error)}`);
      return false;
    }
    n.status = "running"; n.startedAt = now; n.executions += 1; n.lastActivityAt = now;
    delete n.continuation; delete n.cards;
    if (review) n.reviewAttempt = review; else delete n.reviewAttempt;
    if (carrying.length) n.carrying = carrying; else delete n.carrying;
    if (root.id !== n.id) root.lastActivityAt = now;
    if (root.budgets) { root.budgets.executions += 1; root.budgets.total = (root.budgets.total ?? 0) + 1; }
    try {
      this.store.transaction(() => {
        this.store.update(n, { kind: "admitted", at: now, detail: "admitted" });
        this.store.update(n, { kind: "started", at: now, detail: `running: turn ${n.executions}${resumed ? " (resume)" : ""}, level ${n.level}` });
        if (root.id !== n.id) this.store.update(root);
        this.store.markDelivered(delivered, now);
      });
    } catch (error) {
      this.log(`dispatch(${n.id}) not written, nothing started: ${String(error)}`);
      return false;
    }
    this.heldFor.delete(n.id);
    this.touch(n, root);
    const controller = new AbortController();
    const live: LiveTurn = { controller, rootId: root.id, activeAt: this.clock.monotonic(), interruption, carried, review };
    this.turns.set(n.id, live);
    this.rootActivity.set(root.id, now);
    let turn: Promise<RunResult>;
    try {
      turn = Promise.resolve(this.runner.run(n, input, controller.signal));
    } catch (error) {
      turn = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    void turn.then(
      result => this.turnEnded(n.id, live, result),
      error => {
        this.log(`run(${n.id}) threw: ${String(error)}`);
        this.turnEnded(n.id, live, { kind: "failed", outcome: "provider_error", text: clip(String(error), 1000), failure: { text: clip(String(error), 1000) } });
      },
    ).finally(() => { if (this.turns.get(n.id) === live) this.turns.delete(n.id); });
    return true;
  }

  /** Only the live handle's result settles the node: an ended, cancelled or stalled turn has no handle. */
  private turnEnded(id: string, live: LiveTurn, result: RunResult): void {
    let executions: number | undefined;
    try {
      if (this.turns.get(id) !== live) return;
      const n = this.store.get(id);
      if (!n || n.status !== "running") return;
      if (this.closing && result.kind === "failed") return;
      executions = n.executions;
      this.withBatch(() => this.finishTurn(n, result, live));
    } catch (error) {
      // The completed result exists only here: keep it and settle from it on a later tick, instead of
      // leaving the node running with no live turn and nothing left to settle it.
      if (executions !== undefined) this.pendingSettlements.set(id, { live, result, executions, attempts: 0 });
      this.log(`settling ${id} failed${executions !== undefined ? ", will retry" : ""}: ${String(error)}`);
    }
  }

  /** Settles a node from the result it ended with: the pending record is dropped only once the transition commits,
   * or the node is gone. While one is pending the node is exempt from the tree's inactivity expiry (tickBody). */
  private retrySettlements(): void {
    if (this.pendingSettlements.size === 0) return;
    for (const [id, pending] of this.pendingSettlements) {
      const n = this.store.get(id);
      // Only a still-running node may take the stored result: a node that left
      // running some other way (needs_input, cancelled tree) must not have a
      // stale settlement replayed onto it.
      // A node dispatched again since is running another turn: the stored result is not that turn's.
      if (!n || isTerminal(n) || n.status !== "running" || n.executions !== pending.executions) {
        this.pendingSettlements.delete(id);
        continue;
      }
      try {
        this.withBatch(() => this.finishTurn(n, pending.result, pending.live));
        this.pendingSettlements.delete(id);
      } catch (error) {
        pending.attempts += 1;
        const giveUp = pending.attempts >= SETTLE_RETRIES;
        if (giveUp) this.pendingSettlements.delete(id);
        this.log(`settling ${id} failed again, ${giveUp ? `giving up after ${SETTLE_RETRIES} retries` : "still pending"}: ${String(error)}`);
      }
    }
  }

  /** `live`: the handle of the dispatched turn ending; a host turn begun with begin() has none. A question this turn
   * carried for its requester to decide, and left unanswered, goes on with its default. */
  private finishTurn(n: Assignment, result: RunResult, live?: LiveTurn): void {
    const carried = n.carrying ?? [];
    this.settleTurn(n, result, live);
    this.decideCarried(carried);
  }

  private settleTurn(n: Assignment, result: RunResult, live?: LiveTurn): void {
    const now = this.clock.now();
    if (!live?.interruption) delete n.restart;
    delete n.answer; delete n.answeredBy; delete n.carrying;
    // Access is rechecked as the turn ends: a reply that lands after the route closed is never retained.
    const parentRow = n.parentId ? this.store.get(n.parentId) : undefined;
    const problem = this.safe("validate", () => this.runner.validate(n, parentRow));
    if (!this.lastThrew && problem) { this.settle(n, "failed", "refused", problem); return; }
    if (result.evidence) n.evidence = result.evidence;
    const root = n.parentId ? this.store.get(n.rootId) : n;
    const review = n.reviewAttempt ?? live?.review;
    const handoffs = review ? childrenSince(this.store, n) : [];
    const sideEffects = review !== undefined && (review.sideEffects || handoffs.length > 0
      || result.evidence?.supervisorRelay !== undefined || (result.evidence?.outward?.length ?? 0) > 0 || this.outwardOf(n).length > 0);
    if (review && (result.kind === "continue" || result.kind === "needs_input")) {
      n.reviewAttempt = { ...review, sideEffects, withholdResult: review.withholdResult
        || handoffs.some(child => child.reply !== "none") || result.evidence?.supervisorRelay === "rework" };
    } else delete n.reviewAttempt;
    if (result.kind === "continue") {
      // The count comes from events because dispatch deletes n.continuation.
      n.result = review ? "" : clip(result.text, RESULT_MAX);
      n.guard = nextGuard(n.guard, result.evidence);
      const stop = loopStop(n.guard, result.text);
      if (stop) {
        this.store.update(n, { kind: "stalled", at: now, detail: `no progress: ${stop.reason}` });
        this.settle(n, "failed", "stalled", stop.detail);
        return;
      }
      n.status = "queued"; n.lastActivityAt = now;
      n.continuation = { note: result.note, ...(result.handoffPath ? { handoffPath: result.handoffPath } : {}), count: continuations(this.store, n.id) + 1 };
      if (root && root.id !== n.id) root.lastActivityAt = now;
      this.store.transaction(() => {
        this.store.update(n, { kind: "continued", at: now, detail: `queued: ${clip(result.note, DETAIL_MAX)}` });
        if (root && root.id !== n.id) this.store.update(root);
      });
      this.touch(n, ...root && root.id !== n.id ? [root] : []);
      return;
    }
    delete n.guard;
    if (result.kind === "needs_input") {
      n.status = "needs_input"; n.question = clip(result.question, BRIEF_MAX); n.lastActivityAt = now; delete n.remindedAt;
      if (result.cards?.length) n.cards = result.cards; else delete n.cards;
      const choice = result.decide?.default?.trim();
      if (result.decide && n.parentId && !n.cards) n.decide = choice ? { default: clip(choice, BRIEF_MAX) } : {}; else delete n.decide;
      this.store.update(n, { kind: "parked", at: now, detail: `needs_input${n.decide ? " (its requester decides)" : ""}: ${clip(result.question, DETAIL_MAX)}` });
      this.touch(n);
      this.safe("park", () => this.runner.park(n, n.question ?? ""));
      if (n.decide && !this.decidable(n)) { this.decideDefault(n); return; }
      if (n.parentId && this.wake(n, "needs_input") && root && !isTerminal(root)) {
        this.cancelTree(root, `${this.limits.wakes} wakes without progress`, "failed", "budget");
      }
      return;
    }
    n.result = clip(result.text, RESULT_MAX);
    if (result.kind === "completed" && result.statusOnly) n.statusOnly = true;
    const kids = awaited(this.store.children(n.id));
    const progressive = this.progressiveReview(n);
    if (progressive && review && live) {
      if (result.kind === "completed" && live.carried.size) {
        n.reviewedReports = [...new Set([...(n.reviewedReports ?? []), ...live.carried])];
      } else if (result.kind === "failed") {
        const failed = { ...n.reviewFailures };
        for (const id of review.reports) failed[id] = sideEffects ? MAX_REVIEW_ATTEMPTS : Math.min(MAX_REVIEW_ATTEMPTS, (failed[id] ?? 0) + 1);
        n.reviewFailures = failed;
      }
    }
    const unseen = progressive ? this.reportsToReview(n, kids).length > 0
      : live !== undefined && kids.some(c => isTerminal(c) && !live.carried.has(c.id));
    const unreviewedFailure = progressive && Object.keys(n.reviewFailures ?? {}).some(id => !n.reviewedReports?.includes(id));
    const outstanding = unseen || kids.some(c => !isTerminal(c)) || awaited(childrenSince(this.store, n)).length > 0;
    if (outstanding) {
      n.status = "waiting"; n.lastActivityAt = now;
      if (root && unattendedRoot(root)) root.lastActivityAt = now;
      else if (root) this.renew(root, now);
      this.store.transaction(() => {
        this.store.update(n, { kind: "waiting", at: now, detail: result.kind === "failed" ? `waiting: turn ${result.outcome}` : "waiting" });
        if (root && root.id !== n.id) this.store.update(root);
      });
      this.touch(n, ...root && root.id !== n.id ? [root] : []);
      return;
    }
    const ownTurn = !n.parentId;
    const fault = result.kind === "failed" && result.failure ? hostFaultOf(result.failure.text, result.failure.stopReason) : null;
    if (fault && retryCannotFix(fault)) n.fault = fault;
    if (result.kind === "failed" && result.failure?.usageLimit) n.usageLimit = result.failure.usageLimit;
    else delete n.usageLimit;
    if (unreviewedFailure) this.settle(n, "failed", "provider_error", "A teammate finished, but its result could not be reviewed.", ownTurn);
    else if (result.kind === "completed") this.settle(n, "completed", "done", undefined, ownTurn);
    else this.settle(n, "failed", result.outcome, undefined, ownTurn);
  }

  /** Held by a turn this tick already knows of: the host's words for it when it has any, as it may know more. */
  private heldBehindTurn(n: Assignment, otherwise: string): void {
    const can = this.safe("canStart", () => this.runner.canStart(n));
    this.held(n.id, typeof can === "string" ? can : otherwise);
  }

  /** Why this assignment is not moving now, recorded each time the reason changes. */
  held(id: string, why: string): void {
    const n = this.store.get(id);
    if (!n || isTerminal(n) || this.heldFor.get(id) === why) return;
    this.heldFor.set(id, why);
    this.store.update(n, { kind: "held", at: this.clock.now(), detail: clip(why, DETAIL_MAX) });
  }

  /** The host saw activity on this running turn: its stall window restarts, and lastActivityAt
   * catches up on the PROGRESS_WRITE_MS cadence so the stored row reads as live, not frozen at dispatch. */
  progress(id: string): void {
    const now = this.clock.now();
    const turn = this.turns.get(id);
    if (turn) {
      turn.activeAt = this.clock.monotonic();
      this.rootActivity.set(turn.rootId, now);
    }
    try {
      const n = this.store.get(id);
      if (!turn && n?.status === "running") this.rootActivity.set(n.rootId, now);
      if (!n || n.status !== "running" || now - n.lastActivityAt < PROGRESS_WRITE_MS) return;
      n.lastActivityAt = now;
      const root = n.rootId === n.id ? undefined : this.store.get(n.rootId);
      this.store.transaction(() => {
        this.store.update(n);
        if (root && !isTerminal(root) && now - root.lastActivityAt >= PROGRESS_WRITE_MS) {
          root.lastActivityAt = now;
          this.store.update(root);
        }
      });
    } catch (error) {
      // Bookkeeping only: a failed read or stamp never ends the turn or the caller that reported progress.
      this.log(`progress(${id}) failed: ${String(error)}`);
    }
  }

  /** A parked question is answered, by the person unless `by` says otherwise; the next turn carries it. */
  answer(id: string, text: string, by?: Answerer): boolean {
    const n = this.store.get(id);
    if (!n || n.status !== "needs_input") return false;
    const now = this.clock.now();
    // Mask secrets before an over-long answer is clipped, so the cut can never leave part of one that redaction no longer matches.
    n.answer = clip(text.length > BRIEF_MAX ? redactSecretsInText(text) : text, BRIEF_MAX); delete n.question; delete n.decide; n.status = "queued"; n.lastActivityAt = now;
    if (by) n.answeredBy = by; else delete n.answeredBy;
    const root = n.parentId ? this.store.get(n.rootId) : undefined;
    this.store.transaction(() => {
      this.store.update(n, { kind: "answered", at: now, detail: `queued: answered${by ? by.kind === "bot" ? ` by ${by.botId}` : " with its default" : ""}` });
      if (root && !isTerminal(root)) { root.lastActivityAt = now; this.store.update(root); }
    });
    this.touch(n, ...root ? [root] : []);
    return true;
  }

  /** A newer card replaced one this parked turn waits on: it waits on the newer one. */
  followCard(id: string, from: string, to: string): void {
    const n = this.store.get(id);
    if (!n || n.status !== "needs_input" || !n.cards?.includes(from)) return;
    n.cards = [...new Set(n.cards.map(card => card === from ? to : card))];
    this.store.update(n);
    this.touch(n);
  }

  /** Cancel this node and everything under it; abort running turns. A stop ends the node before what it handed on, so
   * each report under it already finds whose stop it was up the line. */
  cancel(id: string, reason = STOPPED_BY_USER, outcome: "stopped" | "failed" = "stopped"): void {
    const n = this.store.get(id);
    if (!n) return;
    this.withBatch(() => outcome === "failed" ? this.cancelTree(n, reason, "failed", "interrupted") : this.stopTree(n, reason));
  }

  /** The person stopped the requester's conversation, and stop means stop: everything it handed out ends with it, work
   * that never started and teammates mid-turn alike (and what they handed on), and nothing resumes the stopped
   * conversation. */
  stopRequester(owner: Owner, reason = STOPPED_BY_USER): void {
    this.withBatch(() => {
      for (const snapshot of this.store.all({ nonTerminal: true })) {
        if (!ownsConversation(snapshot, owner)) continue;
        const n = this.store.get(snapshot.id);
        if (!n || isTerminal(n)) continue;
        const children = this.store.children(n.id).filter(child => !isTerminal(child));
        // The request ends first, so the report of each piece of its work already finds whose stop it was up the line.
        this.settle(n, "cancelled", "stopped", reason);
        for (const child of children) {
          const unstarted = child.status === "queued" && (child.executions === 0 || child.restart === "rerun");
          this.stopTree(child, !unstarted ? STOPPED_WITH_REQUEST : child.restart === "rerun" ? STOPPED_BEFORE_RESUME : STOPPED_BEFORE_START);
        }
      }
    });
  }

  status(id: string): StatusView | undefined {
    const assignment = this.store.get(id);
    if (!assignment) return undefined;
    const children = this.store.children(id);
    const about = new Set([id, ...children.map(c => c.id)]);
    const lanes = new Map([assignment, ...children].map(a => [JSON.stringify(wakeOwner(a)), wakeOwner(a)]));
    const inbox = new Map<string, InboxItem>();
    for (const lane of lanes.values()) {
      for (const item of this.store.inbox(lane)) if (about.has(item.assignmentId)) inbox.set(item.id, item);
    }
    return { assignment, children, inbox: [...inbox.values()].sort((a, b) => a.createdAt - b.createdAt) };
  }

  /** Non-terminal work this owner's nodes are waiting on. */
  outstanding(owner: Owner): Assignment[] {
    const live = this.store.all({ nonTerminal: true });
    if (owner.threadId === undefined && owner.runId !== undefined) return live.filter(n => ownsConversation(n, owner));
    const mine = new Set(live.filter(n => ownsConversation(n, owner)).map(n => n.id));
    return live.filter(n => n.parentId !== undefined && mine.has(n.parentId) && n.reply !== "none");
  }

  liveEdges(): LiveEdge[] {
    const edges: LiveEdge[] = [];
    for (const n of this.store.all({ nonTerminal: true })) {
      if (!n.parentId) continue;
      const parent = this.store.get(n.parentId);
      if (!parent || parent.assignee.botId === n.assignee.botId) continue;
      const state: LiveEdge["state"] = n.status === "resume" ? "waiting" : n.status as LiveEdge["state"];
      edges.push({ sourceBotId: parent.assignee.botId, targetBotId: n.assignee.botId, state, threadId: n.assignee.destination.threadId,
        ...(n.assignee.destination.groupId ? { groupId: n.assignee.destination.groupId } : {}) });
    }
    return edges;
  }

  /** Undelivered inbox items for this owner, marked delivered now. */
  poll(owner: Owner): { items: InboxItem[]; assignments: Assignment[] } {
    const now = this.clock.now();
    const items = this.store.inbox(owner, true);
    this.store.markDelivered(items.map(i => i.id), now);
    for (const item of items) item.deliveredAt = now;
    const assignments = items.flatMap(i => { const a = this.store.get(i.assignmentId); return a ? [a] : []; });
    return { items, assignments };
  }

  /** Shutdown began: dispatch nothing more; running turns are left for the
   * next open() to find cut. */
  close(): void {
    this.closing = true;
  }

  private cancelTree(n: Assignment, reason: string, status: "failed" | "cancelled", outcome: Outcome): void {
    for (const child of this.store.children(n.id)) {
      if (isTerminal(child)) continue;
      const fresh = this.store.get(child.id);
      if (fresh && !isTerminal(fresh)) this.cancelTree(fresh, STOPPED_WITH_REQUEST, status, outcome);
    }
    const fresh = this.store.get(n.id);
    if (fresh && !isTerminal(fresh)) this.settle(fresh, status, outcome, reason);
  }

  /** Stops `n`, then what it handed on, each down the line after the request it went down with. */
  private stopTree(n: Assignment, reason: string): void {
    const fresh = this.store.get(n.id);
    if (!fresh || isTerminal(fresh)) return;
    const children = this.store.children(n.id).filter(child => !isTerminal(child));
    this.settle(fresh, "cancelled", "stopped", reason);
    for (const child of children) this.stopTree(child, STOPPED_WITH_REQUEST);
  }

  private settle(n: Assignment, status: TerminalStatus, outcome: Outcome, detail?: string, ownTurn = false): void {
    delete n.reviewAttempt;
    if (isTerminal(n)) return;
    const now = this.clock.now();
    n.status = status; n.outcome = outcome; n.finishedAt = now; n.lastActivityAt = now;
    if (detail !== undefined) n.outcomeDetail = clip(detail, DETAIL_MAX); else delete n.outcomeDetail;
    if (status !== "completed" && detail !== undefined && n.result === "") n.result = clip(detail, RESULT_MAX);
    if (outcome === "refused" && detail !== undefined) { n.result = clip(detail, RESULT_MAX); delete n.evidence; }
    if (outcome === "budget" && detail !== undefined && detail !== STOPPED_WITH_REQUEST) n.result = clip(detail, RESULT_MAX);
    delete n.question; delete n.decide; delete n.answer; delete n.answeredBy; delete n.restart; delete n.carrying;
    const kind: EventKind = status === "cancelled" ? "cancelled" : outcome === "refused" ? "refused" : "settled";
    const root = n.parentId ? this.store.get(n.rootId) : n;
    this.store.transaction(() => {
      this.store.update(n, { kind, at: now, detail: `${status}: ${outcome}${detail ? ` — ${clip(detail, DETAIL_MAX)}` : ""}` });
      if (root && root.id !== n.id && !isTerminal(root)) {
        if (status === "completed" || !unattendedRoot(root)) this.renew(root, now);
        else {
          root.lastActivityAt = now;
          if (status === "failed" && outcome !== "budget" && outcome !== "stopped" && detail !== STOPPED_WITH_REQUEST && root.budgets) root.budgets.failed = (root.budgets.failed ?? 0) + 1;
        }
        this.store.update(root);
      }
    });
    this.turns.get(n.id)?.controller.abort();
    this.turns.delete(n.id);
    this.heldFor.delete(n.id);
    if (root?.id === n.id) this.rootActivity.delete(n.id);
    this.touch(n, ...root && root.id !== n.id ? [root] : []);
    this.report(n, ownTurn);
    const failed = root && root.id !== n.id ? this.store.get(root.id)?.budgets?.failed ?? 0 : 0;
    if (failed >= this.limits.failedInARow) {
      const last = n.outcomeDetail ?? n.result;
      this.cancelTree(this.store.get(root!.id)!, `${failed} hand-offs in a row failed, so this request was stopped${last ? `. The last one: ${clip(last, DETAIL_MAX / 2)}` : ""}`, "failed", "budget");
    }
  }

  private report(n: Assignment, ownTurn: boolean): void {
    if (n.reportedAt !== undefined) return;
    const now = this.clock.now();
    const parent = n.parentId ? this.store.get(n.parentId) : undefined;
    if (!ownTurn) {
      this.safe("report", () => this.runner.report(n, parent));
      if (this.lastThrew) { this.reportDue.add(n.id); return; }
    }
    n.reportedAt = now;
    this.store.update(n, { kind: "reported", at: now, detail: ownTurn ? "own turn" : "reported" });
    this.reportDue.delete(n.id);
    this.touch(n);
    if (n.parentId) this.wake(n, n.outcome === "stalled" ? "stalled" : "settled");
  }

  private wake(n: Assignment, kind: InboxKind): boolean {
    if (n.reply === "none") return false;
    const now = this.clock.now();
    const owner = wakeOwner(n);
    const item: InboxItem = { id: randomUUID(), assignmentId: n.id, kind, createdAt: now };
    if (owner.botId !== undefined) item.ownerBotId = owner.botId;
    if (owner.threadId !== undefined) item.ownerThreadId = owner.threadId;
    if (owner.runId !== undefined) item.ownerRunId = owner.runId;
    const root = n.parentId ? this.store.get(n.rootId) : n;
    let over = false;
    this.store.transaction(() => {
      this.store.addInbox(item);
      if (root?.budgets) {
        root.budgets.wakes += 1;
        over = root.budgets.wakes > this.limits.wakes;
        if (root.id !== n.id) this.store.update(root, over ? { kind: "budget", at: now, detail: `wakes: ${root.budgets.wakes}` } : undefined);
      }
      this.store.update(n, { kind: "woken", at: now, detail: kind });
      if (over && root?.id === n.id) this.store.update(n, { kind: "budget", at: now, detail: `wakes: ${n.budgets?.wakes ?? 0}` });
    });
    this.touch(n, ...root && root.id !== n.id ? [root] : []);
    return over;
  }

  private renew(root: Assignment, now: number): void {
    root.lastActivityAt = now;
    if (root.budgets) root.budgets = { since: now, requests: 0, executions: 0, wakes: 0, ...(root.budgets.total === undefined ? {} : { total: root.budgets.total }) };
  }

  private since(at: number): number {
    return Math.max(at, this.bootAt);
  }

  /** Each needs_input inbox item resumes its waiting requester at most once: dispatch marks it delivered in the
   * same transaction that starts the turn, and a delivered item never counts again, across restarts too. */
  /** A root's teammates only said "noted": a turn would read that and do nothing, and no assignment above it waits on its answer.
   * A routine's run and an outside runtime always take their turn: their last words are what they report. */
  private nothingToAnswer(n: Assignment): boolean {
    if (n.requester.kind !== "person" && n.requester.kind !== "bot_turn") return false;
    if (this.progressiveReview(n)) {
      const unreviewed = awaited(this.store.children(n.id)).filter(c => !n.reviewedReports?.includes(c.id));
      return unreviewed.every(c => c.status === "completed" && c.statusOnly === true);
    }
    const news = settledSince(this.store, n);
    return news.length > 0 && news.every(c => c.status === "completed" && c.statusOnly === true);
  }

  private progressiveReview(n: Assignment): boolean {
    return n.supervisorMode === true && n.parentId === undefined && n.assignee.destination.groupId === undefined
      && n.origin.kind === "person" && n.requester.kind === "person" && n.requester.chief === true && n.reply === "resume";
  }

  private reportsToReview(n: Assignment, kids: readonly Assignment[]): Assignment[] {
    const reviewed = new Set(n.reviewedReports);
    const unfinishedBatches = new Set(kids.filter(c => c.fanOut && (!isTerminal(c) || c.reportedAt === undefined)).map(c => c.fanOut));
    const ready = kids.filter(c => isTerminal(c) && c.reportedAt !== undefined && !reviewed.has(c.id)
      && (n.reviewFailures?.[c.id] ?? 0) < MAX_REVIEW_ATTEMPTS
      && (!c.fanOut || !unfinishedBatches.has(c.fanOut)));
    const first = ready[0];
    if (!first) return [];
    return first.fanOut ? ready.filter(c => c.fanOut === first.fanOut) : [first];
  }

  private resumeReason(n: Assignment): "settled" | "review" | "asked" | undefined {
    const kids = awaited(this.store.children(n.id));
    if (kids.length === 0) return undefined;
    if (kids.every(c => isTerminal(c) && c.reportedAt !== undefined)) return "settled";
    if (!n.parentId && n.reply === "poll") return undefined;
    if (this.progressiveReview(n) && this.reportsToReview(n, kids).length > 0) return "review";
    const parked = new Set(kids.filter(asking).map(c => c.id));
    if (parked.size === 0) return undefined;
    const items = this.store.inbox({ threadId: n.assignee.destination.threadId }, true);
    return items.some(i => i.kind === "needs_input" && parked.has(i.assignmentId)) ? "asked" : undefined;
  }

  private inputExpires(n: Assignment): boolean {
    return Number.isFinite(this.limits.inputWaitMs) && n.parentId !== undefined;
  }

  /** One reminder, then expiry. Not on this.since(): a window every boot reopened would never close on a host that restarts. A
   * question its requester decides asks the person nothing, so it gets no reminder. */
  private chaseParked(n: Assignment, now: number): void {
    const { inputWaitMs, inputRemindMs } = this.limits;
    const closesAt = n.lastActivityAt + inputWaitMs;
    if (n.remindedAt === undefined && Number.isFinite(inputRemindMs) && !n.decide) {
      if (now - n.lastActivityAt <= inputRemindMs) return;
      n.remindedAt = now;
      this.store.update(n, { kind: "reminded", at: now, detail: "waiting on the person" });
      this.touch(n);
      this.safe("remind", () => this.runner.remind?.(n, Math.max(closesAt, now + inputWaitMs - inputRemindMs)));
      return;
    }
    const notBefore = n.remindedAt === undefined ? closesAt : Math.max(closesAt, n.remindedAt + inputWaitMs - inputRemindMs);
    if (now > notBefore) this.cancelTree(n, "the person did not answer", "failed", "expired");
  }

  /** Whether its requester takes a turn for its question: a one-way notice's never does, nor a `poll` root. */
  private decidable(n: Assignment): boolean {
    const parent = n.parentId ? this.store.get(n.parentId) : undefined;
    return n.reply !== "none" && parent !== undefined && !isTerminal(parent) && !(!parent.parentId && parent.reply === "poll");
  }

  private decideDefault(n: Assignment): void {
    if (n.status === "needs_input" && n.decide) this.answer(n.id, n.decide.default ?? "", { kind: "default" });
  }

  private decideCarried(ids: readonly string[]): void {
    for (const id of ids) {
      const child = this.store.get(id);
      if (child) this.decideDefault(child);
    }
  }

  private outwardOf(n: Assignment): string[] {
    const port = this.runner.outward;
    if (!port) return [];
    const labels = this.safe("outward", () => port.call(this.runner, n));
    return Array.isArray(labels) ? labels.filter(label => typeof label === "string" && label.trim() !== "") : [];
  }

  private names(n: Assignment, parent: Assignment | undefined): EnvelopeNames {
    const names = this.safe("names", () => this.runner.names(n, parent));
    return names ?? { requester: n.requester.botId ?? n.requester.kind, assignee: n.assignee.botId };
  }

  private safe<T>(what: string, fn: () => T): T | undefined {
    this.lastThrew = false;
    try {
      return fn();
    } catch (error) {
      this.lastThrew = true;
      this.log(`${what} threw: ${String(error)}`);
      return undefined;
    }
  }

  private withBatch<T>(fn: () => T): T {
    if (this.batch) return fn();
    this.batch = new Map();
    try {
      return fn();
    } finally {
      const rows = [...this.batch.values()];
      this.batch = null;
      if (rows.length) this.safe("changed", () => this.runner.changed(rows));
    }
  }

  private touch(...rows: Assignment[]): void {
    if (this.batch) { for (const row of rows) this.batch.set(row.id, row); return; }
    this.safe("changed", () => this.runner.changed(rows));
  }
}
