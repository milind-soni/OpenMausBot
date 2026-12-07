import type { ModelSelection } from "../../shared/wire.ts";
import { WORKER_REASON_MAX } from "../drivers/agents-own-workers.ts";
import type { Store } from "../store.ts";

type WorkerStart = {
  enabled: boolean;
  reason: unknown;
  self: boolean;
  room: boolean;
  /** "person": a person's own message in their own conversation; "coordinator": a coordinator's running assignment. */
  source: "person" | "coordinator" | "other";
  reportBack: boolean;
  picked: ModelSelection | undefined;
};

/** A worker a bot opened on itself with a reason: the model it runs on, and the line its row shows. */
export type Worker = { model: string; line: string };

/** start_thread's worker fields, checked before anything is created: refused in words a model can act on, or whether the
 * new thread is a worker (`mark`) and, with a reason, the line its row shows. */
export function ownWorker(start: WorkerStart, names: { model(selection: ModelSelection): string; redact(text: string): string }): { error: string } | { worker?: Worker; mark?: true } {
  const mark = start.enabled && start.self && start.reportBack && !start.room && start.source !== "other" ? { mark: true as const } : {};
  if (start.reason === undefined || start.reason === null || (typeof start.reason === "string" && !start.reason.trim())) return mark;
  if (!start.enabled) return { error: "reason is not taken here. Leave it out." };
  if (typeof start.reason !== "string") return { error: "reason must be one short line of text." };
  const reason = names.redact(start.reason).replace(/\s+/g, " ").trim();
  if (reason.length > WORKER_REASON_MAX) return { error: `reason takes at most ${WORKER_REASON_MAX} characters (it has ${reason.length}).` };
  if (!start.self) return { error: "reason is only for a worker on yourself." };
  if (start.room || start.source === "other") return { error: "A worker with a reason opens only from a person's own message in their own conversation, or from a coordinator. Do this work here." };
  if (!start.reportBack) return { error: "A worker with a reason needs report_back true, so its report comes back to you." };
  if (!start.picked) return { error: "A worker with a reason needs model_selection exactly as list_models gives it." };
  const model = `${names.model(start.picked)}${start.picked.effort ? `, ${start.picked.effort}` : ""}`;
  return { worker: { model, line: `${model}: ${reason}` }, ...mark };
}

/** A coordinator is a worker opened from a person's own conversation: it may open workers of its own and answer their
 * questions. A worker a coordinator opened is a leaf: it does only its brief. Read from the threads' saved marks, so a
 * conversation keeps its role, and its tool list, from turn to turn and through a restart. */
export type WorkerRole = "coordinator" | "leaf";

export function workerRole(store: Pick<Store, "taskByThread">, botId: string, threadId: string): WorkerRole | undefined {
  const task = store.taskByThread(botId, threadId);
  if (!task?.ownWorker) return undefined;
  const openedFrom = task.openedBy?.botId === botId ? task.openedBy.threadId : undefined;
  const opener = openedFrom !== undefined && openedFrom !== threadId ? store.taskByThread(botId, openedFrom) : undefined;
  return opener && !opener.ownWorker ? "coordinator" : "leaf";
}

/** What a worker that tries to open a thread or hand work on is told. */
export const WORKER_HANDS_NOTHING_ON = "You are a worker on your own brief: open no thread and hand nothing on. Do the brief here and put anything else it needs in your report.";

/** What a coordinator that tries to hand work to anyone but its own workers is told. */
export const COORDINATOR_HANDS_ON_ONLY_TO_WORKERS = "You are a coordinator: open your own workers with start_thread and report_back, and answer them or send them follow-ups with coordinate_bots on their thread. Hand nothing else on.";

type WorkerCall = { tool: "start_thread"; self: boolean; reportBack: boolean } | { tool: "coordinate_bots"; toOwnWorker: boolean };

/** Why a worker may not make this call, if it may not: a leaf opens and hands on nothing, and a coordinator (only while
 * features.ownWorkers is on) opens its own reporting workers, answers their questions and sends them follow-ups, nothing else. */
export function workerRefusal(role: WorkerRole | undefined, enabled: boolean, call: WorkerCall): string | undefined {
  if (!role) return undefined;
  if (role === "leaf" || !enabled) return WORKER_HANDS_NOTHING_ON;
  const own = call.tool === "start_thread" ? call.self && call.reportBack : call.toOwnWorker;
  return own ? undefined : COORDINATOR_HANDS_ON_ONLY_TO_WORKERS;
}

/** What a worker that asks the person a question is told, in place of a card. */
export const workerNotAsked = (requester: string): string =>
  `Not asked: you are a worker, and only @${requester} answers you. End your turn with \`NEEDS INPUT:\` and the question, then \`Default:\` your pick; @${requester} answers and you carry on here.`;
