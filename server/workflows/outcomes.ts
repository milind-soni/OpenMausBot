import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BoardItem } from "../../shared/board.ts";
import type {
  OutcomeInput, Verdict, WorkflowMutation, WorkflowResult, WorkflowResults, WorkflowSummary,
} from "../../shared/workflows.ts";
import type { RoutineRun } from "../routines.ts";
import { usageRowKey, type UsageRow } from "../usage-ledger.ts";
import { reviewRecorder, noteReview } from "./review-policy.ts";
import { REVIEW_RETENTION_MS as retention, WorkflowError, type WorkflowBinding, type WorkflowScope, type WorkflowStore } from "./store.ts";

type Attempt = Pick<RoutineRun, "id" | "routineId" | "status" | "createdAt" | "finishedAt" | "botId" | "report" | "threadId" | "output" | "attention" | "asked" | "denials" | "error" | "partial" | "checkKey">;
export type OutcomeSource =
  | { kind: "routine"; runs: readonly Attempt[]; partial?: boolean }
  | { kind: "work"; item: BoardItem }
  | { kind: "message"; at: number; turnId?: string;
      messageExists?(messageId: string): boolean;
      replies?: readonly { requestMessageId: string; messageId: string; at: number; turnId?: string }[] };

type Delivery = {
  run?: Attempt; attempt?: string; sourceKey: string; status: "failed" | "completed"; version: number; at: number;
  botId?: string; threadId?: string; messageId?: string; turnId?: string; runId?: string;
  deliveryAt?: number; verdict?: Verdict; reversed?: boolean; reviewedAt?: number;
};
type HistoryRow = WorkflowResult & { threadId: string | null; turnId: string | null };

function unavailable(): never {
  throw new WorkflowError(404, "Unknown workflow result");
}

function stale(): never {
  throw new WorkflowError(409, "This result changed. Refresh and try again.");
}

export function workDeliveryKey(item:BoardItem,index:number) {
  return JSON.stringify([item.groupId,item.threadId,item.handoff?.deliveries[index]?.at,index]);
}

function deliveries({ origin }: WorkflowBinding, source: OutcomeSource): Delivery[] {
  if (source.kind === "routine" && origin.kind === "routine") {
    const attempts: Delivery[] = [];
    for (const run of source.runs) {
      if (run.routineId !== origin.routineId) continue;
      if (run.status !== "completed" && run.status !== "failed") continue;
      const report = run.report?.state === "posted" ? run.report : undefined;
      attempts.push({
        run, sourceKey: JSON.stringify([origin.routineId, run.id]), runId: run.id, attempt: run.id,
        at: run.finishedAt ?? run.createdAt, version: 1, status: run.status, botId: run.botId,
        threadId: report?.threadId, messageId: report?.messageId,
      });
    }
    return attempts;
  }
  if (source.kind === "message" && origin.kind === "message") {
    const message = (messageId: string, at: number, turnId?: string, attempt?: string): Delivery => ({
      sourceKey: JSON.stringify([origin.botId, origin.threadId, messageId]),
      version: 1, at, status: "completed", botId: origin.botId, threadId: origin.threadId, messageId, turnId, attempt,
    });
    return [message(origin.messageId, source.at, source.turnId), ...(source.replies ?? []).map(reply =>
      message(reply.messageId, reply.at, reply.turnId, reply.requestMessageId))];
  }
  if (source.kind !== "work" || origin.kind !== "work") unavailable();
  const { item } = source;
  if (item.groupId !== origin.groupId || item.threadId !== origin.threadId) unavailable();
  const history = item.handoff?.deliveries ?? [];
  return history.map((entry, index) => {
    const current = index === history.length - 1;
    const approved = entry.reviewer != null && entry.feedback == null;
    return {
      attempt: JSON.stringify([index + 1, entry.by]),
      sourceKey: workDeliveryKey(item,index),
      at: entry.at, version: index + 1, deliveryAt: entry.at, threadId: origin.threadId, status: "completed",
      verdict: entry.feedback != null ? "changes" : approved ? "accepted" : undefined,
      reversed: approved && (!current || item.handoff?.phase !== "approved" || item.state !== "done"),
      reviewedAt: current ? item.updatedAt : entry.at,
    };
  });
}

function saveDeliveries(sql: DatabaseSync, binding: WorkflowBinding, source: OutcomeSource, cutoff: number) {
  const insert = sql.prepare(`INSERT INTO workflow_results
    (id,workflowId,revision,runId,deliveryAt,version,sourceKey,threadId,messageId,turnId,botId,previousResultId,status,at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(workflowId,sourceKey) DO UPDATE SET
      threadId=excluded.threadId, messageId=excluded.messageId, turnId=excluded.turnId,
      status=excluded.status, at=excluded.at, previousResultId=excluded.previousResultId
    RETURNING id`);
  const review = sql.prepare(`INSERT INTO workflow_outcomes(resultId,sourceEvent,verdict,at) VALUES(?,?,?,?)
    ON CONFLICT(resultId,sourceEvent) DO NOTHING`);
  const uses = new Map(sql.prepare(`SELECT u.attempt,u.revision,u.resultId,r.messageId FROM workflow_uses u
      LEFT JOIN workflow_results r ON r.id=u.resultId AND r.workflowId=u.workflowId WHERE u.workflowId=?`)
    .all(binding.id).map(row => [String(row.attempt), row]));
  const attach = sql.prepare("UPDATE workflow_uses SET resultId=? WHERE workflowId=? AND attempt=? AND resultId IS NULL");
  const capture = source.kind==="routine" ? reviewRecorder(sql,binding.id) : undefined;
  const retained = new Set<string>();
  let previous: string | null = null;
  let gap = false;
  for (const row of deliveries(binding, source)) {
    const use = row.attempt ? uses.get(row.attempt) : undefined;
    if (binding.origin.kind === "message" && row.attempt &&
        (!use || (use.resultId != null && use.messageId !== row.messageId))) continue;
    if (row.at < cutoff) {
      gap = true;
      continue;
    }
    const result = insert.get(randomUUID(), binding.id, use?.revision ?? binding.revision, row.runId ?? null, row.deliveryAt ?? null,
      row.version, row.sourceKey, row.threadId ?? null, row.messageId ?? null, row.turnId ?? null,
      row.botId ?? null, previous, row.status, row.at)!;
    const id: string = String(result.id);
    if (use && row.attempt && use.resultId == null) attach.run(id, binding.id, row.attempt);
    if (row.run) capture?.(id,row.run);
    retained.add(id);
    if (row.deliveryAt != null) previous = id;
    if (row.verdict) review.run(id, "work:review", row.verdict, row.reviewedAt ?? row.at);
    if (row.reversed) review.run(id, "work:reopen", "reversed", row.reviewedAt ?? row.at);
  }
  const remove = sql.prepare("DELETE FROM workflow_results WHERE workflowId=? AND id=?");
  for (const row of sql.prepare("SELECT id,at,messageId FROM workflow_results WHERE workflowId=?").all(binding.id)) {
    if (retained.has(String(row.id))) continue;
    if (Number(row.at) >= cutoff) {
      if (source.kind === "routine" && source.partial) continue;
      if (source.kind === "message" && source.messageExists?.(String(row.messageId)) !== false) continue;
    }
    remove.run(binding.id, String(row.id));
    gap = true;
  }
  if (gap) sql.prepare("UPDATE workflows SET hasGaps=1 WHERE id=?").run(binding.id);
  return retained;
}

export function reconcile(store: WorkflowStore, scope: WorkflowScope, binding: WorkflowBinding, source: OutcomeSource) {
  return store.transaction((sql, time) => {
    const current = store.requireBinding(scope, binding.id);
    sql.prepare("DELETE FROM workflow_review_runs WHERE workflowId=? AND createdAt<?").run(current.id, time - retention);
    sql.prepare("DELETE FROM workflow_uses WHERE workflowId=? AND createdAt<?").run(current.id, time - retention);
    const visible = saveDeliveries(sql, current, source, time - retention);
    if (source.kind === "work") {
      const { item } = source;
      sql.prepare(`DELETE FROM workflow_uses WHERE workflowId=? AND resultId IS NULL
        AND (holderSince IS NOT ? OR botId IS NOT ?)`)
        .run(current.id, item.holder?.since ?? null, item.holder?.botId ?? null);
    }
    return visible;
  });
}

const reviewVersion = `r.version + (SELECT count(*) FROM workflow_outcomes
  WHERE resultId=r.id AND sourceEvent LIKE 'review:%' AND verdict='reversed') AS version`;

function history(sql: DatabaseSync, id: string): HistoryRow[] {
  return sql.prepare(`SELECT r.id, ${reviewVersion}, r.status, r.at, r.revision, r.previousResultId, r.runId, r.deliveryAt,
      r.threadId,r.turnId,r.messageId, v.verdict, v.reasonCode,
      (SELECT SUM(activeMs) FROM workflow_outcomes WHERE resultId=r.id) activeMs,
      (SELECT downstream FROM workflow_outcomes WHERE resultId=r.id AND downstream IS NOT NULL ORDER BY at DESC,seq DESC LIMIT 1) downstream
    FROM workflow_results r LEFT JOIN workflow_outcomes v ON v.seq=(
      SELECT MAX(seq) FROM workflow_outcomes WHERE resultId=r.id AND verdict IS NOT NULL)
    WHERE r.workflowId=? ORDER BY r.at DESC, r.version DESC, r.id`).all(id).map(row => ({
      id: String(row.id), version: Number(row.version), status: String(row.status), at: Number(row.at),
      revision: Number(row.revision), costUsd: null,
      threadId: row.threadId as string | null, turnId: row.turnId as string | null,
      ...(row.messageId != null && row.runId == null ? { messageId: String(row.messageId) } : {}),
      ...(row.previousResultId != null ? { previousResultId: String(row.previousResultId) } : {}),
      ...(row.runId != null ? { runId: String(row.runId) } : {}),
      ...(row.deliveryAt != null ? { deliveryAt: Number(row.deliveryAt) } : {}),
      ...(row.verdict != null ? { verdict: row.verdict as Verdict } : {}),
      ...(row.reasonCode != null ? { reasonCode: String(row.reasonCode) } : {}),
      ...(row.activeMs != null ? { activeMs: Number(row.activeMs) } : {}),
      ...(row.downstream != null ? { downstream: String(row.downstream) } : {}),
    }));
}

const turnKey = (threadId: string, turnId: string) => JSON.stringify([threadId, turnId]);

function allocate(rows: HistoryRow[], binding: WorkflowBinding, usage: readonly UsageRow[], summary: WorkflowSummary) {
  const runs = new Map<string, HistoryRow>();
  const turns = new Map<string, HistoryRow>();
  for (const row of rows) {
    if (row.runId) runs.set(row.runId, row);
    if (row.threadId && row.turnId) turns.set(turnKey(row.threadId, row.turnId), row);
  }
  if (!runs.size && !turns.size) return;
  const distinct = new Map<string, UsageRow>();
  const shares = new Map<string, Map<string, UsageRow>>();
  for (const row of usage) {
    const key = row.turnId ? turnKey(row.threadId, row.turnId) : "row:" + usageRowKey(row);
    if (!distinct.has(key)) distinct.set(key, row);
    const models = shares.get(key) ?? new Map<string, UsageRow>();
    if (!models.has(row.model)) models.set(row.model, row);
    shares.set(key, models);
  }
  const { origin } = binding;
  const assigned = new Map<UsageRow, HistoryRow | null | undefined>();
  function owner(turn: UsageRow) {
    const chain = new Set<UsageRow>();
    let row: UsageRow | undefined = turn;
    while (row && !chain.has(row) && !assigned.has(row)) {
      chain.add(row);
      row = row.parent ? distinct.get(turnKey(row.parent.threadId, row.parent.turnId)) : undefined;
    }
    // Null reserves a trace for a different or unavailable parent. Undefined has no owning run yet.
    let target = row && chain.has(row) ? null : row && assigned.get(row);
    for (const node of [...chain].reverse()) {
      if (target === undefined) {
        const trigger = node.trigger;
        if (trigger.kind === "routine" && trigger.runId) {
          target = origin.kind === "routine" && (!trigger.routineId || trigger.routineId === origin.routineId)
            ? runs.get(trigger.runId) ?? null : null;
        } else if (node.turnId) {
          target = turns.get(turnKey(node.threadId, node.turnId));
        }
      }
      assigned.set(node, target);
    }
    return target;
  }
  for (const [key, turn] of distinct) {
    const result = owner(turn);
    if (!result) continue;
    const charged = new Set<"metered" | "local" | "subscription" | "unknown">();
    for (const share of shares.get(key)!.values()) {
      charged.add(share.billing ?? "unknown");
      if (share.billing !== "metered") continue;
      const cost = share.costUsd;
      if (cost == null || !Number.isFinite(cost) || cost < 0) {
        charged.add("unknown");
        continue;
      }
      if (result.costUsd == null) summary.priced++;
      result.costUsd = (result.costUsd ?? 0) + cost;
      summary.costUsd = (summary.costUsd ?? 0) + cost;
    }
    for (const kind of charged) summary[kind] = (summary[kind] ?? 0) + 1;
  }
}

function view(row: HistoryRow): WorkflowResult {
  const { threadId: _thread, turnId: _turn, ...result } = row;
  return result;
}

type ResultFilter = { matches?: (result: WorkflowResult) => boolean; messageId?: string; runId?: string; resultId?: string };

function emptySummary(hasGaps:boolean) {
  const summary: WorkflowSummary & { hasGaps?: boolean } = {
    ...(hasGaps ? { hasGaps } : {}),
    accepted: 0, reviewed: 0, firstPass: 0, unreviewed: 0, activeMs: 0, costUsd: null, priced: 0,
    revisions: 0, local: 0, subscription: 0, metered: 0, unknown: 0,
  };
  return summary;
}

export function routineResults(store:WorkflowStore,scope:WorkflowScope,id:string,runs:ReadonlySet<string>,
  start:number,end:number,usage:readonly UsageRow[]) {
  const binding=store.requireBinding(scope,id);
  const period=history(store.db,id).filter(row=>row.at>=start && row.at<end);
  const rows=period.filter(row=>row.runId && runs.has(row.runId));
  const incomplete=period.length!==rows.length;
  const summary=emptySummary(false);
  allocate(rows,binding,usage,summary);
  return {rows,incomplete,costUsd:summary.unknown ? null : summary.costUsd};
}

export function readOutcomes(store: WorkflowStore, scope: WorkflowScope, binding: WorkflowBinding,
  usage: readonly UsageRow[] = [], offset = 0, limit = 50,
  filter: string | ResultFilter = {}, visible?: ReadonlySet<string>): WorkflowResults {
  const { current, rows, hasGaps } = store.transaction((sql, time) => {
    const current = store.requireBinding(scope, binding.id);
    const expired = sql.prepare("DELETE FROM workflow_results WHERE workflowId=? AND at<?").run(binding.id, time - retention);
    if (expired.changes) sql.prepare("UPDATE workflows SET hasGaps=1 WHERE id=?").run(binding.id);
    const hasGaps = !!sql.prepare("SELECT hasGaps FROM workflows WHERE id=?").get(current.id)?.hasGaps;
    const rows = history(sql, current.id);
    return { current, rows: visible ? rows.filter(row => visible.has(row.id)) : rows, hasGaps };
  });
  const summary=emptySummary(hasGaps);
  allocate(rows, current, usage, summary);
  for (const [index, row] of rows.entries()) {
    summary.activeMs += row.activeMs ?? 0;
    if (current.origin.kind === "work" && index > 0) {
      summary.revisions = (summary.revisions ?? 0) + 1;
      continue;
    }
    if (row.status !== "completed") continue;
    if (!row.verdict || (row.verdict === "reversed" && current.origin.kind !== "work")) summary.unreviewed++;
    else summary.reviewed++;
    if (row.verdict === "accepted") {
      summary.accepted++;
      if (row.version === 1) summary.firstPass++;
    }
  }
  const start = Math.max(0, offset);
  const { messageId, runId, resultId, matches }: ResultFilter = typeof filter === "string" ? { messageId: filter } : filter;
  const selected = rows.filter(row => (!messageId || row.messageId === messageId) &&
    (!runId || row.runId === runId) && (!resultId || row.id === resultId) && (!matches || matches(row)));
  return { total: selected.length, summary, results: selected.slice(start, start + Math.max(0, Math.min(50, limit))).map(view) };
}

function checkResult(sql: DatabaseSync, workflowId: string, resultId: string, time: number) {
  const row = sql.prepare(`SELECT ${reviewVersion}, r.status, r.at FROM workflow_results r WHERE r.workflowId=? AND r.id=? AND r.at>=?`)
    .get(workflowId, resultId, time - retention);
  if (!row) unavailable();
  return row;
}

export function recordOutcome(store: WorkflowStore, scope: WorkflowScope, binding: WorkflowBinding,
  mutation: WorkflowMutation<OutcomeInput>, usage: readonly UsageRow[] = [], human = false) {
  const { resultId, version, verdict, reasonCode, activeMs } = mutation.input;
  store.command(scope, binding.id, "outcomes", mutation, (sql, time, current) => {
    if (current.origin.kind === "work") throw new WorkflowError(403, "Review this delivery in Work");
    const result = checkResult(sql, current.id, resultId, time);
    if (result.version !== version || result.status !== "completed") stale();
    const prior = sql.prepare(`SELECT verdict,reasonCode FROM workflow_outcomes
      WHERE resultId=? AND verdict IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(resultId);
    if (verdict !== "reversed" && prior?.verdict === verdict && prior.reasonCode === (reasonCode ?? null)) return resultId;
    const reviewed = prior !== undefined && prior.verdict !== "reversed";
    if (verdict === "reversed" ? !reviewed : reviewed) stale();
    const measured = activeMs == null ? null : Math.max(0, Math.min(activeMs, time - Number(result.at)));
    const saved = sql.prepare(`INSERT INTO workflow_outcomes(resultId,sourceEvent,actor,verdict,reasonCode,activeMs,at)
      VALUES(?,?,?,?,?,?,?)`).run(resultId, `review:${version}:${verdict}`, scope.actor, verdict, reasonCode ?? null, measured, time);
    noteReview(sql,current.id,mutation.input,saved.lastInsertRowid,human);
    return resultId;
  });
  return readOutcomes(store, scope, binding, usage);
}

export function recordDownstream(store: WorkflowStore, scope: WorkflowScope, binding: WorkflowBinding,
  event: { resultId: string; eventId: string; state: string; at: number }) {
  store.transaction((sql, time) => {
    store.requireBinding(scope, binding.id);
    const result = checkResult(sql, binding.id, event.resultId, time);
    if (event.at < Number(result.at) || event.at > time) stale();
    sql.prepare(`INSERT INTO workflow_outcomes(resultId,sourceEvent,downstream,at) VALUES(?,?,?,?)
      ON CONFLICT(resultId,sourceEvent) DO NOTHING`).run(event.resultId, "downstream:" + event.eventId, event.state, event.at);
  });
}
