import { RuntimeCoordinator } from "./runtime-coordinator.ts";
import type { WorkOrigin } from "./peer-provenance.ts";
import type { LegacyThreadResolver } from "./runtime/import-legacy.ts";
import type { Answerer, Assignment, EnvelopeNames, Level, Limits, Mode, Origin, Outcome, Owner, Reply, Requester, StatusView, TurnEvidence } from "./runtime/types.ts";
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
  restart?: "rerun" | "cut" | "teammates";
  /** work: do it; consult: answer, act on nothing; notify: one-way. */
  mode: Mode;
  /** resume: the requester is woken; poll: it reads its inbox; none: nothing comes back. */
  reply: Reply;
  outcome?: Outcome;
  outcomeDetail?: string;
  question?: string;
  /** Parked at Full access on a question its requester answers, not the person (`Assignment.decide`). */
  decide?: { default?: string };
  /** The answer its next turn carries, and who gave it when the person did not. */
  answer?: string;
  answeredBy?: Answerer;
  /** While its turn runs: the teammates' questions that turn was resumed with. */
  carrying?: string[];
  cards?: string[];
  continuation?: { note: string; handoffPath?: string; count: number };
  goalRunId?: string;
}

export interface BeginTurnRequest {
  id: string;
  address: RoomAddress;
  brief: string;
  level: Level;
  opener?: HandoffOpener;
  origin?: WorkOrigin;
  goalRunId?: string;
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
  /** A failed turn's cause in the system's own words and the engine's stop reason, apart from anything the bot said. */
  failure?: { text: string; stopReason?: string | null };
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
  park(node: HandoffView, question: string, restored?: boolean): void | Promise<void>;
  /** Handed-off work has waited a day on the person; it closes at `closesAt` if nobody answers. Called once for each wait. */
  remind?(node: HandoffView, closesAt: number): void;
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
  readonly activeSync: readonly HandoffView[];
  nodeSync(id: string): HandoffView | undefined;
  outstandingForSync(threadId: string): readonly HandoffView[];
  readonly activeDirectSync: ReadonlySet<string>;
  readonly awaitingTeammateThreadsSync: ReadonlySet<string>;
  paceSync(): "busy" | "parked" | "idle";
  ready(): Promise<void>;
  node(id: string): Promise<HandoffView | undefined>;
  answersTo(id: string): Promise<{ botId: string; threadId: string } | undefined>;
  has(id: string): Promise<boolean>;
  all(): Promise<HandoffView[]>;
  newestRoot(threadId: string, ids: Iterable<string>): Promise<HandoffView | undefined>;
  inThread(threadId: string, filter?: { open?: boolean; since?: number }): Promise<HandoffView[]>;
  active(): Promise<HandoffView[]>;
  threadActivity(threads: ReadonlyMap<string, ReadonlySet<string>>): Promise<{
    awaitingAnswer: Set<string>; activeDirect: Set<string>; queued: Map<string, Map<string, HandoffView>>;
  }>;
  children(id: string): Promise<HandoffView[]>;
  enqueue(source: RoomAddress, generation: string, parentId: string | undefined, target: RoomAddress, text: string,
    options?: HandoffOptions): Promise<{ node: HandoffView; duplicate: boolean }>;
  status(id: string): Promise<StatusView | undefined>;
  job(threadId: string, since: number, botId?: string): Promise<{ scopes: string[]; rows: Assignment[] }>;
  poll(owner: Owner): Promise<{ items: StatusView["inbox"]; assignments: HandoffView[] }>;
  outstandingFor(threadId: string): Promise<HandoffView[]>;
  runningIn(threadId: string): Promise<HandoffView[]>;
  beginTurn(req: BeginTurnRequest): Promise<HandoffView>;
  endTurn(id: string, result: HostTurnResult): Promise<void>;
  answerNode(id: string, text: string, by?: Answerer): Promise<boolean>;
  answerRoot(id: string, text: string): Promise<boolean>;
  parkedFor(botId: string): Promise<HandoffView[]>;
  parkedDirect(threadId: string): Promise<HandoffView | undefined>;
  followCard(threadId: string, from: string, to: string): Promise<void>;
  releaseParked(id: string, reason: string): Promise<void>;
  prune(before: number): Promise<number>;
  sharedRequest(node: HandoffView): Promise<{ id: string; botIds: string[] }>;
  cancelRoom(groupId: string, threadId?: string, reason?: string, status?: "failed" | "cancelled"): Promise<void>;
  cancelDirect(threadId: string, reason?: string): Promise<void>;
  activeDirect(threadId: string): Promise<boolean>;
  assignerOf(threadId: string): Promise<HandoffView | undefined>;
  outstandingDirect(threadId: string): Promise<HandoffView[]>;
  awaitingTeammateThreads(): Promise<Set<string>>;
  liveEdges(): Promise<LiveHandoffEdge[]>;
  stopAwaitingDirect(threadId: string, reason?: string): Promise<void>;
  stopHandoff(id: string): Promise<"stopped" | "ended" | undefined>;
  continuesAfterRestart(threadId: string): Promise<boolean>;
  note(id: string): Promise<string | undefined>;
  tick(): Promise<void>;
  pace(): Promise<"busy" | "parked" | "idle">;
  close(): Promise<void>;
  progress(threadId: string): Promise<void>;
  held(threadId: string, why: string): Promise<void>;
  answer(threadId: string, text: string): Promise<boolean>;
  awaitingAnswer(threadId: string): Promise<boolean>;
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

export function createCoordinator(options: CoordinatorOptions): Coordinator {
  const coordinator = new RuntimeCoordinator(options);
  void coordinator.ready();
  return coordinator;
}
