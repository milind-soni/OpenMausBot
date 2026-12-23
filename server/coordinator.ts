import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { RuntimeCoordinator } from "./runtime-coordinator.ts";
import type { WorkOrigin } from "./peer-provenance.ts";
import type { LegacyThreadResolver } from "./runtime/import-legacy.ts";
import type { Answerer, Assignment, EnvelopeNames, Level, Limits, Mode, Origin, Outcome, Owner, Reply, Requester, StatusView, TurnEvidence, UsageLimitStop } from "./runtime/types.ts";
import type { ModelSelection } from "../shared/wire.ts";
import type { PassedFile } from "./host/handoff-files.ts";
import type { NewThreadLevel } from "./task-record.ts";

/** One coordinate_bots call, as the internal route hands it to the server. */
export type CoordinateBotsCall = {
  groupId?: string;
  botIds: string[];
  message: string;
  reason?: string;
  rework: boolean;
  /** "standing" (the conversation's work thread with each teammate; while a turn runs there, another idle one or a new one,
   * unless work it still waits on is there), "new", or the id of a thread the caller opened on that teammate. */
  thread: string;
  reply: "resume" | "none";
  consult: boolean;
  inMyFolder?: boolean;
  doneWhen?: string;
  title?: string;
  projectId?: string;
  /** The assignment whose question the message answers, instead of new work. */
  answers?: string;
  /** Files that travel with the work, already in the attachment store (server/host/handoff-files.ts). */
  files?: readonly PassedFile[];
  /** start_thread's report_back: the one target is the sender's own new thread, run on this model. */
  ownThread?: { modelSelection?: ModelSelection; approvalMode?: NewThreadLevel };
  /** coordinate_bots thread "new": the thread it opens is this one hand-off's, so it closes once the result is back. */
  oneShot?: true;
  /** start_thread helper: the own thread it opens stays folded under Helpers while it works and closes once its result is back. */
  helper?: true;
  /** post_to_thread: one message into this existing thread; wake starts a run there, else it waits for the next one. */
  post?: { deliveryId: string; wake: boolean };
};

export type { LegacyThreadResolver };

export type HandoffStatus = "source" | "queued" | "running" | "waiting" | "resume" | "completed" | "failed" | "cancelled";

export interface HandoffView {
  id: string;
  rootId: string;
  parentId?: string;
  groupId?: string;
  threadId: string;
  botId: string;
  key: string;
  text: string;
  createdAt: number;
  requestBatchKey?: string;
  /** Its reply only acknowledged (runtime/status-reply.ts). */
  statusOnly?: boolean;
  status: HandoffStatus;
  result: string;
  reported: boolean;
  executions: number;
  startedAt?: number;
  lastProgressAt?: number;
  kind: "work" | "assignment";
  origin?: WorkOrigin;
  restarts: number;
  recovering?: true;
  restart?: "rerun" | "cut" | "teammates";
  /** work: do it; consult: answer, act on nothing; notify: one-way. */
  mode: Mode;
  /** resume: the requester is woken; poll: it reads its inbox; none: nothing comes back. */
  reply: Reply;
  outcome?: Outcome;
  outcomeDetail?: string;
  question?: string;
  /** Parked on a question its requester answers, not the person (`Assignment.decide`). */
  decide?: { default?: string };
  /** The answer its next turn carries, and who gave it when the person did not. */
  answer?: string;
  answeredBy?: Answerer;
  /** While its turn runs: the teammates' questions that turn was resumed with. */
  carrying?: string[];
  cards?: string[];
  continuation?: { note: string; handoffPath?: string; count: number };
  goalRunId?: string;
  /** The original message of a direct person request, assigned by the host. */
  sourceMessageId?: string;
  /** RBAC role of the session that started this turn or its root handoff chain. */
  sessionRole?: string;
}

export interface BeginTurnRequest {
  id: string;
  address: RoomAddress;
  brief: string;
  level: Level;
  opener?: HandoffOpener;
  origin?: WorkOrigin;
  goalRunId?: string;
  /** The original message of a direct person request, assigned by the host. */
  sourceMessageId?: string;
  /** RBAC role of the session that started this turn. */
  sessionRole?: string;
}

/** `cap` continues the same node in place (a step cap, a seat it could not get); `cards` parks it on the person. */
export interface HostTurnResult {
  ok: boolean;
  text: string;
  question?: string | null;
  evidence?: TurnEvidence;
  cap?: { note: string; handoffPath?: string };
  cards?: { question: string; ids: string[] };
  /** The question it ends on stayed in one person's private chat: only that person can answer it. */
  privateQuestion?: boolean;
  /** An approval this turn asked for went unanswered: handed-off work a person started parks on this question. Never a grant. */
  approvalAsk?: string;
  /** The host's stall watchdog stopped the turn, including a room turn a stall ended during setup, before it had an
   * outcome: it failed as `stalled`, not as a provider error. */
  stalled?: boolean;
  cleanEngineExit?: boolean;
  /** A failed turn's cause in the system's own words and the engine's stop reason, apart from anything the bot said. */
  failure?: { text: string; stopReason?: string | null; usageLimit?: UsageLimitStop };
}

export interface HandoffOpener {
  requester: Requester;
  origin: Origin;
}

export interface HandoffOptions {
  mode?: Mode;
  reply?: Reply;
  thread?: "standing" | "new";
  rework?: boolean;
  requestBatchKey?: string;
  /** One call handing the same work to several teammates: it counts once against the request budget. */
  fanOut?: string;
  doneWhen?: string;
  /** The target is a new thread of the requester's own bot (start_thread with report_back). */
  ownThread?: boolean;
  /** RBAC role carried on this handoff node; defaults to parent's or root's persisted sessionRole. */
  sessionRole?: string;
}

export type RoomAddress = Pick<HandoffView, "groupId" | "threadId" | "botId">;

/** `note` is `text` without the brief, for a room whose transcript already has the words; `restartNote` already leads `text`. */
export interface ComposedTurn {
  text: string;
  note: string;
  restartNote: string;
  turn: "first" | "resume" | "rerun" | "answered" | "continued";
}

export interface LiveHandoffEdge {
  sourceBotId: string;
  targetBotId: string;
  state: "queued" | "running";
  threadId: string;
  groupId?: string;
}

/** Every method may throw; the runtime logs a throw and reads it as "not now". */
export interface CoordinatorHost {
  /** Recheck addresses and route permission immediately before every dispatch. */
  validate(node: HandoffView, parent?: HandoffView): string | undefined;
  busy(node: HandoffView): boolean;
  /** Why a busy node waits, in words for the record. */
  holdReason?(node: HandoffView): string;
  /** For a root this is the person's own conversation continuing: person-visible, never internal. */
  run(node: HandoffView, resumed: boolean, signal: AbortSignal, composed: ComposedTurn): Promise<HostTurnResult>;
  report(child: HandoffView, parent?: HandoffView): void;
  changed(groupIds: ReadonlySet<string>, directThreadIds: ReadonlySet<string>): void;
  names(node: HandoffView, parent?: HandoffView): EnvelopeNames;
  /** `restored` shows the question again only if the first showing never happened; a root parked on its own cards shows nothing more. */
  park(node: HandoffView, question: string, restored?: boolean): void;
  /** Below Full access the bot that handed this work on answers a question its delegate asks at `level` when it could have
   * decided it itself: its own level is at least `level`, it may reach that thread, it is not the asker, it can take a
   * turn for this one, and it has not answered this work once already. Security: only `question` as the turn asked it
   * with an ask tool whose request reads as one plain question (its type known from the request, not its words); a typed
   * question of unknown type is the person's. Absent, false or a throw: the person. */
  answersDelegates?(node: HandoffView, requester: HandoffView, level: Level, question: string): boolean;
  /** Handed-off work has waited a day on the person; it closes at `closesAt` if nobody answers. Called once for each wait. */
  remind?(node: HandoffView, closesAt: number): void;
  /** `node` resumes after `child`, handed off by it, was refused by its AI's usage limit: whether `node`'s conversation is
   * woken by itself once that limit resets, settled once that is set up or not. */
  usageLimited?(node: HandoffView, child: HandoffView, limit: UsageLimitStop): Promise<boolean>;
  /** The level the target thread will really run with, so the envelope states the truth, and, when that came down a Chief's
   * chain, the Chief conversation's level. A Chief's level flows into a room with the hand-off, never onto the shared thread,
   * so it resolves from `source`, the requester's node, whose parents lead up the chain. */
  levelOf(target: RoomAddress, source?: HandoffView): { level: Level; chief?: Level; driverKind?: string };
  chiefOf(address: RoomAddress): boolean;
  /** What the cut turn already did outward (sent, posted, paid): a turn that acted outward is not run again. */
  outward?(node: HandoffView): string[];
  /** The node's bot lives in a place that cannot be reached now: its queued work waits without a clock (runtime `away`). */
  away?(node: HandoffView): boolean;
  /** Whether `joiner`'s requester may read the answer `first` gives its own (the same people see both conversations),
   * so the same request from two teammates is answered once. Absent: never. */
  shareAnswer?(first: HandoffView, joiner: HandoffView): boolean;
  /** `node` waits for `first`'s answer instead of running its own turn (only ever a request outside a room). */
  joined?(node: HandoffView, first: HandoffView): void;
  /** One word from a small model about a teammate's reply (runtime/status-reply.ts), on `requesterBotId`'s own engine: the
   * requester's turn is what the answer may save, and the teammate's engine is busy with the teammate's work. Absent,
   * undefined or a throw: the requester wakes. */
  statusReply?(requesterBotId: string, prompt: string, signal: AbortSignal): Promise<string | undefined>;
}

export interface Coordinator {
  node(id: string): HandoffView | undefined;
  /** The conversation the running assignment `id` may answer with a one-way notice: its requester, when it was handed
   * with reply none outside rooms. */
  answersTo(id: string): { botId: string; threadId: string } | undefined;
  has(id: string): boolean;
  /** Every row of the last thirty days, parsed: for tests and one-off tools, never for a path a turn takes. */
  all(): HandoffView[];
  /** The newest of the roots `ids` whose turn happens in this thread; reads those rows by id. */
  newestRoot(threadId: string, ids: Iterable<string>): HandoffView | undefined;
  /** Assignments whose turn happens in this thread, oldest first: `open` keeps the unfinished ones, `since` those not
   * finished before that time. Reads only that thread's rows. */
  inThread(threadId: string, filter?: { open?: boolean; since?: number }): HandoffView[];
  active(): HandoffView[];
  /** Live thread facts for a list page, including the first queued handoff per bot and thread. */
  threadActivity(threads: ReadonlyMap<string, ReadonlySet<string>>): {
    awaitingAnswer: Set<string>; activeDirect: Set<string>; queued: Map<string, Map<string, HandoffView>>;
  };
  children(id: string): HandoffView[];
  /** A generation with no root is refused; throws an Error whose message is the typed refusal shown to the model. */
  enqueue(source: RoomAddress, generation: string, parentId: string | undefined, target: RoomAddress, text: string,
    options?: HandoffOptions): { node: HandoffView; duplicate: boolean };
  status(id: string): StatusView | undefined;
  /** Every assignment this conversation was given that was open at `since` or began after, with all handed out under it; rows oldest first. */
  job(threadId: string, since: number, botId?: string): { scopes: string[]; rows: Assignment[] };
  /** Every assignment asked for from this conversation, finished at `since` or later or still open: what it sent and what it handed out, oldest first. */
  requestedFrom(threadId: string, since: number): Assignment[];
  /** Undelivered inbox items for a polling requester, marked delivered. */
  poll(owner: Owner): { items: StatusView["inbox"]; assignments: HandoffView[] };
  /** Non-terminal work the conversation in this thread is waiting on, rooms included. */
  outstandingFor(threadId: string): HandoffView[];
  /** Running assignments whose turn happens in this thread; reads only that thread's rows, so it stays cheap to ask often. */
  runningIn(threadId: string): HandoffView[];
  beginTurn(req: BeginTurnRequest): HandoffView;
  endTurn(id: string, result: HostTurnResult): void;
  /** The parked node's next turn carries `text`, given by the person unless `by` says otherwise. */
  answerNode(id: string, text: string, by?: Answerer): boolean;
  /** A bot already answered a question this work was parked on, or the live question card its turn waited on. */
  answeredByBot(id: string): boolean;
  /** A question of this work that its requester was to decide went to the person instead, as it was left unanswered:
   * "waiting" while the work still waits on that question, "settled" once it moved on. */
  wentToPerson(id: string): "waiting" | "settled" | undefined;
  /** A bot answered the live question card this work's turn waited on; the turn took the answer and goes on running. */
  recordBotAnswer(id: string, botId: string): void;
  answerRoot(id: string, text: string): boolean;
  /** Live nodes assigned to this bot that are parked on the person or on their requester. */
  parkedFor(botId: string): HandoffView[];
  parkedDirect(threadId: string): HandoffView | undefined;
  /** A newer card replaced `from`: work parked on it in this conversation waits on `to`. */
  followCard(threadId: string, from: string, to: string): void;
  /** Nothing can answer what this parked work waits on any more: it ends, and whoever waits on it hears why. */
  releaseParked(id: string, reason: string): void;
  /** The thread was archived or closed: work parked there on a question or a card ends, as releaseParked. */
  releaseParkedIn(threadId: string, reason: string): void;
  prune(before: number): number;
  sharedRequest(node: HandoffView): { id: string; botIds: string[] };
  cancelRoom(groupId: string, threadId?: string, reason?: string, status?: "failed" | "cancelled"): void;
  cancelDirect(threadId: string, reason?: string): void;
  /** besidesQuestions: leave out work parked on a question or a card for the person. */
  activeDirect(threadId: string, besidesQuestions?: boolean): boolean;
  assignerOf(threadId: string): HandoffView | undefined;
  outstandingDirect(threadId: string): HandoffView[];
  /** Direct conversations whose turn waits on teammates: an open handoff it made that owes a reply, or a root parked to resume with no question for the person. */
  awaitingTeammateThreads(): Set<string>;
  liveEdges(): LiveHandoffEdge[];
  /** The conversation stopped: its work and everything that work handed out end, and nothing resumes it. */
  stopAwaitingDirect(threadId: string, reason?: string): void;
  /** The person stopped one hand-off, not the conversation that made it: that work and everything it handed on end as the
   * person's stop, and its requester hears it was stopped and goes on. Undefined for no such hand-off. */
  stopHandoff(id: string): "stopped" | "ended" | undefined;
  /** The next start goes on with this thread's turn, so a shutdown's "cut" line would be false. */
  continuesAfterRestart(threadId: string): boolean;
  note(id: string): string | undefined;
  tick(): void;
  /** How soon the next tick() matters (Runtime.pace). */
  pace(): "busy" | "parked" | "idle";
  close(): void;
  progress(threadId: string): void;
  /** What the turn this thread is running waits for, for the record. */
  held(threadId: string, why: string): void;
  /** True when a parked assignment took the text as its answer: the host must not start an ordinary turn. */
  answer(threadId: string, text: string): boolean;
  awaitingAnswer(threadId: string): boolean;
}

/** A plan's limit on handing out work. */
export interface HandoffLimit {
  /** Why handing work to this bot is refused now, in words for the model that asked; null when it may go. `open` counts the
   * hand-offs not yet ended; `origin` is whether the work traces to a person's own typed line. */
  refusal(botId: string, open: () => number, origin?: "user" | "outside"): string | null;
}

export interface CoordinatorOptions {
  dataDir: string;
  host: CoordinatorHost;
  handoffLimit?: HandoffLimit;
  now?: () => number;
  runtimeLimits?: Partial<Limits>;
  log?: (line: string) => void;
  legacyThreads?: LegacyThreadResolver;
  /** After every write to the assignment store, so a host that ticks only when work is due can tick again. */
  wrote?: () => void;
  /** What a turn a restart cut ends with in place of starting again, or null (runtime/runtime.ts RuntimeOptions). */
  restartCut?: (threadId: string, startedAt: number | undefined) => string | null;
}

/** The outcome clause for the same-turn "finish your response" answer about an assignment this turn handed out, from its
 * reply mode — the same wording the coordinate_bots receipt gives. */
export const sameTurnReturns = (reply: Reply | undefined): string =>
  reply === "none" ? "nothing comes back from it"
  : reply === "poll" ? "read its result with assignment_status"
  : "its result returns to this conversation and resumes you";

const COORDINATOR_ROLES_FILE = "coordinator-roles.json";
const ROLE_PRUNE_INTERVAL_MS = 60 * 60_000;

function loadCoordinatorRoles(file: string | null): Map<string, string> {
  const roles = new Map<string, string>();
  if (!file) return roles;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; roles?: unknown };
    if (parsed && typeof parsed === "object" && parsed.roles && typeof parsed.roles === "object" && !Array.isArray(parsed.roles)) {
      for (const [id, role] of Object.entries(parsed.roles as Record<string, unknown>)) {
        if (typeof id === "string" && id && typeof role === "string" && role.trim()) {
          roles.set(id, role.trim());
        }
      }
    }
  } catch {
    // Missing or unreadable sidecar starts empty.
  }
  return roles;
}

export function createCoordinator(options: CoordinatorOptions): Coordinator {
  const rolesFile = options.dataDir === ":memory:" ? null : join(options.dataDir, COORDINATOR_ROLES_FILE);
  const roles = loadCoordinatorRoles(rolesFile);
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error("coordinator:", line));
  let lastPrunedAt = 0;

  const persistRoles = () => {
    if (!rolesFile) return;
    try {
      mkdirSync(dirname(rolesFile), { recursive: true });
      writeFileAtomic(rolesFile, JSON.stringify({ version: 1, roles: Object.fromEntries(roles) }), { mode: 0o600 });
    } catch (error) {
      log(`could not persist coordinator roles: ${String(error)}`);
    }
  };

  const roleFor = (node: Pick<HandoffView, "id" | "parentId" | "rootId">): string | undefined =>
    roles.get(node.id)
    ?? (node.parentId ? roles.get(node.parentId) : undefined)
    ?? roles.get(node.rootId);

  const attachRole = (node: HandoffView): HandoffView => {
    const role = node.sessionRole ?? roleFor(node);
    return role ? { ...node, sessionRole: role } : node;
  };
  const attachRoleOpt = (node: HandoffView | undefined): HandoffView | undefined => (node ? attachRole(node) : undefined);

  const host = options.host;
  const wrappedHost: CoordinatorHost = {
    validate: (node, parent) => host.validate(attachRole(node), attachRoleOpt(parent)),
    busy: (node) => host.busy(attachRole(node)),
    ...(host.holdReason ? { holdReason: (node) => host.holdReason!(attachRole(node)) } : {}),
    run: (node, resumed, signal, composed) => host.run(attachRole(node), resumed, signal, composed),
    report: (child, parent) => host.report(attachRole(child), attachRoleOpt(parent)),
    changed: (groupIds, directThreadIds) => host.changed(groupIds, directThreadIds),
    names: (node, parent) => host.names(attachRole(node), attachRoleOpt(parent)),
    park: (node, question, restored) => host.park(attachRole(node), question, restored),
    ...(host.answersDelegates ? { answersDelegates: (node, requester, level, question) => host.answersDelegates!(attachRole(node), attachRole(requester), level, question) } : {}),
    ...(host.remind ? { remind: (node, closesAt) => host.remind!(attachRole(node), closesAt) } : {}),
    ...(host.usageLimited ? { usageLimited: (node, child, limit) => host.usageLimited!(attachRole(node), attachRole(child), limit) } : {}),
    levelOf: (target, source) => host.levelOf(target, attachRoleOpt(source)),
    chiefOf: (address) => host.chiefOf(address),
    ...(host.outward ? { outward: (node) => host.outward!(attachRole(node)) } : {}),
    ...(host.away ? { away: (node) => host.away!(attachRole(node)) } : {}),
    ...(host.shareAnswer ? { shareAnswer: (first, joiner) => host.shareAnswer!(attachRole(first), attachRole(joiner)) } : {}),
    ...(host.joined ? { joined: (node, first) => host.joined!(attachRole(node), attachRole(first)) } : {}),
    ...(host.statusReply ? { statusReply: (requesterBotId, prompt, signal) => host.statusReply!(requesterBotId, prompt, signal) } : {}),
  };

  const inner = new RuntimeCoordinator({ ...options, host: wrappedHost });

  const pruneStaleRoles = () => {
    let changed = false;
    for (const id of roles.keys()) {
      if (!inner.has(id)) {
        roles.delete(id);
        changed = true;
      }
    }
    if (changed) persistRoles();
  };

  return {
    node: (id) => attachRoleOpt(inner.node(id)),
    answersTo: (id) => inner.answersTo(id),
    has: (id) => inner.has(id),
    all: () => inner.all().map(attachRole),
    newestRoot: (threadId, ids) => attachRoleOpt(inner.newestRoot(threadId, ids)),
    inThread: (threadId, filter) => inner.inThread(threadId, filter).map(attachRole),
    active: () => inner.active().map(attachRole),
    threadActivity: (threads) => {
      const activity = inner.threadActivity(threads);
      const queued = new Map<string, Map<string, HandoffView>>();
      for (const [threadId, byBot] of activity.queued) {
        const enriched = new Map<string, HandoffView>();
        for (const [botId, node] of byBot) enriched.set(botId, attachRole(node));
        queued.set(threadId, enriched);
      }
      return { awaitingAnswer: activity.awaitingAnswer, activeDirect: activity.activeDirect, queued };
    },
    children: (id) => inner.children(id).map(attachRole),
    enqueue: (source, generation, parentId, target, text, opts) => {
      const explicitRole = opts?.sessionRole?.trim() || undefined;
      const parentNode = inner.node(parentId ?? generation);
      const inheritedRole = explicitRole
        ?? (parentNode ? roleFor(parentNode) : (parentId ? roles.get(parentId) : undefined) ?? roles.get(generation));
      const result = inner.enqueue(source, generation, parentId, target, text, opts);
      if (inheritedRole && roles.get(result.node.id) !== inheritedRole) {
        roles.set(result.node.id, inheritedRole);
        persistRoles();
      }
      return { node: attachRole(result.node), duplicate: result.duplicate };
    },
    status: (id) => inner.status(id),
    job: (threadId, since, botId) => inner.job(threadId, since, botId),
    requestedFrom: (threadId, since) => inner.requestedFrom(threadId, since),
    poll: (owner) => {
      const polled = inner.poll(owner);
      return { items: polled.items, assignments: polled.assignments.map(attachRole) };
    },
    outstandingFor: (threadId) => inner.outstandingFor(threadId).map(attachRole),
    runningIn: (threadId) => inner.runningIn(threadId).map(attachRole),
    beginTurn: (req) => {
      const role = req.sessionRole?.trim() || undefined;
      const existed = inner.has(req.id);
      const row = inner.beginTurn(req);
      if (role && (!existed || !roles.has(row.id))) {
        roles.set(row.id, role);
        persistRoles();
      }
      return attachRole(row);
    },
    endTurn: (id, result) => inner.endTurn(id, result),
    answerNode: (id, text, by) => inner.answerNode(id, text, by),
    answeredByBot: (id) => inner.answeredByBot(id),
    wentToPerson: (id) => inner.wentToPerson(id),
    recordBotAnswer: (id, botId) => inner.recordBotAnswer(id, botId),
    answerRoot: (id, text) => inner.answerRoot(id, text),
    parkedFor: (botId) => inner.parkedFor(botId).map(attachRole),
    parkedDirect: (threadId) => attachRoleOpt(inner.parkedDirect(threadId)),
    followCard: (threadId, from, to) => inner.followCard(threadId, from, to),
    releaseParked: (id, reason) => inner.releaseParked(id, reason),
    releaseParkedIn: (threadId, reason) => inner.releaseParkedIn(threadId, reason),
    prune: (before) => {
      const removed = inner.prune(before);
      if (removed > 0 || roles.size > 0) pruneStaleRoles();
      return removed;
    },
    sharedRequest: (node) => inner.sharedRequest(node),
    cancelRoom: (groupId, threadId, reason, status) => inner.cancelRoom(groupId, threadId, reason, status),
    cancelDirect: (threadId, reason) => inner.cancelDirect(threadId, reason),
    activeDirect: (threadId, besidesQuestions) => inner.activeDirect(threadId, besidesQuestions),
    assignerOf: (threadId) => attachRoleOpt(inner.assignerOf(threadId)),
    outstandingDirect: (threadId) => inner.outstandingDirect(threadId).map(attachRole),
    awaitingTeammateThreads: () => inner.awaitingTeammateThreads(),
    liveEdges: () => inner.liveEdges(),
    stopAwaitingDirect: (threadId, reason) => inner.stopAwaitingDirect(threadId, reason),
    stopHandoff: (id) => inner.stopHandoff(id),
    continuesAfterRestart: (threadId) => inner.continuesAfterRestart(threadId),
    note: (id) => inner.note(id),
    tick: () => {
      inner.tick();
      if (roles.size > 0 && now() - lastPrunedAt >= ROLE_PRUNE_INTERVAL_MS) {
        lastPrunedAt = now();
        pruneStaleRoles();
      }
    },
    pace: () => inner.pace(),
    close: () => inner.close(),
    progress: (threadId) => inner.progress(threadId),
    held: (threadId, why) => inner.held(threadId, why),
    answer: (threadId, text) => inner.answer(threadId, text),
    awaitingAnswer: (threadId) => inner.awaitingAnswer(threadId),
  };
}
