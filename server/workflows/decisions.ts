import { createHash } from "node:crypto";
import type { BoardItem } from "../../shared/board.ts";
import type { DecisionRow, SnoozeDecision } from "../../shared/workflows.ts";
import { WorkflowError, type WorkflowStore } from "./store.ts";

export type WeeklyLine={
  title:string; accepted:number; minutes:number; review:boolean; botId:string; threadId:string;
};

export type DecisionAccess = {
  tenant: string;
  actor: string;
  rows: DecisionRow[];
  existing?: WorkflowStore;
};
export type Reviewer = {id:string; name:string; admin:boolean; writable:boolean};
export type ReviewReminder = (threadId:string, key:string, title:string)=>void;
export type Review = {row: DecisionRow; owner:Reviewer; backup?:Reviewer; replacement:boolean};

const priority = { review:0, source:1, dependency:2, question:3 };
export const decisionKey = (...parts:unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function reviewFor(item:BoardItem, readers:Reviewer[]):Review|undefined {
  const flow=item.handoff;
  if (item.state!=="ready" || flow?.phase!=="review" || !flow.deliveries.length || item.createdBy.kind!=="person") return;
  const writers=readers.filter(person=>person.writable);
  const creator=writers.find(person=>person.id===item.createdBy.id);
  const admins=writers.filter(person=>person.admin && person.id!==creator?.id).sort((a,b)=>a.id.localeCompare(b.id));
  const owner=creator ?? admins.shift() ?? readers.find(person=>person.id===item.createdBy.id)
    ?? readers.filter(person=>person.admin).sort((a,b)=>a.id.localeCompare(b.id))[0];
  if (!owner) return;
  const backup=admins[0];
  const {threadId,groupId,title}=item;
  return {owner,backup,replacement:!creator,row:{
    id:decisionKey("review",groupId,threadId),version:String(item.updatedAt),kind:"review",title,threadId,groupId,
    owner:owner.name,backup:backup?.name,dueAt:flow.dueAt,...(!owner.writable && {blocked:true}),
  }};
}

function sleeping(store:WorkflowStore|undefined,tenant:string,actor:string,row:DecisionRow) {
  return Number(store?.db.prepare(`SELECT MAX(until) AS until FROM workflow_snoozes
    WHERE tenant=? AND actor=? AND decision=? AND version=?`).get(tenant,actor,row.id,row.version)?.until ?? 0);
}

export function decisionsFor(access:DecisionAccess, now:number, threadId?:string): DecisionRow[] {
  return decisionPage(access,now,threadId).decisions;
}

export function decisionPage(access:DecisionAccess, now:number, threadId?:string) {
  const {actor,tenant,rows,existing}=access;
  let wakeAt:number|undefined;
  const unique=new Map<string,DecisionRow>();
  for(const row of rows) {
    if (threadId && row.threadId!==threadId) continue;
    const until=sleeping(existing,tenant,actor,row);
    if (until>now) {
      wakeAt=Math.min(until,wakeAt ?? Infinity);
      continue;
    }
    unique.set(row.id,row);
  }
  const decisions=[...unique.values()].sort((a,b)=>(a.dueAt ?? Infinity)-(b.dueAt ?? Infinity) ||
    priority[a.kind]-priority[b.kind] || a.id.localeCompare(b.id)).slice(0,3);
  return {decisions,wakeAt};
}

export function snoozeDecision(store:WorkflowStore, access:DecisionAccess, requestId:string, input:SnoozeDecision) {
  const {actor,tenant,rows}=access;
  const row=rows.find(candidate=>candidate.id===input.id);
  if (!row) throw new WorkflowError(404,"Decision unavailable");
  const {id,version,until}=input;
  store.transaction((db,now)=>{
    const key=[tenant,actor,requestId] as const;
    const prior=db.prepare("SELECT * FROM workflow_snoozes WHERE tenant=? AND actor=? AND requestId=?").get(...key);
    if (row.version!==version) throw new WorkflowError(409,"Decision changed. Refresh and try again.");
    if (prior?.decision===id && prior.version===version && prior.until===until) return;
    if (prior || db.prepare("SELECT 1 FROM workflow_commands WHERE tenant=? AND actor=? AND requestId=?").get(...key) ||
      db.prepare("SELECT 1 FROM workflow_example_requests WHERE tenant=? AND actor=? AND requestId=?").get(...key)) {
      throw new WorkflowError(409,"Request already used.");
    }
    if (until<=now) throw new WorkflowError(422,"Choose a future time.");
    db.prepare("INSERT INTO workflow_snoozes(tenant,actor,requestId,decision,version,until) VALUES(?,?,?,?,?,?)")
      .run(...key,id,version,until);
  });
  return {ok:true};
}

export function remindReviews(store:WorkflowStore, tenant:string, reviews:Review[], now:number, send?:ReviewReminder) {
  let next=Infinity;
  for (const {row,backup,owner,replacement} of reviews) {
    const recipient=replacement ? owner : backup;
    if (row.blocked || !recipient || !row.threadId || (!replacement && row.dueAt===undefined)) continue;
    const at=replacement ? now : row.dueAt!;
    if (at>now) { next=Math.min(next,at); continue; }
    const key=[tenant,decisionKey(row.id,recipient.id),row.version] as const;
    if (store.db.prepare("SELECT 1 FROM workflow_reminders WHERE tenant=? AND decision=? AND version=?").get(...key)) continue;
    const until=sleeping(store,tenant,recipient.id,row);
    if (until>now || !send) { next=Math.min(next,Math.max(at,until)); continue; }
    // Never repeat an uncertain delivery after a crash.
    const claimed=store.db.prepare("INSERT OR IGNORE INTO workflow_reminders(tenant,decision,version,sentAt) VALUES(?,?,?,?)")
      .run(...key,now);
    if (claimed.changes) send(row.threadId,recipient.id,row.title);
  }
  return Number.isFinite(next) ? next : null;
}
