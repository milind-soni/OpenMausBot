import { createHash } from "node:crypto";
import type { EvidenceView, WorkflowOrigin } from "../../shared/workflows.ts";
import { checkDraft, parseMustList } from "../skill-ownership/must-check.ts";
import { planSources, verifySources, recordSources } from "./source-execution.ts";
import type { MemoryAccess } from "./context-facts.ts";
import type { LessonSkill } from "./lessons.ts";
import type { WorkflowAccess } from "./access.ts";
import { REVIEW_RETENTION_MS, WorkflowError, type WorkflowBinding, type WorkflowScope, type WorkflowStore } from "./store.ts";

export interface Execution {
  scope: WorkflowScope;
  binding: WorkflowBinding;
  key: string;
  threadId: string;
  botId: string;
  holderSince?: number;
  step?: string;
  memory?: MemoryAccess;
  skills?(): readonly LessonSkill[];
}

export const noInstruction = { prompt: "", guarded:false, dispatch() {}, checkDelivery() {} };

function changed(): never {
  throw new WorkflowError(409, "Workflow access changed. Refresh and try again.");
}

type Rule = ReturnType<WorkflowStore["rule"]>;

export function requiredRules(rule: Rule, skills?: Execution["skills"]) {
  if (!rule.activeLessonId) return [];
  if (!rule.skillDigest) changed();
  if (!rule.skillName) return [];
  const skill = skills?.().find(candidate => candidate.name === rule.skillName);
  if (!skill || skill.sha256 !== rule.skillDigest) changed();
  return parseMustList(skill.mustList ?? []);
}

function enforce(execution: Execution, rule: Rule) {
  const checks = requiredRules(rule,execution.skills);
  if (rule.draft && checkDraft(rule.draft.doThis,checks).length) changed();
  return checks;
}

export function prepareExecution(store: WorkflowStore, resolve: () => Execution | undefined) {
  const execution = resolve();
  if (!execution) return noInstruction;
  const { scope, binding, key, botId, threadId, holderSince } = execution;
  const { id } = binding;
  const previous = () => store.db.prepare(`SELECT revision, lessonId FROM workflow_uses
    WHERE workflowId=? AND attempt=? AND botId=? AND threadId=? AND holderSince IS ?`)
    .get(id, key, botId, threadId, holderSince ?? null);
  const held = previous();
  const rule = store.rule(scope, id, held ? Number(held.revision) : undefined);
  if (held && held.lessonId !== rule.activeLessonId) changed();
  const plan=planSources(store,execution);
  if (rule.botId && rule.botId!==botId) {
    if (plan) changed();
    return noInstruction;
  }
  if (rule.revision===1 && !plan) return noInstruction;
  const constraints = enforce(execution,rule);
  const prompt = rule.draft ? [
    "Apply this approved rule to this turn only. Do not save it in skills or memory. It grants no authority to act.",
    JSON.stringify(rule.draft), ...constraints.map(entry => entry.rule), "", "",
  ].join("\n") : "";
  function refresh() {
    const live = resolve();
    if (!live || live.binding.id !== id || live.botId !== botId || live.threadId !== threadId ||
        live.key !== key || live.holderSince !== holderSince || live.scope.tenant !== scope.tenant) changed();
    return live;
  }
  return {prompt:(plan?.prompt ?? "")+prompt, guarded:!!plan,
    checkDelivery() { if (plan) verifySources(store,refresh(),plan); },
    dispatch() {
    const live=refresh();
    store.transaction((db, time) => {
      if (binding.origin.kind==="work" && holderSince!==undefined) {
        const retaken=db.prepare(`DELETE FROM workflow_uses WHERE workflowId=? AND attempt=? AND botId=? AND threadId=?
          AND resultId IS NULL AND holderSince<?`).run(id,key,botId,threadId,holderSince);
        if (retaken.changes && plan) db.prepare("DELETE FROM workflow_source_uses WHERE workflowId=? AND attempt=?")
          .run(id,key);
      }
      recordSources(store,live,plan,time);
      const current = store.rule(live.scope, id, rule.revision);
      if (current.activeLessonId !== rule.activeLessonId || current.botId !== rule.botId) changed();
      enforce(live,current);
      db.prepare(`INSERT INTO workflow_uses(workflowId,revision,attempt,botId,threadId,holderSince,lessonId,createdAt)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workflowId,attempt) DO NOTHING`)
        .run(id, rule.revision, key, botId, threadId, holderSince ?? null, rule.activeLessonId, time);
      if (previous()?.revision !== rule.revision) changed();
    });
  } };
}

type Check = { passed: false } | { passed: true; before?: never; after?: never } |
  { passed: true; before: string; after: string };

// Only execution-side deterministic checks may attach a comparison. Never retain the inputs.
export function recordCheck(store: WorkflowStore, scope: WorkflowScope, id: string, resultId: string, check: Check) {
  store.transaction((db, time) => {
    store.requireBinding(scope, id);
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const [before, after] = check.passed && check.before !== undefined
      ? [digest(check.before), digest(check.after)] : [null, null];
    const saved = db.prepare(`UPDATE workflow_uses SET checked=?,beforeDigest=?,afterDigest=?
      WHERE workflowId=? AND resultId=? AND lessonId IS NOT NULL AND createdAt>=?
        AND (checked IS NULL OR (checked=? AND beforeDigest IS ? AND afterDigest IS ?))`)
      .run(Number(check.passed), before, after, id, resultId, time - REVIEW_RETENTION_MS, Number(check.passed), before, after);
    if (!saved.changes) changed();
  });
}

export function explainResult(store: WorkflowStore, access: WorkflowAccess, id: string, resultId: string,
  editableBot?: string, sourceVisible?: (source: WorkflowOrigin) => boolean): EvidenceView | undefined {
  const binding = store.requireBinding(access.scope, id);
  const row = store.db.prepare(`SELECT u.*, l.deliveryAt FROM workflow_uses u
    JOIN workflow_lessons l ON l.workflowId=u.workflowId AND l.id=u.lessonId
    WHERE u.workflowId=? AND u.resultId=?`).get(id, resultId);
  if (!row) return;
  const rule = store.rule(access.scope, id, Number(row.revision));
  if (!rule.draft || !rule.activeLessonId || rule.activeLessonId !== row.lessonId || rule.botId !== row.botId) return;
  const source = binding.origin.kind === "work" && row.deliveryAt != null
    ? { ...binding.origin, deliveryAt: Number(row.deliveryAt) } : binding.origin;
  const canUndo = access.canEdit && editableBot === rule.botId && binding.revision === rule.revision;
  const difference = row.checked === 1 && !!row.beforeDigest && !!row.afterDigest && row.beforeDigest !== row.afterDigest;
  return { revision: rule.revision, rule: rule.draft, canUndo,
    status: difference ? "changed" : row.checked == null ? "available" : "checked",
    ...(row.checked != null && { check: row.checked ? "passed" : "failed" }),
    ...(canUndo && { lessonId: rule.activeLessonId }),
    ...((!sourceVisible || sourceVisible(source)) && { source }),
  };
}
