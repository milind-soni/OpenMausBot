import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Board } from "../board/host.ts";
import { hasHiddenRoutineBots, routineRunVisible, routineVisible, type VisibleSet } from "../bot-visibility.ts";
import { mayManageDepartment } from "../department-access.ts";
import { verifySources } from "../workflows/source-execution.ts";
import { sectionContextKey } from "../section-context.ts";
import type { MemoryAccess } from "../workflows/context-facts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createWorkflowRoutes, type WorkflowDeps } from "../routes/workflows.ts";
import { routineBots } from "../routine-lanes.ts";
import type { Routine, RoutineManager, RoutineRun } from "../routines.ts";
import type { GroupRecord, Store, Message } from "../store.ts";
import { readUsage, type UsageRow } from "../usage-ledger.ts";
import { noInstruction, prepareExecution, type Execution } from "../workflows/evidence.ts";
import { executionFor, privateRoutine, privateThread, type ExecutionHost, type Turn } from "./workflow-execution.ts";
import { toggleWeekly } from "../workflows/portfolio.ts";
import { portfolioAccess, type RoutineSnapshot } from "./workflow-portfolio.ts";
import { decisionHost, type DecisionHost } from "./workflow-decisions.ts";
import { findingAccess, type FindingHost } from "./workflow-findings.ts";
import { exampleAccess, type ExampleHost } from "./workflow-examples.ts";
import { beginReviewRun } from "../workflows/review-policy.ts";
import { campaignAccess } from "./workflow-campaigns.ts";
import { batchAccess, type BatchHost } from "./workflow-batches.ts";
import { modelAccess, type ModelHost } from "./workflow-models.ts";
import { reviewSource } from "./workflow-review.ts";
import { setupTarget, type SetupHost } from "./workflow-setup.ts";
import { workflowAccess } from "../workflows/access.ts";
import type { LessonSkill } from "../workflows/lessons.ts";
import { reconcile, recordDownstream } from "../workflows/outcomes.ts";
import { createWorkflowStore, WorkflowError, type WorkflowScope, type WorkflowStore, type WorkflowBinding } from "../workflows/store.ts";

type WorkflowHost = ExampleHost & Pick<DecisionHost,"parked"|"askedPerson"> & {
  groupMadeBy?(actor:string,group:GroupRecord):boolean;
  everyBotRules?():string;
};

function humanSession(auth: RequestAuth) {
  if (auth.kind === "loopback") return !auth.trust && Boolean(auth.desktopViewer || auth.companionDevice);
  const { session } = auth;
  return session.audience !== "guest" && !session.token && !session.fixedTerm && !session.moveIn &&
    !auth.speechDevice && auth.via !== "ticket";
}

function humanReply(message:Message) {
  return message.replyToId && message.role==="user" && message.kind==="text" &&
    !message.peerAsk && !message.aside && !message.from && !message.threadPost;
}

// Recover explicit replies posted before the first review or while the projection was offline.
export function recoverReplies(store:WorkflowStore,scope:WorkflowScope,binding:WorkflowBinding,
  visibleMessages:(threadId:string)=>readonly Message[],current?:ReadonlySet<string>) {
  store.requireBinding(scope,binding.id);
  const targets = new Map<string,Map<string,{id:string;at:number}>>();
  const rows=store.db.prepare(`SELECT id,at,threadId,messageId FROM workflow_results r
    WHERE workflowId=? AND messageId IS NOT NULL AND threadId IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM workflow_outcomes WHERE resultId=r.id AND downstream='replied')`).all(binding.id);
  for (const row of rows) {
    if (current && !current.has(String(row.id))) continue;
    const thread=String(row.threadId);
    if (!targets.has(thread)) targets.set(thread,new Map());
    targets.get(thread)!.set(String(row.messageId),{id:String(row.id),at:Number(row.at)});
  }
  for (const [thread,results] of targets) {
    for (const line of visibleMessages(thread)) {
      if (!humanReply(line)) continue;
      const result=results.get(line.replyToId!);
      if (!result || line.at<result.at || line.at>Date.now()) continue;
      recordDownstream(store,scope,binding,{resultId:result.id,eventId:line.id,state:"replied",at:line.at});
    }
  }
}

// A workspace owns a separate data directory. No external tenant selectors.
export function workflowState(dataDir:string, team:boolean) {
  const file = join(dataDir,"workflows.sqlite");
  const store = createWorkflowStore(file);
  const tenant = team ? "team" : "personal";
  function project(work:()=>void) {
    if (!existsSync(file)) return;
    try { work(); } catch { console.warn("Workflow projection unavailable. Will reconcile on next read."); }
  }
  function forget(source:Parameters<typeof store.forget>[1]) {
    project(()=>store.forget(tenant,source));
  }
  function emitted(event:Record<string,unknown>) {
    if (event.kind==="routine.deleted" && typeof event.routineId==="string") forget({routineId:event.routineId});
    const run = event.run as RoutineRun | undefined;
    if (event.kind!=="routine.run" || !run || !["completed","failed"].includes(run.status)) return;
    project(()=>{
      const rows = store.db.prepare("SELECT id,audience FROM workflows WHERE tenant=? AND json_extract(origin,'$.routineId')=?").all(tenant,run.routineId);
      for (const row of rows) {
        const audience:WorkflowScope["audience"] = JSON.parse(String(row.audience));
        const scope = {tenant,audience,actor:audience.kind==="private"?audience.personKey:"system"};
        const binding = store.get(scope,String(row.id));
        if (binding) reconcile(store,scope,binding,{kind:"routine",runs:[run],partial:true});
      }
    });
  }
  function reply(threadId:string, message:Message) {
    if (!humanReply(message)) return;
    project(()=>{
      const rows=store.db.prepare(`SELECT r.id, w.id workflow, w.audience FROM workflow_results r
        JOIN workflows w ON w.id=r.workflowId WHERE w.tenant=? AND r.threadId=? AND r.messageId=?
        AND r.at<=? AND r.at>=?`).all(tenant,threadId,message.replyToId!,message.at,Date.now()-90*86400000);
      for(const row of rows) {
        const audience:WorkflowScope["audience"]=JSON.parse(String(row.audience));
        const scope={tenant,actor:audience.kind==="private"?audience.personKey:"system",audience};
        const binding=store.get(scope,String(row.workflow));
        if(binding) recordDownstream(store,scope,binding,{resultId:String(row.id),eventId:message.id,state:"replied",at:message.at});
      }
    });
  }
  const guards = new Map<string,()=>void>();
  let host: ExecutionHost & WorkflowHost & Pick<SetupHost,"routineRoutes"|"setupDriver"> & {
    lessonSkills(botId:string):readonly LessonSkill[];
    store: Pick<Store,"bot"|"taskByThread">;
    jobMemory?: Pick<MemoryAccess,"teamMemory"|"saves"> & {
      enabled(bot:{memoryEnabled?:boolean},threadId?:string):boolean;
    };
  } | undefined;
  function resolverFor(scope:WorkflowScope,botId:string) {
    const {audience}=scope;
    let people:ReturnType<NonNullable<ExampleHost["reviewers"]>> | undefined;
    return (actor:string,department:boolean)=>{
      if (!team) return true;
      people ??= host?.reviewers?.();
      const viewer=people?.find(p=>p.id===actor)?.visible;
      if (!viewer || (department && viewer.member) || !viewer.bot(botId)) return false;
      if (audience.kind==="private") return actor===audience.personKey && ["chat","edit"].includes(viewer.level(botId));
      if (audience.kind!=="room" || !viewer.group(audience.groupId)) return false;
      const room=host?.store.group(audience.groupId);
      if (!room || (viewer.member && !host?.groupMadeBy?.(actor,room))) return false;
      return room.memberIds.every(id=>viewer.level(id)==="edit");
    };
  }
  function live(turn:Turn,delivering=false):Execution|undefined {
    const current=host;
    if (!current) return;
    const execution=executionFor(current,store,team,turn,delivering);
    if (!execution) return;
    const {binding,botId,threadId,scope}=execution;
    const bot=current.store.bot(botId);
    if (!bot || bot.hidden || bot.movedTo) return;
    const access=current.jobMemory;
    const audience=scope.audience;
    const people=team && audience.kind==="private" ? current.reviewers?.() : undefined;
    const owner=people?.find(p=>p.id===binding.owner);
    const admin=!team || (audience.kind==="private" && !!owner && !owner.visible.member);
    const memory:MemoryAccess|undefined=access && {
      botId,team,admin,roomRecall:audience.kind==="room",section:sectionContextKey(bot.section),title:execution.step ?? bot.name,
      enabled:access.enabled(bot,threadId),saves:access.saves,teamMemory:access.teamMemory,
      conversation:binding.origin.kind==="message" && current.store.taskByThread(botId,threadId) ? threadId : undefined,
      guard(){throw new WorkflowError(403,"Read only");},
      resolverActive:resolverFor(scope,botId),
    };
    return {...execution,memory,skills:()=>current.lessonSkills(botId)};
  }
  function beforeTurn(turn: Turn) {
    const ready=host && (turn.runId || turn.requestMessageId || turn.groupId) && existsSync(file)
      ? prepareExecution(store,()=>live(turn)) : noInstruction;
    return {...ready,dispatch() {
      ready.dispatch();
      if (turn.runId && !turn.groupId) project(()=>{
        const current = host;
        const run = current?.routines().runById(turn.runId!);
        if (!current || !run || run.access!=="read-and-draft") return;
        const execution = live(turn);
        if (!execution) return;
        const {scope,binding,botId,memory}=execution;
        const routine = current.routines().listRoutines().find(r=>r.id===run.routineId);
        if (!routine) return;
        const owner = team && current.reviewers?.().find(person=>person.id===binding.owner)?.visible;
        const allowed = (!team || (owner && owner.mayChangeRoutine(routine) && owner.level(botId)==="edit")) &&
          !current.routineRoutes.moveFrozen() && !current.routineRoutes.authorBarred?.(routine.id);
        const source = reviewSource(store,scope,binding,routine,allowed ? current.store.bot(botId) : undefined,
          current.setupDriver(botId),current.everyBotRules?.(),memory,{turn,run});
        beginReviewRun(store,binding.id,source,run);
      });
      guards.delete(turn.threadId);
      if (ready.guarded) guards.set(turn.threadId,ready.checkDelivery);
    }};
  }
  function allowOutput(threadId:string, streaming=false) {
    const check=guards.get(threadId);
    if (!check) return true;
    if (streaming) return false;
    try { check(); return true; } catch { return false; }
  }
  function allowDelivery(turn:Turn,key:string) {
    if (!existsSync(file)) return !guards.has(turn.threadId);
    try {
      const held=store.db.prepare(`SELECT u.workflowId FROM workflow_source_uses u JOIN workflows w ON w.id=u.workflowId
        WHERE w.tenant=? AND u.attempt=? AND u.threadId=?`).get(tenant,key,turn.threadId);
      const execution=live(turn,true);
      if (!execution) return !held;
      if (held && held.workflowId!==execution.binding.id) return false;
      verifySources(store,execution);
      return true;
    } catch { return false; }
  }
  function allowReport(run:RoutineRun) {
    return !run.threadId || allowDelivery({threadId:run.threadId,botId:run.botId,runId:run.id},run.id);
  }
  let portfolio:((auth:RequestAuth,usage:readonly UsageRow[],onlyId?:string)=>ReturnType<typeof portfolioAccess>)|undefined;
  function weeklyChange(auth:RequestAuth,id:string,revision:number,enabled:boolean):Routine|403|404|409|503 {
    try {
      const access=portfolio?.(auth,[],id);
      if (!access) return 404;
      return toggleWeekly(access,id,revision,enabled);
    } catch(error) {
      if (error instanceof WorkflowError && (error.status===409 || error.status===403 || error.status===404)) return error.status;
      return 503;
    }
  }
  let decisions: ReturnType<typeof decisionHost> | undefined;
  function briefDecisions(...args:Parameters<ReturnType<typeof decisionHost>["brief"]>) {
    try { return decisions?.brief(...args); }
    catch { return undefined; }
  }
  function reviewReminders(...args:Parameters<ReturnType<typeof decisionHost>["reminders"]>) {
    try { return decisions?.reminders(...args) ?? null; }
    catch { return null; }
  }
  function routes(deps:WorkflowHost & BatchHost & Pick<SetupHost,"routineRoutes"|"setupApps"|"setupDriver"> & {
    finding?:FindingHost;
    board:Board; store:Store; routines():RoutineManager; home(routine:Routine):string|null;
    visible(auth:RequestAuth):VisibleSet; actor(auth:RequestAuth):string|null;
    privateTo(threadId:string):string|null;
    shared(threadId:string):boolean;
    confined(threadId:string):boolean;
    jobMemory?: Pick<MemoryAccess,"teamMemory"|"saves"> & {
      enabled(bot:{memoryEnabled?:boolean},threadId?:string): boolean;
      ownersWrite(auth:RequestAuth,botId:string,write:()=>void): void | Promise<void>;
    };
    modelComparison?:ModelHost;
    compareModel?:WorkflowDeps["compareModel"];
    lessonSkills(botId:string):readonly LessonSkill[];
  }) {
    host = deps;
    deps.board.beforeDelivery?.(({threadId,groupId,handoff})=>{
      if (handoff?.target.kind!=="bot") return true;
      const botId=handoff.target.id;
      const count=handoff.deliveries.length+(handoff.phase==="review"?0:1);
      return allowDelivery({threadId,groupId,botId},JSON.stringify([count,botId]));
    });
    deps.board.onChange(({threadId,groupId,item})=>{
      if (!item) return forget({threadId});
      project(()=>{
        const scope:WorkflowScope={tenant,actor:"system",audience:{kind:"room",groupId}};
        const binding=store.find(scope,{kind:"work",threadId,groupId});
        if (binding) reconcile(store,scope,binding,{kind:"work",item});
      });
    });
    const resolve = (auth:RequestAuth,origin:Parameters<WorkflowDeps["resolve"]>[1],snapshot?:RoutineSnapshot):ReturnType<WorkflowDeps["resolve"]>=>{
      const actor = deps.actor(auth);
      if (!actor) return;
      const visible = deps.visible(auth);
      const seesUsage = (row:UsageRow)=>visible.bot(row.botId) && visible.thread(row.threadId);
      const base = {team,tenant,actor,visible:true};
      const humanReviewer = humanSession(auth) && !(auth.kind==="session" && (auth.session.installation || auth.installation));
      function job(botId: string | undefined, title?: string, threadId?: string): MemoryAccess | undefined {
        const memory = deps.jobMemory;
        if (!memory || !botId || !visible.bot(botId) || !humanSession(auth) ||
            (auth.kind === "session" && auth.session.installation)) return;
        const bot = deps.store.bot(botId);
        if (!bot || bot.hidden || bot.movedTo) return;
        return {
          title:title?.trim() || bot.name,botId,section:sectionContextKey(bot.section),team,
          enabled:memory.enabled(bot,threadId),admin:auth.scopes.includes("admin") && !visible.member,
          teamMemory:memory.teamMemory,saves:memory.saves,
          mayEditRoomNotes:visible.level(botId) === "edit",
          mayManage:mayManageDepartment(auth,sectionContextKey(bot.section)),
          guard(write) {
            if (deps.routineRoutes.moveFrozen()) throw new WorkflowError(409,"Memory unavailable while moving");
            if (team) return write();
            return memory.ownersWrite(auth,botId,write);
          },
        };
      }
      if (origin.kind==="routine") {
        const routine = snapshot?.routine ?? deps.routines().listRoutines().find(r=>r.id===origin.routineId);
        if (!routine || !routineVisible(routine,visible) || hasHiddenRoutineBots(routine,visible)) return;
        const access=workflowAccess({...base,privateOwner:deps.home(routine),groupId:routine.groupId,
          editable:visible.mayChangeRoutine(routine)});
        if (!access) return;
        const runs=snapshot?.runs ?? deps.routines().listRuns().filter(run=>run.routineId===routine.id);
        // An incomplete history must never reveal cached outcomes from another audience.
        if (runs.some(run=>!routineRunVisible(run,visible)) || (origin.runId && !runs.some(run=>run.id===origin.runId))) return;
        const evidenceAllowed = privateRoutine(deps, team, routine, actor) && humanSession(auth);
        const teaching = evidenceAllowed && access.canEdit && ["edit", "chat"].includes(visible.level(routine.botId)) ? {
          botId: routine.botId, skills: () => team ? [] : deps.lessonSkills(routine.botId),
        } : undefined;
        const room = access.scope.audience.kind === "room" && deps.store.group(access.scope.audience.groupId);
        const shared = room && !room.dm && visible.group(room.id) && room.memberIds.includes(routine.botId) &&
          ![routine.resultsThreadId,routine.sourceThreadId].some(id=>id && (deps.privateTo(id) || deps.confined(id)));
        const memory = evidenceAllowed || shared ? job(routine.botId,routine.name,routine.resultsThreadId) : undefined;
        if (memory) memory.resolverActive=resolverFor(access.scope,memory.botId);
        if (memory && room) memory.mayResolve=room.memberIds.every(id=>visible.level(id)==="edit") &&
          deps.managesGroup?.(auth,room)===true;
        if (memory && teaching) memory.skills = teaching.skills;
        const copySchedule = () => {
          const hidden = routineBots(routine).some(id => {
            const bot = deps.store.bot(id);
            return !bot || bot.hidden || bot.movedTo || !["chat", "edit"].includes(visible.level(id));
          });
          if (hidden || !routineRunVisible(routine,visible) || (team && routine.groupId && !shared) ||
              [routine.sourceThreadId, routine.resultsThreadId].some(id => id && deps.confined(id)))
            throw new WorkflowError(404, "Workflow unavailable");
          if (deps.routineRoutes.moveFrozen() || deps.routineRoutes.authorBarred?.(routine.id))
            throw new WorkflowError(403, "Copy unavailable");
          return routine.schedule.type;
        };
        const review = humanReviewer && (evidenceAllowed || shared || access.scope.audience.kind==="private")
          ? (binding:WorkflowBinding) => {
            if (!evidenceAllowed || !access.canEdit || !deps.routineRoutes || deps.routineRoutes.moveFrozen() ||
                deps.routineRoutes.authorBarred?.(routine.id) || visible.level(routine.botId)!=="edit" ||
                !routineRunVisible(routine,visible)) return {stepId:"result"};
            return reviewSource(store,access.scope,binding,routine,deps.store.bot(routine.botId),deps.setupDriver(routine.botId),
              deps.everyBotRules?.(),memory);
          } : undefined;
        return {...access,memory,botId:routine.botId,teaching,evidenceAllowed,seesUsage,copySchedule,review,source:{kind:"routine",runs}};
      }
      if (!visible.thread(origin.threadId)) return;
      const human = humanSession(auth) && !deps.confined(origin.threadId);
      if (origin.kind==="work") {
        const room=deps.store.group(origin.groupId);
        if (!team || !room || room.dm || !visible.group(room.id)) return;
        const item=deps.board.get(origin.threadId);
        if (!item || item.groupId!==room.id || !deps.store.groupTaskByThread(room.id,origin.threadId)) return;
        const target = item.handoff?.target;
        const botId = target?.kind === "bot" ? target.id : undefined;
        const admin = auth.scopes.includes("admin") && !visible.member;
        const reviewer = admin || (item.createdBy.kind === "person" && item.createdBy.id === actor);
        const levels = room.memberIds.map(id => visible.level(id));
        const writable = !levels.includes("view");
        const editable = human && (room.memberIds.length > 0 || admin) && levels.every(level => level === "edit")
          && (!botId || room.memberIds.includes(botId));
        const access=workflowAccess({...base,privateOwner:null,groupId:room.id,editable});
        const last = item.handoff?.deliveries.at(-1);
        const returned = item.handoff?.phase === "returned" && last?.feedback && last.reviewer != null
          ? { at: last.at, feedback: last.feedback, updatedAt: item.updatedAt,
              personKey: target?.kind === "person" ? target.key : undefined } : undefined;
        const teaching = human && (editable || (reviewer && writable)) ? {
          botId, returned, skills: () => editable && botId ? deps.lessonSkills(botId) : [],
        } : undefined;
        const setup = access && editable && botId && item.state === "done" && last && !last.feedback
          ? setupTarget(deps,auth,visible,{scope:access.scope,botId,threadId:origin.threadId,deliveryAt:last.at,
            purpose:item.title,example:last.text,audienceMembers:room.memberIds,
            reviewerKey:item.createdBy.kind+"/"+item.createdBy.id,
            reviewer:item.createdBy.kind==="person" && item.createdBy.id!==actor ? item.createdBy.name : "you"}) : undefined;
        const memory = human && botId && room.memberIds.includes(botId) && !deps.privateTo(origin.threadId)
          ? job(botId,item.title,origin.threadId) : undefined;
        if (access && memory) memory.resolverActive=resolverFor(access.scope,memory.botId);
        if (memory) memory.mayResolve=editable && deps.managesGroup?.(auth,room)===true;
        if (memory && editable && teaching) memory.skills = teaching.skills;
        const review = humanReviewer && human && !deps.privateTo(origin.threadId) ? () => ({stepId:"work"}) : undefined;
        if (access) return {...access,memory,setup,teaching,review,evidenceAllowed:human,seesUsage,source:{kind:"work",item}};
        return;
      }
      if (!visible.bot(origin.botId) || deps.store.botByThread(origin.threadId)?.id!==origin.botId) return;
      const lines = deps.store.activePath(origin.threadId);
      const line=lines.find(row=>row.id===origin.messageId);
      if (!line || line.role!=="bot" || line.kind!=="text") return;
      const access=workflowAccess({...base,privateOwner:team?deps.privateTo(origin.threadId):null,
        editable:["edit","chat"].includes(visible.level(origin.botId))});
      // A private Team correction has no route to a common skill, even for its owner.
      const evidenceAllowed = human && privateThread(deps, team, origin.threadId, actor);
      const teaching = evidenceAllowed && access?.canEdit ? {
        botId: origin.botId, skills: () => team ? [] : deps.lessonSkills(origin.botId),
      } : undefined;
      const requests = new Set(lines.filter(row => row.role === "user" && !row.requestCancelled && !row.requestPending)
        .map(row => row.id));
      const terminal = new Map<string, Message>();
      for (const row of lines) {
        if (row.role === "bot" && row.kind === "text" && row.requestMessageId && row.turnTerminal &&
            requests.has(row.requestMessageId)) terminal.set(row.requestMessageId, row);
      }
      const replies = [...terminal].flatMap(([requestMessageId, row]) => row.turnSucceeded === false ? [] :
        [{ requestMessageId, messageId: row.id, at: row.at, turnId: row.turnId }]);
      let existing: Set<string> | undefined;
      const messageExists = (id: string) => {
        existing ??= new Set(deps.store.messagesFor(origin.threadId).map(message => message.id));
        return existing.has(id);
      };
      const asked = line.requestMessageId && lines.find(row=>row.id===line.requestMessageId);
      const setup = access?.canEdit && evidenceAllowed && asked && asked.kind==="text" && !asked.automated &&
        !asked.relayed && !asked.peerAsk && !asked.from && !asked.aside && !asked.threadPost && asked.via!=="api" &&
        replies.some(r=>r.messageId===line.id)
        ? setupTarget(deps,auth,visible,{scope:access.scope,botId:origin.botId,threadId:origin.threadId,
          purpose:asked.text ?? "",example:line.text ?? "",reviewer:"you"}) : undefined;
      const task = evidenceAllowed && deps.jobMemory ? deps.store.taskByThread(origin.botId,origin.threadId) : undefined;
      const memory = evidenceAllowed ? job(origin.botId,task?.title,origin.threadId) : undefined;
      if (access && memory) memory.resolverActive=resolverFor(access.scope,memory.botId);
      if (memory && task) memory.conversation = origin.threadId;
      if (memory && teaching) memory.skills = teaching.skills;
      if (access) return {...access,memory,setup,teaching,evidenceAllowed,seesUsage,botId:origin.botId,
        source:{kind:"message",at:line.at,turnId:line.turnId,replies,messageExists}};
    };
    const existing = () => existsSync(file) ? store : undefined;
    const recover:NonNullable<WorkflowDeps["recover"]>=(auth,scope,binding,current)=>{
      const visible=deps.visible(auth);
      recoverReplies(store,scope,binding,id=>visible.thread(id)?deps.store.activePath(id):[],current);
    };
    portfolio=(auth,usage,onlyId)=>{
      const actor=deps.actor(auth);
      if (!actor || !humanSession(auth) || (auth.kind==="session" && (auth.session.installation || auth.installation))) return;
      return portfolioAccess(deps,auth,team,actor,tenant,store,!!existing(),usage,
        snapshot=>resolve(auth,{kind:"routine",routineId:snapshot.routine.id},snapshot),recover,onlyId);
    };
    decisions=decisionHost(deps,team,tenant,store,existing,resolve);
    return createWorkflowRoutes({resolve,tenant,store:()=>store,compareModel:deps.compareModel,
      campaigns(auth,target) {
        const actor=deps.actor(auth);
        if (!actor || !humanSession(auth) || deps.routineRoutes.moveFrozen() ||
            (auth.kind==="session" && (auth.session.installation || auth.installation))) return;
        return campaignAccess(deps,auth,tenant,team,actor,target);
      },
      batches(auth,origin) {
        if(!humanSession(auth) || (auth.kind==="session" && (auth.session.installation || auth.installation))) return;
        return batchAccess(deps,team,auth,origin,resolve(auth,origin));
      },
      models(auth,routineId) {
        if(!deps.modelComparison || !humanSession(auth) || (auth.kind==="session" && (auth.session.installation || auth.installation))) return;
        return modelAccess(deps,deps.modelComparison,auth,routineId,resolve(auth,{kind:"routine",routineId}));
      },
      finding(auth,access,binding) {
        if (!deps.finding || !humanSession(auth) || deps.routineRoutes.moveFrozen() ||
            (auth.kind==="session" && (auth.session.installation || auth.installation))) return;
        return findingAccess(deps,deps.finding,auth,team,access,binding);
      },
      decisions(auth,now) {
        const actor=deps.actor(auth);
        if (!actor || !humanSession(auth) || (auth.kind==="session" && auth.session.installation)) return;
        return decisions?.access(auth,actor,now);
      },
      examples(auth) {
        const actor = deps.actor(auth);
        if (!actor || !humanSession(auth)) return;
        return exampleAccess(deps,auth,deps.visible(auth),actor,tenant,team);
      },
      existing,
      recover,
      portfolio,
      usage:()=>readUsage(dataDir,{
      from:new Date(Date.now()-90*86400000),to:new Date(),
    }).catch(()=>[])});
  }
  return {forget,emitted,routes,reply,weeklyChange,briefDecisions,reviewReminders,beforeTurn,allowReport,allowOutput,endTurn:(threadId:string)=>guards.delete(threadId),
    close(){guards.clear();store.close();}};
}
