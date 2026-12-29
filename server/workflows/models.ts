import { randomUUID } from "node:crypto";
import type { ModelChoice, ModelReport } from "../../shared/workflows.ts";
import type { ModelSelection } from "../contracts.ts";
import type { Routine, RoutineManager, RoutineRequestCommit } from "../routines.ts";
import { hashText } from "../skill-ownership/sections.ts";
import { appendRevision } from "./compare.ts";
import { estimatedTestCost, holdout, measurePair, rubric, type Candidate } from "./model-sample.ts";
import { resetReview } from "./review-policy.ts";
import { canonical, REVIEW_RETENTION_MS, WorkflowError, type WorkflowBinding, type WorkflowScope, type WorkflowStore } from "./store.ts";

type Commit = RoutineRequestCommit & {action:"update"};
export interface ModelAccess {
  scope:WorkflowScope;
  routine:Routine;
  manager:RoutineManager;
  baseline:Candidate;
  alternatives:Candidate[];
  material:string;
  busy:boolean;
  candidate(selection:ModelSelection):Candidate|undefined;
  update(selection:ModelSelection|null,commit:Commit):Routine|null;
}
type Compare={routineId:string;alternative?:ModelChoice;fingerprint?:string;requestId?:string};
type Use={routineId:string;requestId:string;fingerprint:string;undo:boolean};
type Change={commit:Commit;input:Use;revision:number;before:number;after?:number;report:string;version:string};
type Context=ModelAccess & {store:WorkflowStore;binding:WorkflowBinding};
const digest=(...values:unknown[])=>hashText(canonical(values));
function stale():never { throw new WorkflowError(409,"Model comparison changed. Refresh and try again."); }
function selection({instanceId,model,effort}:ModelChoice):ModelSelection {
  return {instanceId,model,...(effort && {effort})};
}

function reportFor(ctx:Context,id:string):ModelReport|undefined {
  const row=ctx.store.db.prepare(`SELECT report FROM workflow_model_reports
    WHERE workflowId=? AND actor=? AND id=? AND createdAt>=?`)
    .get(ctx.binding.id,ctx.scope.actor,id,ctx.store.now()-REVIEW_RETENTION_MS);
  if(row) return JSON.parse(String(row.report));
}

function settle(ctx:Context,record:Change) {
  const {scope,routine,manager,store,binding}=ctx;
  const {commit,input,revision}=record;
  const receipt=manager.routineRequestReceipt(commit.requestId);
  if(!receipt || receipt.resultId!==routine.id || receipt.action!=="update" || receipt.messageId!==binding.id ||
    receipt.botId!==routine.botId || receipt.fingerprint!==commit.fingerprint || receipt.threadId!==commit.threadId) stale();
  record.after=Math.max(receipt.appliedAt,record.before+1);
  const superseded=record.after!==routine.updatedAt || record.version!==ctx.baseline.version || binding.revision!==revision;
  if(superseded) delete record.after;
  const ref=canonical(record);
  store.completeEffect(scope,binding.id,"use-model",{requestId:input.requestId,expectedRevision:revision,input},ref,(db,time)=>{
    if(!superseded) {
      const current=store.rule(scope,binding.id);
      appendRevision(db,time,binding.id,revision,{...current,modelFingerprint:ctx.baseline.version});
    }
    resetReview(db,binding.id,"Model selection changed. Review every result.");
    return ref;
  });
  manager.forgetRoutineRequestReceipt(commit);
}

function latestChange(ctx:Context) {
  const {store,scope,binding}=ctx;
  const row=store.db.prepare(`SELECT resultRef,status FROM workflow_commands WHERE workflowId=? AND tenant=? AND actor=?
    AND operation='use-model' ORDER BY rowid DESC LIMIT 1`).get(binding.id,scope.tenant,scope.actor);
  if(!row) return;
  const record:Change=JSON.parse(String(row.resultRef));
  if(row.status==="pending" && ctx.manager.routineRequestReceipt(record.commit.requestId)) {
    settle(ctx,record);
    ctx.binding=store.requireBinding(scope,binding.id);
  }
  if(record.after===ctx.routine.updatedAt && record.revision+1===ctx.binding.revision && record.version===ctx.baseline.version)
    return record;
}

function snapshot(ctx:Context,choice?:Candidate) {
  return digest("direct-employer-v3",ctx.scope,ctx.binding,ctx.routine.updatedAt,ctx.material,ctx.baseline.version,
    ctx.routine.modelSelection,choice?.version,holdout,rubric);
}

function inspect(ctx:Context,alternative?:Candidate) {
  const {store,binding,scope,routine,baseline,alternatives}=ctx;
  const key=snapshot(ctx,alternative);
  const row=store.db.prepare(`SELECT id,report FROM workflow_model_reports
    WHERE workflowId=? AND actor=? AND snapshot=? AND createdAt>=? ORDER BY rowid DESC LIMIT 1`)
    .get(binding.id,scope.actor,key,store.now()-REVIEW_RETENTION_MS);
  const previous:ModelReport|undefined=row && JSON.parse(String(row.report));
  const a=baseline.metered && estimatedTestCost(baseline.choice.model);
  const b=alternative?.metered && estimatedTestCost(alternative.choice.model);
  const report:ModelReport={
    routineId:routine.id,current:baseline.choice,override:routine.modelSelection?baseline.choice:null,
    alternatives:alternatives.map(item=>item.choice),alternative:alternative?.choice,
    fingerprint:digest(key,row?.id),caseCount:holdout.length,estimatedUsd:typeof a==="number" && typeof b==="number" ? a+b : null,
    canRun:!!alternative,canApply:!!previous?.recommend && !ctx.busy,canUndo:false,recommend:!!previous?.recommend,
    reason:ctx.busy ? "Wait for active runs to finish before switching." : previous?.reason ??
      (alternative ? "Only synthetic lead labels are tested. Tool use is untested." : "No eligible alternative is connected."),
    results:previous?.results,
  };
  return {report,key,id:row?.id as string|undefined};
}

function matches(a:ModelChoice,b:ModelChoice) {
  return a.model===b.model && a.instanceId===b.instanceId && a.provider===b.provider && a.effort===b.effort;
}

function reversal(ctx:Context,change?:Change) {
  if(!change || change.input.undo || ctx.busy) return;
  const prior=reportFor(ctx,change.report);
  if(!prior?.alternative || !matches(prior.alternative,ctx.baseline.choice)) return;
  const before=ctx.candidate(selection(prior.current));
  if(!before || !matches(before.choice,prior.current)) return;
  const original={...ctx,baseline:before,binding:{...ctx.binding,revision:change.revision},
    routine:{...ctx.routine,updatedAt:change.before,modelSelection:prior.override?selection(prior.override):undefined}};
  const saved=inspect(original,ctx.baseline);
  if(saved.id!==change.report) return;
  return {target:before,override:prior.override?selection(prior.override):null};
}

function preview(ctx:Context,selected?:ModelChoice) {
  const last=latestChange(ctx);
  const {alternatives}=ctx;
  const pick=selected ? alternatives.find(item=>matches(item.choice,selected))??stale() :
    alternatives.find(item=>inspect(ctx,item).id)??alternatives[0];
  const {report}=inspect(ctx,pick);
  report.canUndo=!!reversal(ctx,last);
  return report;
}

function context(store:WorkflowStore,access:ModelAccess,link:boolean):Context {
  const {scope,routine}=access;
  const origin={kind:"routine",routineId:routine.id} as const;
  const binding=store.find(scope,origin) ?? (link && store.bind(scope,origin,{owner:scope.actor,botId:routine.botId}));
  if(!binding || binding.owner!==scope.actor || binding.botId!==routine.botId) stale();
  const rule=store.rule(scope,binding.id);
  if(rule.activeLessonId || rule.draft || rule.ruleFingerprint ||
    store.db.prepare("SELECT 1 FROM workflow_authorities WHERE workflowId=? AND cleared=0 AND usedBy IS NULL")
      .get(binding.id)) stale();
  return {...access,binding,store};
}

export async function evaluateModels(store:WorkflowStore,resolve:()=>ModelAccess,input:Compare):Promise<ModelReport> {
  const ctx=context(store,resolve(),!input.fingerprint);
  const {alternative,requestId,fingerprint}=input;
  if(!fingerprint) return preview(ctx,alternative);
  if(!requestId || !alternative) stale();
  const view=preview(ctx,alternative);
  const picked=ctx.alternatives.find(item=>matches(item.choice,alternative))??stale();
  const {scope,binding,baseline}=ctx;
  const key=snapshot(ctx,picked);
  const intent=[scope,binding.id,"compare-models",{expectedRevision:binding.revision,requestId,input}] as const;
  if(view.fingerprint!==fingerprint) {
    const row=store.db.prepare(`SELECT resultRef FROM workflow_commands WHERE workflowId=? AND actor=? AND tenant=?
      AND requestId=? AND operation='compare-models' AND status='complete'`).get(binding.id,scope.actor,scope.tenant,requestId);
    if(!row || digest(key,row.resultRef)!==view.fingerprint || store.beginEffect(...intent).status!=="complete") stale();
    return view;
  }
  if(store.db.prepare(`SELECT 1 FROM workflow_commands WHERE workflowId=? AND operation='compare-models'
    AND status='pending' AND createdAt>=?`).get(binding.id,store.now()-120_000)) stale();
  if(store.beginEffect(...intent).status!=="new") stale();
  function verify() {
    const fresh=context(store,resolve(),false);
    const target=fresh.alternatives.find(item=>matches(item.choice,picked.choice))??stale();
    if(snapshot(fresh,target)!==key) stale();
  }
  const id=randomUUID();
  try {
    const result=await measurePair(baseline,picked,verify);
    verify();
    const report={...view,...result,fingerprint:digest(key,id),canApply:result.recommend && !ctx.busy};
    store.completeEffect(...intent,id,(db,now)=>{
      db.prepare("DELETE FROM workflow_model_reports WHERE createdAt<?").run(now-REVIEW_RETENTION_MS);
      db.prepare("INSERT INTO workflow_model_reports(id,workflowId,actor,snapshot,report,createdAt) VALUES(?,?,?,?,?,?)")
        .run(id,binding.id,scope.actor,key,JSON.stringify(report),now);
      return id;
    });
  } catch(error) {
    store.completeEffect(...intent,"failed");
    throw error;
  }
  return preview(context(store,resolve(),false),alternative);
}

export function useModel(store:WorkflowStore,resolve:()=>ModelAccess,input:Use):ModelReport {
  const ctx=context(store,resolve(),false);
  const last=latestChange(ctx);
  const {scope,binding,routine}=ctx;
  if(last?.input.requestId===input.requestId) {
    if(canonical(last.input)!==canonical(input)) stale();
    return preview(ctx);
  }
  const options=ctx.alternatives.length?ctx.alternatives:[undefined];
  const selected=options.map(item=>inspect(ctx,item)).find(({report})=>report.fingerprint===input.fingerprint)??stale();
  const undo=input.undo?reversal(ctx,last):undefined;
  if(input.undo ? !undo : !selected.report.canApply || !selected.id || !selected.report.alternative) stale();
  const target=undo?.target??ctx.alternatives.find(item=>matches(item.choice,selected.report.alternative!))??stale();
  const commit:Commit={requestId:"model:"+randomUUID(),messageId:binding.id,threadId:"workflow:model",botId:routine.botId,
    action:"update",fingerprintVersion:1,fingerprint:digest(input,target.version)};
  const record:Change={commit,input,revision:binding.revision,before:routine.updatedAt,report:undo?last!.report:selected.id!,version:target.version};
  const request={requestId:input.requestId,expectedRevision:binding.revision,input};
  if(store.beginEffect(scope,binding.id,"use-model",request,canonical(record)).status!=="new") stale();
  if(!ctx.update(undo?undo.override:selection(target.choice),commit)) stale();
  const fresh=context(store,resolve(),false);
  settle(fresh,record);
  return preview(context(store,resolve(),false));
}
