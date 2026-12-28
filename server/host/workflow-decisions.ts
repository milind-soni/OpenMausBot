import { isCountedSkip } from "../../shared/routines.ts";
import type { NeedsYouItem } from "../../shared/today.ts";
import type { DecisionRow, WorkflowOrigin } from "../../shared/workflows.ts";
import { isOpen } from "../board/state.ts";
import type { Board } from "../board/host.ts";
import { routineVisible, type VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { WorkflowDeps } from "../routes/workflows.ts";
import { runsByRoutine } from "../routine-list.ts";
import { weeklyLine } from "../workflows/portfolio.ts";
import type { Routine, RoutineManager, RoutineRun } from "../routines.ts";
import { sectionContextKey } from "../section-context.ts";
import type { Store } from "../store.ts";
import { needsYouNow, type TodaySources } from "../today.ts";
import { authorities, sourceFields } from "../workflows/authority.ts";
import type { MemoryAccess } from "../workflows/context-facts.ts";
import { decisionKey, decisionPage, remindReviews, reviewFor, type DecisionAccess, type ReviewReminder, type WeeklyLine } from "../workflows/decisions.ts";
import { WorkflowError, type WorkflowScope, type WorkflowStore } from "../workflows/store.ts";
import { privateRoutine, privateThread, type ExecutionHost } from "./workflow-execution.ts";
import type { ExampleHost } from "./workflow-examples.ts";

export interface DecisionHost extends ExecutionHost, ExampleHost {
  board: Board;
  store: Store;
  routines(): RoutineManager;
  visible(auth:RequestAuth): VisibleSet;
  parked?(): TodaySources["parked"];
  askedPerson?(botId:string|undefined, threadId:string):string|null;
  jobMemory?: Pick<MemoryAccess,"teamMemory"|"saves"> & { enabled(bot:{memoryEnabled?:boolean},threadId?:string):boolean };
}

function writable(visible:VisibleSet,memberIds:readonly string[]) {
  return memberIds.every(id=>["chat","edit"].includes(visible.level(id)));
}

type People = ReturnType<NonNullable<ExampleHost["reviewers"]>>;

function reviews(host:DecisionHost, current?:People) {
  const waiting=host.board.list({state:"ready"}).filter(item=>item.handoff?.phase==="review");
  if (!waiting.length) return [];
  const people=current ?? host.reviewers?.() ?? [];
  return waiting.flatMap(item=>{
    const {threadId,groupId}=item;
    const room=host.store.group(groupId);
    if (!room || room.dm || host.privateTo(threadId) || host.confined(threadId) ||
        !host.store.groupTaskByThread(groupId,threadId)) return [];
    const readers=people.filter(({visible})=>visible.thread(threadId) && visible.group(groupId))
      .map(({id,name,visible})=>({id,name,admin:!visible.member,writable:writable(visible,room.memberIds)}));
    return reviewFor(item,readers) ?? [];
  });
}

function lastResults(manager:RoutineManager) {
  const latest=new Map<string,RoutineRun>();
  for(const run of manager.listRuns()) {
    if (!["completed","failed","missed"].includes(run.status) || isCountedSkip(run)) continue;
    const previous=latest.get(run.routineId);
    if (!previous || previous.createdAt<run.createdAt) latest.set(run.routineId,run);
  }
  return latest;
}

function privateJob(host:DecisionHost,scope:WorkflowScope,origin:WorkflowOrigin,routine:Routine|undefined) {
  const access=host.jobMemory;
  if (!access || origin.kind==="work") return;
  const botId=origin.kind==="message" ? origin.botId : routine?.botId;
  const bot=botId && host.store.bot(botId);
  if (!bot || bot.hidden || bot.movedTo) return;
  if (origin.kind==="routine" && (!routine || !privateRoutine(host,false,routine,scope.actor))) return;
  if (origin.kind==="message" && (!privateThread(host,false,origin.threadId,scope.actor) ||
    host.store.botByThread(origin.threadId)?.id!==bot.id || !host.store.activePath(origin.threadId)
      .some(line=>line.id===origin.messageId && line.role==="bot" && line.kind==="text"))) return;
  const conversation=origin.kind==="message" ? origin.threadId : undefined;
  const title=conversation ? host.store.taskByThread(bot.id,conversation)?.title : routine?.name;
  const memory:MemoryAccess={botId:bot.id,section:sectionContextKey(bot.section),conversation,title:title || bot.name,
    team:false,admin:true,enabled:access.enabled(bot,conversation ?? routine?.resultsThreadId),
    teamMemory:access.teamMemory,saves:access.saves,guard(){throw new WorkflowError(403,"Read only");}};
  return {scope,memory,canEdit:true};
}

function jobStep(host:DecisionHost, origin:WorkflowOrigin, routine?:Routine) {
  if (origin.kind==="routine") return routine && [routine.name,routine.prompt].join(" ");
  if (origin.kind==="work") {
    const item=host.board.get(origin.threadId);
    if (!item || item.groupId!==origin.groupId || !isOpen(item.state)) return;
    return [item.title,item.details].join(" ");
  }
  const lines=host.store.activePath(origin.threadId);
  const answer=lines.find(line=>line.id===origin.messageId);
  const request=lines.find(line=>line.id===answer?.requestMessageId && line.role==="user" && line.kind==="text");
  return request?.text?.trim() || host.store.taskByThread(origin.botId,origin.threadId)?.title || "";
}

function jobs(host:DecisionHost, access:DecisionAccess, people?:People, resolve?: (origin:WorkflowOrigin)=>ReturnType<WorkflowDeps["resolve"]>, brief?:{now:number;weekly:WeeklyLine[]}) {
  const {existing:store,tenant,actor,rows}=access;
  const linked=new Set<string>();
  if (!store) return linked;
  const refs=store.db.prepare(`SELECT id,origin FROM workflows WHERE tenant=? AND
    (json_extract(audience,'$.personKey')=? OR json_extract(audience,'$.kind')='room')`).all(tenant,actor);
  if (!refs.length) return linked;
  const manager=host.routines(), latest=lastResults(manager);
  const histories=brief ? runsByRoutine(manager.listRuns()) : undefined;
  const routines=new Map(manager.listRoutines().map(r=>[r.id,r]));
  for(const ref of refs) {
    const workflowId=String(ref.id), origin:WorkflowOrigin=JSON.parse(String(ref.origin));
    const routine=origin.kind==="routine" ? routines.get(origin.routineId) : undefined;
    const job=resolve ? resolve(origin) : privateJob(host,{tenant,actor,audience:{kind:"private",personKey:actor}},origin,routine);
    if (!job?.memory || !job.canEdit) continue;
    const {scope,memory}=job;
    const binding=store.get(scope,workflowId);
    if (!binding || (binding.botId && binding.botId!==memory.botId)) continue;
    if (scope.audience.kind==="room") {
      const owner=people?.find(person=>person.id===binding.owner && memory.resolverActive?.(person.id,false));
      const replacement=owner ?? people?.filter(person=>!person.visible.member && memory.resolverActive?.(person.id,false))
        .sort((a,b)=>a.id.localeCompare(b.id))[0];
      if (replacement?.id!==actor) continue;
    }
    const run=routine && latest.get(routine.id);
    const groupId=scope.audience.kind==="room" ? scope.audience.groupId : undefined;
    const threadId=origin.kind!=="routine" ? origin.threadId : run?.threadId ?? routine?.resultsThreadId ?? routine?.sourceThreadId;
    if (threadId && (host.confined(threadId) || (!groupId && host.shared(threadId)))) continue;
    const step=jobStep(host,origin,routine);
    if (step===undefined) continue;
    const relevant=sourceFields(step);
    if (routine && threadId && host.store.taskByThread(memory.botId,threadId)) linked.add(routine.id);
    const link={workflowId,botId:memory.botId,threadId,routineId:routine?.id,groupId};
    const missing=memory.enabled && authorities({store,scope,memory,canEdit:true},binding)
      .filter(field=>field.canEdit && (field.flagged || (field.status!=="resolved" && relevant.includes(field.field))));
    if (brief && routine?.schedule && binding.owner===actor && scope.audience.kind==="private") {
      const runs=histories?.get(routine.id) ?? [];
      const safe=runs.every(r=>[r.sourceThreadId,r.threadId,r.resultsThreadId,
        r.report?.state==="posted" && r.report.threadId].every(id=>!id || privateThread(host,false,id,actor)));
      if (safe) {
        const line=weeklyLine({store,manager,usage:[]},{scope,binding,routine,runs,owner:"You",
          canEdit:false,sources:[],blocked:!!missing && missing.length>0},brief.now);
        if (line && host.store.taskByThread(line.botId,line.threadId)) brief.weekly.push(line);
      }
    }
    if (missing && missing.length) {
      rows.push({...link,id:decisionKey("source",workflowId),version:decisionKey(binding.revision,missing.map(field=>field.version)),
        title:memory.title,kind:"source"});
    } else if (run && (run.status==="failed" || run.status==="missed") && run.report?.state!=="quiet") {
      rows.push({...link,id:decisionKey("dependency",workflowId),version:decisionKey(binding.revision,run.id),
        title:memory.title,kind:"dependency"});
    }
  }
  return linked;
}

function questions(needs:NeedsYouItem[], allowed:(botId:string,thread:string)=>boolean) {
  return needs.flatMap((item):DecisionRow[]=>{
    if (item.kind!=="question" || !allowed(item.botId,item.threadId)) return [];
    const {botId,threadId,id,at,text}=item;
    return [{id:decisionKey("question",botId,threadId),version:decisionKey(id,at,text),kind:"question",botId,threadId,title:text}];
  });
}

export function decisionHost(host:DecisionHost, team:boolean, tenant:string, store:WorkflowStore,
  existing:()=>WorkflowStore|undefined, resolve:WorkflowDeps["resolve"]) {
  return {
    access(auth:RequestAuth,actor:string,now:number):DecisionAccess|undefined {
      const visible=host.visible(auth);
      const admin=auth.scopes.includes("admin") && !visible.member;
      const people=team ? host.reviewers?.() : undefined;
      if (team && !people?.some(person=>person.id===actor)) return;
      const asks=(botId:string|undefined,thread:string)=>{
        if (!team) return true;
        const person=host.privateTo(thread) ?? host.askedPerson?.(botId,thread);
        if (person!==null) return person===actor;
        return admin && people?.filter(p=>!p.visible.member && p.visible.thread(thread))
          .map(p=>p.id).sort()[0]===actor;
      };
      const needs=needsYouNow({bots:host.store.bots,groups:host.store.groups,engines:[],routines:host.routines(),
        parked:host.parked?.() ?? [],activePathBackTo:(thread,ids)=>host.store.activePathBackTo(thread,ids)},
        {admin:false,thread:id=>visible.thread(id),routine:run=>routineVisible(run,visible),asks},now);
      const rows=questions(needs,(botId,id)=>!host.confined(id) && visible.thread(id) &&
        visible.bot(botId) && ["chat","edit"].includes(visible.level(botId)) && asks(botId,id));
      for (const row of rows) {
        const room=host.store.groupByThread(row.threadId!);
        if (room) row.groupId=room.id;
      }
      if (team) for (const {owner,backup,row} of reviews(host,people)) {
        const room=host.store.group(row.groupId!);
        if (!room || !visible.group(room.id) || !visible.thread(row.threadId!) || (!row.blocked && !writable(visible,room.memberIds))) continue;
        if ((owner.id===actor && (admin || !owner.admin)) ||
            (admin && backup?.id===actor && row.dueAt!==undefined && row.dueAt<=now)) rows.push(row);
      }
      const access={tenant,actor,rows,existing:existing()};
      jobs(host,access,people,origin=>resolve(auth,origin));
      const name=people?.find(person=>person.id===actor)?.name;
      if (name) for(const row of rows) row.owner ??= name;
      return access;
    },
    brief(threadId:string,needs:NeedsYouItem[],now:number) {
      if (team || !privateThread(host,false,threadId,"local")) {
        return {decisions:[],linked:new Set<string>(),otherNeeds:needs.filter(item=>item.threadId===threadId)};
      }
      const handled=new Set<string>();
      const rows=questions(needs,(bot,id)=>{
        if (!host.store.taskByThread(bot,id) || !privateThread(host,false,id,"local")) return false;
        handled.add(id);
        return true;
      });
      const otherNeeds=needs.filter(item=>item.kind!=="question" || !handled.has(item.threadId));
      const access={tenant,actor:"local",existing:existing(),rows};
      const weekly:WeeklyLine[]=[];
      const linked=jobs(host,access,undefined,undefined,{now,weekly});
      access.rows=rows.filter(row=>row.botId && row.threadId && host.store.taskByThread(row.botId,row.threadId));
      return {...decisionPage(access,now),linked,otherNeeds,weekly};
    },
    reminders(now:number,send?:ReviewReminder) {
      return team ? remindReviews(store,tenant,reviews(host),now,send) : null;
    },
  };
}
