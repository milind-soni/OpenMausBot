import { randomUUID } from "node:crypto";
import type { MergePreview, MergeReceipt, WeeklyJob, WeeklyView } from "../../shared/workflows.ts";
import type { Routine, RoutineManager, RoutineRequestCommit, RoutineRun } from "../routines.ts";
import type { UsageRow } from "../usage-ledger.ts";
import { decisionKey, type WeeklyLine } from "./decisions.ts";
import { routineResults } from "./outcomes.ts";
import { canonical, WorkflowError, type WorkflowBinding, type WorkflowScope, type WorkflowStore } from "./store.ts";

export const WEEK = 7*86400000;
type Pair = {keepId:string; pauseId:string};
type Change = Pair & {requestId:string; fingerprint:string} | {requestId:string; undoId:string};
type Commit = RoutineRequestCommit & {action:"pause"|"resume"};
export type PortfolioSource = {
  scope:WorkflowScope; binding:WorkflowBinding; routine:Routine; runs:RoutineRun[];
  owner:string; canEdit:boolean; department?:string; departmentKey?:string; sources:string[]; material?:string;
  blocked?:boolean; pending?:boolean;
};
export type PortfolioAccess = {
  tenant:string; actor:string; store:WorkflowStore; usage:readonly UsageRow[]; jobs:PortfolioSource[];
  manager:RoutineManager;
  update(routine:Routine,enabled:boolean,request:Commit):Routine|null;
};

function unavailable():never { throw new WorkflowError(404,"Schedule unavailable"); }
function stale():never { throw new WorkflowError(409,"Schedules changed. Refresh and try again."); }
function owned(access:PortfolioAccess,id:string) {
  const source=access.jobs.find(job=>job.routine.id===id) ?? unavailable();
  const {scope,binding}=source;
  const current=access.store.requireBinding(scope,binding.id);
  if (scope.actor!==access.actor || scope.tenant!==access.tenant || current.origin.kind!=="routine" ||
      current.origin.routineId!==id) unavailable();
  if (current.owner!==scope.actor || !source.canEdit) throw new WorkflowError(403,"Only the owner can change this schedule.");
  if (current.revision!==binding.revision) stale();
  return source;
}

function definition(source:PortfolioSource) {
  const {id:_id,updatedAt:_at,createdAt:_created,editedAt:_edited,enabled:_on,nextRunAt:_next,
    weekRuns:_week,warning:_warning,failureStreak:_fails,noStartStreak:_starts,lastReportedThreadId:_last,
    skippedRuns:_skips,lastSkippedAt:_skip,signedOut:_out,...settings}=source.routine;
  return decisionKey(canonical([source.scope,source.binding.owner,source.departmentKey,source.material,source.sources,settings]));
}

type Reader=Pick<PortfolioAccess,"store"|"manager"|"usage">;
function busy(access:Reader,source:PortfolioSource) {
  return access.manager.checkInProgress(source.routine.id) ||
    source.runs.some(r=>["queued","running","waiting"].includes(r.status) || r.report?.state==="pending");
}

function changeInProgress(access:Reader,source:PortfolioSource) {
  return !!access.store.db.prepare(`SELECT 1 FROM workflow_commands WHERE tenant=? AND workflowId=?
    AND status='pending' AND operation NOT IN ('merge','toggle-weekly')`).get(source.scope.tenant,source.binding.id);
}

function assess(access:Reader,source:PortfolioSource,start:number) {
  const {store}=access;
  const {scope,routine:r,binding,runs,owner,department}=source;
  const end=start+WEEK;
  const byId=new Map(runs.map(run=>[run.id,run]));
  const {rows,costUsd,incomplete}=routineResults(store,scope,binding.id,new Set(byId.keys()),start,end,access.usage);
  const cycles=new Set<number>(), reviewedCycles=new Set<number>();
  let reviewed=0,accepted=0,activeMs=0,downstream=0,quiet=false,failures=0;
  for(const row of rows) {
    const run=byId.get(row.runId!)!;
    activeMs+=row.activeMs ?? 0;
    if (row.downstream) downstream++;
    if (row.status!=="completed") { failures++; continue; }
    const graded=!!row.verdict && row.verdict!=="reversed";
    if (graded) reviewed++;
    if (row.verdict==="accepted") accepted++;
    if (run.manual || (run.triggerSource && run.triggerSource!=="schedule") ||
        run.routineRevision!==r.updatedAt || row.revision!==binding.revision || run.scheduledFor<start ||
        run.scheduledFor>=end || run.partial || run.denials?.length) continue;
    if (run.report?.state==="quiet") quiet=true;
    cycles.add(run.scheduledFor);
    if (graded) reviewedCycles.add(run.scheduledFor);
  }
  const reported=new Set(rows.map(row=>row.runId));
  const interrupted=runs.some(run=>{
    const at=run.finishedAt ?? run.scheduledFor;
    return at>=start && at<end && (run.status!=="completed" || run.partial || run.denials?.length || !reported.has(run.id));
  });
  const blockers:string[]=[];
  if (incomplete || interrupted) blockers.push("Incomplete run history this week");
  if (!binding.owner || !owner) blockers.push("Owner unavailable");
  const inUse=busy(access,source);
  if (inUse) blockers.push("Run in progress");
  if (source.pending) blockers.push("Pending Work");
  if (source.blocked || r.signedOut) blockers.push("Check sources or access");
  const writing=changeInProgress(access,source);
  if (writing) blockers.push("Change in progress");
  if (failures || r.checkTrouble || r.failureStreak) blockers.push("Check failed runs");
  const canEdit=source.canEdit && scope.actor===binding.owner && !inUse && !source.pending && !source.blocked && !writing;
  const checked=(r.checks?.length || r.script) && r.checkedAt && r.checkedAt>=start && r.checkedAt<end && !r.checkTrouble && !r.signedOut;
  const schedule=r.schedule;
  const seasonal=schedule.type==="once" || schedule.type==="event" || schedule.type==="limit_reset" ||
    (schedule.type==="daily" && schedule.weekdays.length<4) ||
    (schedule.type==="interval" && (schedule.everyMinutes>2520 || !!schedule.endsAt)) ||
    (schedule.type==="cron" && cycles.size<4);
  const kept=!!store.db.prepare(`SELECT 1 FROM workflow_commands WHERE tenant=? AND actor=? AND workflowId=?
    AND operation='keep-weekly' AND resultRef=? AND createdAt>=?`)
    .get(scope.tenant,scope.actor,binding.id,canonical([r.updatedAt,binding.revision]),start);
  const enough=reviewedCycles.size>=4 && reviewedCycles.size>=cycles.size*0.75;
  const job:WeeklyJob={id:r.id,botId:r.botId,name:r.name,objective:r.prompt.split(/\r?\n/,1)[0]!.slice(0,180),
    owner:owner || "Unassigned",department,departmentKey:source.departmentKey,enabled:r.enabled,canEdit,revision:r.updatedAt,runs:rows.length,
    reviewed,accepted,activeMs,costUsd,downstream,blockers,status:"unknown",reason:"Not enough reviewed cycles"};
  if (accepted || downstream) {
    job.status="useful";
    job.reason=accepted ? "Results were accepted" : "Results received follow-up";
  } else if (quiet || checked) {
    job.status="monitor"; job.reason="Monitoring check completed";
  } else if (seasonal) {
    job.status="seasonal"; job.reason="Occasional schedule";
  } else if (kept) job.reason="Kept this week";
  else if (incomplete || interrupted) job.reason="Incomplete run history this week";
  else if (enough && !blockers.length && r.enabled) {
    job.status="review"; job.reason="At least four reviewed cycles without acceptance or follow-up";
  }
  const full=reviewed===rows.length && reviewedCycles.size===cycles.size;
  const eligible=canEdit && r.enabled && enough && full && !blockers.length && !kept && !quiet && !seasonal &&
    !r.checks?.length && !r.script && !r.heldFor && !r.sameConversation && !r.continuity && !r.useLentComputer &&
    !r.computer && !r.attachments?.length && !r.botIds?.length && !access.manager.routineHeld(r.id)?.installedPackage;
  if (canEdit && resumable(access,source) && !r.enabled)
    job.resumeRevision=r.updatedAt;
  const acceptedRun=rows.find(row=>row.verdict==="accepted");
  return {job,source,eligible,acceptedId:acceptedRun?.runId,evidence:decisionKey(rows.map(row=>[row.id,row.version,row.verdict,row.downstream]),costUsd)};
}

export function weeklyLine(access:Reader,source:PortfolioSource,now:number):WeeklyLine|undefined {
  const {job,acceptedId}=assess(access,source,now-WEEK);
  const review=job.status==="review";
  if (!review && !job.accepted && !job.activeMs) return;
  const run=source.runs.find(r=>r.id===acceptedId) ?? source.runs[0];
  const threadId=run?.report?.state==="posted" ? run.report.threadId : run?.threadId ?? source.routine.resultsThreadId;
  if (!threadId) return;
  return {botId:source.routine.botId,threadId,title:job.name,accepted:job.accepted,
    minutes:Math.round(job.activeMs/60000),review};
}

function schedule(r:Routine) {
  const s=r.schedule;
  if (s.type==="daily") return s.time+" · "+s.weekdays.map(d=>["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][d]).join(", ");
  if (s.type==="cron") return s.expression+" · "+s.timeZone;
  return s.type==="interval" ? "Every "+s.everyMinutes+" min" : s.type;
}

function stamp(source:PortfolioSource) {
  return decisionKey(source.binding.id,source.binding.revision,source.routine.name,source.routine.updatedAt,definition(source));
}
export function previewMerge(access:PortfolioAccess,pair:Pair):MergePreview {
  const {keepId,pauseId}=pair;
  const a=owned(access,keepId), b=owned(access,pauseId);
  if (keepId===pauseId || canonical(a.scope)!==canonical(b.scope)) unavailable();
  const start=access.store.now()-WEEK;
  const keep=assess(access,a,start), pause=assess(access,b,start);
  const allowed=keep.eligible && pause.eligible && definition(a)===definition(b);
  const fingerprint=decisionKey(stamp(a),stamp(b),keep.evidence,pause.evidence,allowed);
  const cost=(job:WeeklyJob)=>job.costUsd===null ? "Cost unavailable" : "$"+job.costUsd.toFixed(2);
  const details=[
    "Keep "+a.routine.name+" · "+schedule(a.routine)+" · "+cost(keep.job),
    "Pause "+b.routine.name+" · "+schedule(b.routine)+" · "+cost(pause.job),
    "Reviewer · "+a.owner,
    a.sources.length ? "Sources · "+a.sources.join(", ") : "No source overrides",
    a.pending || b.pending ? "Pending Work" : "No pending Work",
    allowed ? "Same instructions and destination. Both histories stay available." : "Schedules differ or are unavailable.",
  ];
  return {keepId,pauseId,fingerprint,allowed,details};
}

export function keepWeekly(access:PortfolioAccess,input:{id:string;expectedRevision:number;requestId:string}) {
  const {scope,binding,routine}=owned(access,input.id);
  const mutation={requestId:input.requestId,expectedRevision:binding.revision,input};
  access.store.command(scope,binding.id,"keep-weekly",mutation,()=>{
    if (input.expectedRevision!==routine.updatedAt || !routine.enabled) stale();
    return canonical([routine.updatedAt,binding.revision]);
  });
  return {ok:true};
}

type ScheduleRef = {before:number;after?:number;revision:number;commit:Commit};
type RecordRef = ScheduleRef & {
  receipt:MergeReceipt; input:Change; survivor:string; paused:string; bindingId:string;
};
type ToggleRef = ScheduleRef & {
  input:{requestId:string;id:string;enabled:boolean;revision:number}; definition:string;
};

function settle(access:Reader,record:RecordRef|ToggleRef,source:PortfolioSource) {
  const {manager,store}=access;
  const {commit,input,revision}=record;
  const saved=manager.routineRequestReceipt(commit.requestId);
  if (!saved || saved.resultId!==source.routine.id || saved.fingerprint!==commit.fingerprint ||
      saved.messageId!==commit.messageId || saved.action!==commit.action || saved.threadId!==commit.threadId ||
      saved.botId!==commit.botId) stale();
  record.after=Math.max(saved.appliedAt,record.before+1);
  const operation="receipt" in record ? "merge" : "toggle-weekly";
  store.completeEffect(source.scope,source.binding.id,operation,{requestId:input.requestId,expectedRevision:revision,input},
    canonical(record));
  manager.forgetRoutineRequestReceipt(commit);
}

function resumable(access:Reader,source:PortfolioSource) {
  const {binding,routine,scope}=source;
  const rows=access.store.db.prepare(`SELECT status,resultRef FROM workflow_commands
    WHERE tenant=? AND actor=? AND workflowId=? AND operation='toggle-weekly'
      AND (status='pending' OR json_extract(resultRef,'$.after')=?) ORDER BY rowid DESC`)
    .all(scope.tenant,scope.actor,binding.id,routine.updatedAt);
  for (const row of rows) {
    const record:ToggleRef=JSON.parse(String(row.resultRef));
    if (row.status==="pending") {
      if (!access.manager.routineRequestReceipt(record.commit.requestId)) continue;
      settle(access,record,source);
    }
    if (record.after===routine.updatedAt) return !record.input.enabled &&
      record.revision===binding.revision && record.definition===definition(source);
  }
  return false;
}

export function toggleWeekly(access:PortfolioAccess,id:string,revision:number,enabled:boolean) {
  const source=owned(access,id);
  const {binding,routine,scope}=source;
  if (routine.updatedAt!==revision || routine.enabled===enabled || source.blocked || source.pending ||
      busy(access,source) || changeInProgress(access,source) || (enabled && !resumable(access,source))) stale();
  const requestId="toggle:"+randomUUID();
  const input={requestId,id,enabled,revision};
  const commit:Commit={action:enabled?"resume":"pause",requestId,messageId:binding.id,threadId:"workflow:merge",
    botId:routine.botId,fingerprintVersion:1,fingerprint:decisionKey(input)};
  const record:ToggleRef={input,commit,revision:binding.revision,before:routine.updatedAt,definition:definition(source)};
  const intent=access.store.beginEffect(scope,binding.id,"toggle-weekly",
    {requestId,expectedRevision:binding.revision,input},canonical(record));
  if (intent.status!=="new") stale();
  const updated=access.update(routine,enabled,commit) ?? stale();
  settle(access,record,source);
  return updated;
}

function records(access:PortfolioAccess) {
  if (!access.jobs.length) return [];
  const {store,tenant,actor,manager}=access;
  const visible=new Map(access.jobs.filter(s=>s.scope.actor===actor && s.scope.tenant===tenant && s.binding.owner===actor)
    .map(s=>[s.routine.id,s]));
  const records:RecordRef[]=[];
  const rows=store.db.prepare(`SELECT workflowId,status,resultRef FROM workflow_commands
    WHERE tenant=? AND actor=? AND operation='merge' ORDER BY rowid`).all(tenant,actor);
  for(const row of rows) {
    const record:RecordRef=JSON.parse(String(row.resultRef));
    const a=visible.get(record.receipt.keepId), b=visible.get(record.receipt.pauseId);
    if (!a || !b || b.binding.id!==row.workflowId || a.binding.id!==record.bindingId ||
        canonical(a.scope)!==canonical(b.scope)) continue;
    if (row.status==="pending") {
      if (!manager.routineRequestReceipt(record.commit.requestId)) continue;
      settle(access,record,b);
    }
    records.push(record);
  }
  return records;
}

function undoable(access:PortfolioAccess,record:RecordRef,a:PortfolioSource,b:PortfolioSource) {
  return a.canEdit && b.canEdit && a.routine.enabled && !b.routine.enabled &&
    stamp(a)===record.survivor && b.binding.revision===record.revision && definition(b)===record.paused &&
    b.routine.updatedAt===record.after && !busy(access,a) && !busy(access,b) &&
    !a.blocked && !b.blocked && !a.pending && !b.pending && !changeInProgress(access,a) && !changeInProgress(access,b);
}

export function merge(access:PortfolioAccess,input:Change):MergeReceipt {
  const {store}=access;
  const all=records(access);
  const prior=all.find(r=>r.input.requestId===input.requestId);
  if (prior) {
    owned(access,prior.receipt.keepId);
    owned(access,prior.receipt.pauseId);
    if (canonical(prior.input)!==canonical(input)) stale();
    return prior.receipt;
  }
  const undo="undoId" in input;
  const previous=undo ? all.findLast(r=>r.receipt.id===input.undoId) ?? unavailable() : undefined;
  const {keepId,pauseId}="keepId" in input ? input : previous!.receipt;
  const a=owned(access,keepId), b=owned(access,pauseId);
  if (previous) {
    if (previous.receipt.undone || !undoable(access,previous,a,b)) stale();
  } else if ("fingerprint" in input) {
    const preview=previewMerge(access,input);
    if (!preview.allowed || input.fingerprint!==preview.fingerprint) stale();
  }
  const id=previous?.receipt.id ?? randomUUID();
  const receipt={id,keepId,pauseId,undone:undo};
  const commit:Commit={action:undo?"resume":"pause",requestId:"merge:"+randomUUID(),messageId:id,
    threadId:"workflow:merge",botId:b.routine.botId,fingerprintVersion:1,fingerprint:decisionKey(input,id)};
  const revision=b.binding.revision;
  const record:RecordRef={receipt,input,commit,revision,bindingId:a.binding.id,survivor:stamp(a),
    before:b.routine.updatedAt,paused:definition(b)};
  // The intent and both version references precede the only external write. Recovery needs the scheduler's atomic receipt.
  const started=store.beginEffect(b.scope,b.binding.id,"merge",{requestId:input.requestId,expectedRevision:revision,input},canonical(record));
  if (started.status!=="new") stale();
  if (!access.update(b.routine,undo,commit)) stale();
  settle(access,record,b);
  return receipt;
}

export function weeklyReview(access:PortfolioAccess,start:number):WeeklyView {
  const jobs=access.jobs.map(source=>assess(access,source,start));
  const pairs:WeeklyView["pairs"]=[];
  const groups=new Map<string,WeeklyJob>();
  for(const {job,source,eligible} of jobs) {
    if (!eligible) continue;
    const key=definition(source), same=groups.get(key);
    if (same) pairs.push({keepId:same.id,pauseId:job.id,reason:"Matching instructions, audience and schedule"});
    else groups.set(key,job);
  }
  const sources=new Map(access.jobs.map(source=>[source.routine.id,source]));
  const open=new Map<string,MergeReceipt>();
  for(const record of records(access)) {
    const {id,keepId,pauseId,undone}=record.receipt;
    if (undone) open.delete(id);
    else if (undoable(access,record,sources.get(keepId)!,sources.get(pauseId)!)) open.set(id,record.receipt);
  }
  return {start,end:start+WEEK,jobs:jobs.map(row=>row.job),pairs,undos:[...open.values()]};
}
