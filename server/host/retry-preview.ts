import type { ModelSelection } from "../contracts.ts";
import type { Coordinator, HandoffView } from "../coordinator.ts";
import type { LimitFailover } from "../limit-failover.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import type { ThreadModelFallback } from "../thread-model.ts";
import { sameModelSelection } from "../../shared/thread-model.ts";

export type RetryModelFallbackReason = ThreadModelFallback | "limit-failover";

/** Whether the retried turn would work in a folder: the one the thread pinned (`null` none, `undefined` not pinned yet),
 * or the one it pins as it starts — its own workspace for a Cloud guest's or the Bot API's conversation, else the bot's
 * folder or that workspace while no engine session is kept, and only for an AI that works in files. */
export function retriedTurnWorksInFolder(input: { pinned: string | null | undefined; keepsSession: boolean; pinsFolder: boolean; privateOnly: boolean }): boolean {
  if (input.pinned !== undefined) return Boolean(input.pinned);
  return input.pinsFolder && (input.privateOnly || !input.keepsSession);
}

export function automaticRecoveryBackup(input: {
  selection: ModelSelection | null | undefined;
  backups: readonly ModelSelection[];
  hasCwd: boolean;
  queuedSteered: boolean;
  enabled(instanceId: string): boolean;
  switchCheck(candidate: ModelSelection): { ok: true; selection: ModelSelection } | { ok: false };
  refused(instanceId: string): string | null | undefined;
}): ModelSelection | null {
  const { selection } = input;
  if (!selection || input.queuedSteered || !input.hasCwd) return null;
  for (const candidate of input.backups) {
    if (candidate.instanceId === selection.instanceId && candidate.model === selection.model) continue;
    if (!input.enabled(candidate.instanceId)) continue;
    const checked = input.switchCheck(candidate);
    if (!checked.ok || input.refused(checked.selection.instanceId)) continue;
    return structuredClone(checked.selection);
  }
  return null;
}

export interface RetryThreadPreview {
  dryRun: true;
  target: { botId: string; botName: string; threadId: string; taskTitle: string };
  modelPin: {
    selection: ModelSelection;
    source: "thread" | "bot";
    fallback: null;
    retryWouldPreservePin: boolean;
    fallbackRisk?: { reason: RetryModelFallbackReason; selection: ModelSelection };
    automaticRecovery?: { selection: ModelSelection };
    failover: Pick<LimitFailover, "from" | "to" | "resetsAt" | "at" | "why"> | null;
  };
  linkage: {
    openedBy: TaskRecord["openedBy"] | null;
    assignmentCount: number;
    allAssignmentsTarget: boolean;
    assignment: Pick<HandoffView, "id" | "rootId" | "parentId" | "status" | "mode" | "reply" | "executions" | "restarts"> | null;
    requester: { botId: string; botName: string | null; threadId: string | null; botPresent: boolean; threadPresent: boolean } | null;
    recovery: { replacesTask: false; recreatesRequester: false; restoresOriginalAssignment: false };
  };
  eligibility: { eligible: boolean; refusal: string | null; preflightOnly: true; action: "request" | "turn" | "queued" };
  requesterIndependence: { supported: true; selected: boolean; originalRequesterRequired: boolean; result: string };
  orchestrationRetry: { operation: "retry_thread"; dryRunConsumed: 0; resetsLimits: false };
  implementationAttemptLedger: {
    source: "runtime_assignment";
    executions: number | null;
    restarts: number | null;
    dryRunConsumed: 0;
    dryRunReset: false;
    realRetryEffect: string;
  };
  dryRunEffects: { resumesTurn: false; consumesAttempt: false; resetsCounters: false; changesConfiguration: false; writesTask: false };
  questionRouting: { answers: { threadId: string; question: string } | null };
}

export function retryThreadPreview(input: {
  chief: BotRecord;
  bot: BotRecord;
  task: TaskRecord;
  store: Pick<Store, "bot" | "taskByThread">;
  coordinator: Pick<Coordinator, "inThread" | "node">;
  retryRefusal: string | null;
  hold: string | null;
  canCoordinate: boolean;
  atCapacity: boolean;
  groupTurnActive: boolean;
  modelFallback: { reason: ThreadModelFallback; selection: ModelSelection } | null;
  failover: LimitFailover | null;
  automaticRecovery: ModelSelection | null;
  /** The question a real retry would answer instead of starting new work, or null. */
  answersQuestion: { threadId: string; question: string } | null;
}): RetryThreadPreview {
  const { chief, bot, task, store, coordinator } = input;
  const assignments = coordinator.inThread(task.threadId);
  const latest = assignments.at(-1);
  const parent = latest?.parentId ? coordinator.node(latest.parentId) : undefined;
  const requesterBot = parent?.botId ? store.bot(parent.botId) : undefined;
  const requesterThread = parent?.botId && parent.threadId ? store.taskByThread(parent.botId, parent.threadId) : undefined;
  const failedRequester = latest?.status === "failed" && latest.reply === "resume" ? parent?.botId : undefined;
  const resumesRequester = input.canCoordinate && failedRequester === chief.id;
  const queued = !resumesRequester && (input.atCapacity || input.groupTurnActive);
  const action = resumesRequester ? "request" : queued ? "queued" : "turn";
  const answersQuestion = resumesRequester && latest?.mode !== "consult" ? input.answersQuestion : null;
  const selection = structuredClone(task.modelSelection ?? bot.modelSelection);
  const failoverRestores = input.failover && sameModelSelection(selection, input.failover.to) ? input.failover : null;
  const fallbackRisk = input.modelFallback ?? (failoverRestores ? { reason: "limit-failover" as const, selection: structuredClone(failoverRestores.from) } : null);
  const automaticRecovery = input.automaticRecovery ? { selection: structuredClone(input.automaticRecovery) } : null;
  const refusal = input.retryRefusal ?? input.hold;
  const realRetryEffect = answersQuestion
    ? `A real retry answers the question ${bot.name} waits on in thread ${answersQuestion.threadId} instead: that thread carries on, this thread gets no new assignment and its failed run stays unresolved. The failed assignment's executions and restarts stay unchanged.`
    : resumesRequester
      ? "A real retry creates a new assignment under the current Chief turn; dispatch records executions on that assignment. The failed assignment's executions and restarts stay unchanged."
      : "A real retry starts a new direct orchestration root in the same conversation. The failed assignment's executions and restarts stay unchanged.";
  return {
    dryRun: true,
    target: { botId: bot.id, botName: bot.name, threadId: task.threadId, taskTitle: task.title },
    modelPin: {
      selection,
      source: task.modelSelection ? "thread" : "bot",
      fallback: null,
      retryWouldPreservePin: fallbackRisk === null && automaticRecovery === null,
      ...(fallbackRisk ? { fallbackRisk } : {}),
      ...(automaticRecovery ? { automaticRecovery } : {}),
      failover: input.failover ? { from: structuredClone(input.failover.from), to: structuredClone(input.failover.to), resetsAt: input.failover.resetsAt,
        at: input.failover.at, ...(input.failover.why ? { why: input.failover.why } : {}) } : null,
    },
    linkage: {
      openedBy: task.openedBy ? structuredClone(task.openedBy) : null,
      assignmentCount: assignments.length,
      allAssignmentsTarget: assignments.every((assignment) => assignment.botId === bot.id && assignment.threadId === task.threadId),
      assignment: latest ? { id: latest.id, rootId: latest.rootId, parentId: latest.parentId, status: latest.status, mode: latest.mode, reply: latest.reply,
        executions: latest.executions, restarts: latest.restarts } : null,
      requester: parent?.botId ? { botId: parent.botId, botName: requesterBot?.name ?? null, threadId: parent.threadId ?? null,
        botPresent: Boolean(requesterBot), threadPresent: Boolean(requesterThread) } : null,
      recovery: { replacesTask: false, recreatesRequester: false, restoresOriginalAssignment: false },
    },
    eligibility: { eligible: refusal === null, refusal, preflightOnly: true, action },
    questionRouting: { answers: answersQuestion },
    requesterIndependence: {
      supported: true,
      selected: !resumesRequester,
      originalRequesterRequired: resumesRequester,
      result: answersQuestion
        ? "This call answers a waiting question instead of re-asking here, so no new assignment is created and no result resumes this Chief from this thread."
        : resumesRequester
          ? "This call re-asks from the current Chief turn so the result resumes that Chief. It does not restore the original requester or parent assignment."
          : "The target thread runs without the original requester. Its result stays in the target thread and does not wake the original requester.",
    },
    orchestrationRetry: { operation: "retry_thread", dryRunConsumed: 0, resetsLimits: false },
    implementationAttemptLedger: {
      source: "runtime_assignment",
      executions: latest?.executions ?? null,
      restarts: latest?.restarts ?? null,
      dryRunConsumed: 0,
      dryRunReset: false,
      realRetryEffect,
    },
    dryRunEffects: { resumesTurn: false, consumesAttempt: false, resetsCounters: false, changesConfiguration: false, writesTask: false },
  };
}

export function retryThreadPreviewText(preview: RetryThreadPreview): string {
  const { target, modelPin, linkage, eligibility, requesterIndependence, implementationAttemptLedger, questionRouting } = preview;
  const model = [modelPin.selection.instanceId, modelPin.selection.model, modelPin.selection.effort, modelPin.selection.variant].filter(Boolean).join(" / ");
  const assignment = linkage.assignment
    ? `${linkage.assignment.id} (root ${linkage.assignment.rootId}, parent ${linkage.assignment.parentId ?? "none"}, ${linkage.assignment.status}, ${linkage.assignment.mode}, reply ${linkage.assignment.reply})`
    : "none found";
  const requester = linkage.requester
    ? `${linkage.requester.botName ?? linkage.requester.botId} (${linkage.requester.botId}), thread ${linkage.requester.threadId ?? "unknown"}; bot ${linkage.requester.botPresent ? "present" : "missing"}, thread ${linkage.requester.threadPresent ? "present" : "missing"}`
    : "none found";
  const ledger = implementationAttemptLedger.executions === null
    ? "no assignment ledger found"
    : `${implementationAttemptLedger.executions} executions and ${implementationAttemptLedger.restarts} restart reruns on the latest assignment`;
  const lines = [
    "Dry run only: nothing was resumed or changed; no attempt was consumed and no counter was reset.",
    `Target/task: ${target.botName} (${target.botId}), thread ${target.threadId}, task ${JSON.stringify(target.taskTitle)}.`,
    `Model pin: ${model} (${modelPin.source} pin). No fallback is selected in this preview.`,
    `Retry eligibility: ${eligibility.eligible ? "eligible by the current retry preflight" : `not eligible now: ${eligibility.refusal}`}. Planned path: ${eligibility.action}. Provider and runtime checks can still refuse a real retry.`,
    `Assignment linkage: ${linkage.assignmentCount} assignment(s), all targeting this bot/thread: ${linkage.allAssignmentsTarget}. Latest: ${assignment}. Requester linkage: ${requester}. Task opener: ${linkage.openedBy ? JSON.stringify(linkage.openedBy) : "none"}.`,
    `Implementation-attempt ledger: ${ledger}. It is separate from this retry_thread orchestration operation. ${implementationAttemptLedger.realRetryEffect}`,
    `Requester independence: ${requesterIndependence.result}`,
    "Recovery boundary: retry keeps the same task, conversation and files; it does not replace the task, recreate a missing requester, or restore the original assignment linkage.",
  ];
  if (questionRouting.answers) lines.push(`Routing warning: a real retry answers the question ${target.botName} waits on in thread ${questionRouting.answers.threadId} ("${questionRouting.answers.question}") instead of starting this thread: that thread carries on, this thread gets no new assignment and its failed run stays unresolved. The preview answered nothing.`);
  if (modelPin.fallbackRisk) lines.splice(3, 0, modelPin.fallbackRisk.reason === "limit-failover"
    ? `Model warning: a real turn may restore ${modelPin.fallbackRisk.selection.instanceId} / ${modelPin.fallbackRisk.selection.model} from this thread's recorded limit failover. The preview did not restore it or clear the record.`
    : `Model warning: a real turn currently gives way to ${modelPin.fallbackRisk.selection.instanceId} / ${modelPin.fallbackRisk.selection.model} because the thread pin is ${modelPin.fallbackRisk.reason}. The preview did not apply or save that fallback.`);
  if (modelPin.automaticRecovery) lines.splice(3, 0, `Model warning: if this AI cannot start the turn or refuses it at its limit or sign-in, automatic recovery may switch the thread to ${modelPin.automaticRecovery.selection.instanceId} / ${modelPin.automaticRecovery.selection.model}. The preview did not switch or save it.`);
  if (!modelPin.fallbackRisk && modelPin.failover) lines.splice(3, 0, "Model note: a stale limit-failover record exists for this thread. A real turn may clear it; the preview left it untouched.");
  return lines.join("\n");
}
