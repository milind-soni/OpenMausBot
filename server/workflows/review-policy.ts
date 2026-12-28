import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OutcomeInput, ReviewAction, ReviewInput, ReviewPlan, WorkflowMutation, WorkflowResult } from "../../shared/workflows.ts";
import type { RoutineRun } from "../routines.ts";
import type { WorkflowAccess } from "./access.ts";
import { WorkflowError, type WorkflowBinding, type WorkflowStore } from "./store.ts";

const recent = 30 * 86_400_000;
const checks = ["uncertain answers", "conflicting or invalid results", "a separate sample of exclusions", "requested approvals"];
const digest = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");

export interface ReviewSource { stepId: string; material?: string }
type Policy = {stepId:string; material:string; cohort:string; version:number; auditRate:number|null; reason:string|null};
type Access = WorkflowAccess & {store:WorkflowStore; binding:WorkflowBinding; source:ReviewSource; visible:ReadonlySet<string>};

function denied(): never {
  throw new WorkflowError(403, "Review changes unavailable.");
}

function stale(): never {
  throw new WorkflowError(409, "Review settings changed. Refresh and try again.");
}

function policy(sql:DatabaseSync, id:string, source:ReviewSource): Policy {
  const row = sql.prepare("SELECT * FROM workflow_review_policy WHERE workflowId=?").get(id) as Policy | undefined;
  const {stepId, material = ""} = source;
  if (row && row.material===material && row.stepId===stepId) return row;
  const next = {stepId,material,cohort:randomUUID(),version:(row?.version ?? 0)+1,auditRate:null,
    reason:row ? "The step or its permissions changed. Collect fresh reviews." : null};
  sql.prepare(`INSERT INTO workflow_review_policy(workflowId,stepId,material,cohort,version,reason)
    VALUES(?,?,?,?,?,?) ON CONFLICT(workflowId) DO UPDATE SET stepId=excluded.stepId,
      material=excluded.material,cohort=excluded.cohort,version=excluded.version,reason=excluded.reason,auditRate=NULL`)
    .run(id,stepId,material,next.cohort,next.version,next.reason);
  return next;
}

function reset(sql:DatabaseSync, id:string, reason:string) {
  sql.prepare(`UPDATE workflow_review_policy SET auditRate=NULL, reason=?, version=version+1, cohort=?
    WHERE workflowId=?`).run(reason,randomUUID(),id);
}

function measure(sql:DatabaseSync, id:string, row:Policy, at:number) {
  const counts = sql.prepare(`SELECT COUNT(*) reviewed, COUNT(*) FILTER(WHERE o.verdict='accepted') firstPass
    FROM workflow_review_runs a JOIN workflow_results r ON r.id=a.resultId AND r.workflowId=a.workflowId
    JOIN workflow_outcomes o ON o.seq=a.humanReview AND o.resultId=r.id
    WHERE a.workflowId=? AND a.cohort=? AND r.status='completed' AND r.at BETWEEN ? AND ?
      AND o.at BETWEEN r.at AND ? AND o.actor IS NOT NULL AND o.verdict IN ('accepted','changes')
      AND r.version=1 AND r.previousResultId IS NULL`).get(id,row.cohort,at-recent,at,at)!;
  const reviewed=Number(counts.reviewed), firstPass=Number(counts.firstPass);
  const eligible=!!row.material && reviewed>=30 && firstPass*100>=reviewed*95;
  if (row.auditRate && !eligible) {
    row.reason="Recent reviews no longer meet the threshold. Review every result.";
    row.auditRate=null;
    row.version++;
    sql.prepare("UPDATE workflow_review_policy SET version=?,auditRate=NULL,reason=? WHERE workflowId=?")
      .run(row.version,row.reason,id);
  }
  return {reviewed,firstPass,eligible};
}

// Pin trust at dispatch. Reconciliation alone cannot prove which model or permissions a historical run used.
export function beginReviewRun(store:WorkflowStore, id:string, source:ReviewSource, run:RoutineRun) {
  if (!run.threadId) return;
  store.transaction((sql,at)=>{
    const row = policy(sql,id,source);
    if (!row.material) return;
    measure(sql,id,row,at);
    sql.prepare(`INSERT INTO workflow_review_runs(workflowId,runId,threadId,cohort,version,createdAt)
      VALUES(?,?,?,?,?,?) ON CONFLICT(workflowId,runId) DO NOTHING`)
      .run(id,run.id,run.threadId!,row.cohort,row.version,at);
  });
}

type Output = Pick<RoutineRun,"id"|"status"|"output"|"attention"|"asked"|"error"|"partial"|"denials"|"threadId"|"checkKey">;
function category(step:string, run:Output) {
  const text=run.output?.trim();
  if (run.status!=="completed" || !text || run.partial || run.attention || run.asked || run.error ||
      run.denials?.length || run.checkKey!=null) return "exception";
  if (step==="classification") {
    if (/^exclude$/i.test(text)) return "excluded";
    return /^(keep|downrank)$/i.test(text) ? "ordinary" : "exception";
  }
  if (step!=="summary" && step!=="draft") return "exception";
  if (!/^\p{L}[^\r\n]{8,1998}[.!]$/u.test(text) ||
      /[?？]|\b(?:ask|conflict\w*|unknown|unclear|uncertain|unsure|invalid|missing|cannot|unable|error|maybe|possibly|incomplete|review|exclude\w*)\b/i.test(text))
    return "exception";
  return "ordinary";
}

export function selected(resultId:string, excluded:boolean, rate:number) {
  return parseInt(digest(excluded ? "excluded" : "ordinary",resultId).slice(0,8),16) / 2**32 < rate;
}

export function reviewRecorder(sql:DatabaseSync, id:string) {
  const rows=sql.prepare(`SELECT p.stepId,p.auditRate,p.version=a.version current,
      a.runId,a.threadId,a.resultId,a.outputDigest
    FROM workflow_review_runs a JOIN workflow_review_policy p USING(workflowId,cohort)
    WHERE a.workflowId=?`).all(id);
  if (!rows.length) return;
  const recorded=new Map(rows.map(row=>[String(row.runId),row]));
  const save=sql.prepare(`UPDATE workflow_review_runs SET resultId=?,category=?,sampled=?,outputDigest=?
    WHERE workflowId=? AND runId=? AND resultId IS NULL`);
  return (resultId:string,run:Output)=>{
    const row=recorded.get(run.id);
    if (!row) return;
    const label=category(String(row.stepId),run);
    const outputDigest=digest(run.threadId,run.status,run.output,label);
    if (row.resultId) {
      if (row.resultId!==resultId || row.outputDigest!==outputDigest) {
        reset(sql,id,"A recorded result changed. Review every result.");
        recorded.clear();
      }
      return;
    }
    if (run.threadId!==row.threadId) return;
    const sampled = row.current && row.auditRate && label!=="exception"
      ? Number(selected(resultId,label==="excluded",Number(row.auditRate))) : null;
    save.run(resultId,label,sampled,outputDigest,id,run.id);
  };
}

export function noteReview(sql:DatabaseSync, id:string, input:OutcomeInput, seq:number|bigint, human:boolean) {
  if (input.verdict==="reversed" || input.verdict==="rejected" || /^(serious|severe|critical)$/.test(input.reasonCode ?? "")) {
    reset(sql,id,input.verdict==="reversed" ? "A review was reversed. Review every result." : "A serious issue requires full review.");
  } else if (human && input.version===1) {
    sql.prepare("UPDATE workflow_review_runs SET humanReview=? WHERE workflowId=? AND resultId=? AND humanReview IS NULL")
      .run(seq,id,input.resultId);
  }
}

function inspect(access:Access, at:number) {
  const {store,scope,binding,source} = access;
  const {id,revision} = store.requireBinding(scope,binding.id);
  if (binding.revision!==revision) stale();
  const row=policy(store.db,id,source);
  const evidence=measure(store.db,id,row,at);
  const fingerprint=digest(id,revision,row.stepId,row.cohort,row.version,evidence);
  const canEdit=access.canEdit && binding.owner===scope.actor && !!row.material;
  const mode:ReviewPlan["mode"]=row.auditRate===0.5 ? "sampled" : row.auditRate ? "exceptions" : "full";
  const reason=mode!=="full" ? "Only future results use the selected audit rate." :
    evidence.eligible ? "This step qualifies for fewer checks. Every result still gets review until you choose." :
    row.reason ?? (!row.material ? "This step needs full review." : "Collect 30 reviews in 30 days with at least 95% accepted on the first pass.");
  const plan:ReviewPlan = {stepId:row.stepId,fingerprint,revision,canEdit,...evidence,checks,
    mode,required:true,reason,canFlag:false,auditRate:row.auditRate ?? 0.2};
  const result=store.db.prepare(`SELECT r.status,a.sampled,a.category,a.version,a.cohort,
    EXISTS(SELECT 1 FROM workflow_outcomes o WHERE o.resultId=r.id AND o.sourceEvent='quality:flag') flagged
    FROM workflow_results r LEFT JOIN workflow_review_runs a ON a.workflowId=r.workflowId AND a.resultId=r.id
    WHERE r.workflowId=? AND r.id=?`);
  return (resultId?:string):ReviewPlan=>{
    if (!resultId) return plan;
    const found=access.visible.has(resultId) && result.get(id,resultId);
    if (!found) throw new WorkflowError(404,"Unknown workflow result");
    const current=mode!=="full" && found.version===row.version && found.cohort===row.cohort;
    const required=!current || found.status!=="completed" || found.sampled!==0 || !!found.flagged;
    const detail=current ? found.category==="exception" ? "This result needs an extra check." :
      required ? "This result was selected for audit." : "This result was outside the audit sample." : reason;
    return {...plan,resultId,required,reason:detail,canFlag:found.status==="completed" && !found.flagged};
  };
}

export function reviewFor(access:Access, resultId?:string) {
  return access.store.transaction((_,at)=>inspect(access,at)(resultId));
}

export function attachReview(access:Access, results:WorkflowResult[]) {
  access.store.transaction((_,at)=>{
    const read=inspect(access,at);
    if (read().mode==="full") return;
    for (const result of results) result.reviewRequired=read(result.id).required;
  });
}

export function changeReview(access:Access, action:ReviewAction, mutation:WorkflowMutation<ReviewInput>) {
  const {scope,binding,store}=access;
  const {stepId,fingerprint,resultId,auditRate}=mutation.input;
  const before=reviewFor(access,resultId);
  if (action!=="flag-review" && !before.canEdit) denied();
  store.command(scope,binding.id,action,mutation,(sql,at,{id})=>{
    const plan=inspect(access,at)(resultId);
    if (stepId!==plan.stepId || fingerprint!==plan.fingerprint) stale();
    if (action==="flag-review") {
      if (!resultId || !plan.canFlag) denied();
      sql.prepare("INSERT INTO workflow_outcomes(resultId,sourceEvent,actor,at) VALUES(?,'quality:flag',?,?)")
        .run(resultId,scope.actor,at);
      reset(sql,id,"A reviewer flagged a serious issue. Review every result.");
    } else {
      if (!plan.canEdit || (action==="set-review" && !plan.eligible)) denied();
      if (action==="set-review" && plan.mode!=="full") stale();
      sql.prepare("UPDATE workflow_review_policy SET version=version+1,auditRate=?,reason=NULL WHERE workflowId=?")
        .run(action==="set-review" ? auditRate ?? 0.2 : null,id);
    }
    return fingerprint;
  });
  return reviewFor(access,resultId);
}
