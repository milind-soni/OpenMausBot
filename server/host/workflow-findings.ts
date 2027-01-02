import type { FindingDestination } from "../../shared/workflows.ts";
import { BoardError } from "../board/state.ts";
import type { TeamBoardDeps } from "../board/wiring.ts";
import { canReach } from "../peer-roster.ts";
import type { RequestAuth } from "../request-auth.ts";
import { boardWriteRefusal } from "../routes/board.ts";
import type { TaskRouteDeps } from "../routes/tasks.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { madeThread } from "../thread-presence.ts";
import type { WorkflowAccess } from "../workflows/access.ts";
import type { FindingAccess } from "../workflows/findings.ts";
import { WorkflowError, type WorkflowBinding } from "../workflows/store.ts";
import type { DecisionHost } from "./workflow-decisions.ts";
import { privateThread } from "./workflow-execution.ts";

export interface FindingHost extends Pick<TeamBoardDeps,"person"|"sender"|"opened"|"roomRefusal">,
  Pick<TaskRouteDeps,"newThreadStart"> {
  roomSetupPending(group:GroupRecord):boolean;
  botBusy(botId:string):boolean;
}

function forbidden(): never { throw new WorkflowError(403,"Finding unavailable"); }

export function findingAccess(host: DecisionHost, ops: FindingHost, auth: RequestAuth, team: boolean,
  access: WorkflowAccess, binding: WorkflowBinding): FindingAccess {
  const {origin} = binding, {scope} = access;
  const {store,board} = host;
  const {actor} = scope;
  const people = team ? host.reviewers?.() ?? [] : [];
  if (team && !people.some(person=>person.id===actor)) forbidden();
  const visible = host.visible(auth);
  const destinations: FindingAccess["destinations"] = [];
  if (origin.kind==="routine" || host.confined(origin.threadId)) forbidden();
  const restricted = [binding.id,origin.threadId];
  const usable = (bot: BotRecord | null | undefined): bot is BotRecord =>
    !!bot && !bot.hidden && !bot.movedTo && visible.bot(bot.id);
  const writable = (bot: BotRecord | null | undefined): bot is BotRecord =>
    usable(bot) && ["chat","edit"].includes(visible.level(bot.id));
  const roomReady = (room:GroupRecord) => !room.dm && !!room.memberIds.length && visible.group(room.id) &&
    !ops.roomSetupPending(room) && !ops.roomRefusal(room.id) &&
    !boardWriteRefusal(visible,room.memberIds,id=>store.bot(id)?.name) &&
    room.memberIds.every(id=>writable(store.bot(id)));
  let sourceVersion: unknown;
  if (origin.kind==="message") {
    const bot = store.bot(origin.botId);
    const task = store.taskByThread(origin.botId,origin.threadId);
    if (!access.canEdit || !writable(bot) || !privateThread(host,team,origin.threadId,actor) ||
        !task || task.creationKey?.startsWith("finding:")) forbidden();
    const message = store.message(origin.threadId,origin.messageId);
    if (!message) forbidden();
    restricted.push(origin.messageId,bot.id,task.title);
    sourceVersion = [message.id,message.at,message.text];
    for (const target of store.bots) {
      if (!usable(target)) continue;
      const allowed = writable(target) && !ops.botBusy(target.id) && (target.id===bot.id || canReach(bot,target));
      destinations.push({choice:{id:target.id,kind:"bot",title:target.name,audience:target.name,allowed},members:[actor]});
    }
  } else {
    const source = store.group(origin.groupId);
    const task = store.groupTaskByThread(origin.groupId,origin.threadId);
    const item = board.get(origin.threadId);
    if (!team || !source || !roomReady(source) || !task || task.creationKey?.startsWith("finding:") ||
        host.privateTo(origin.threadId) || !item || item.groupId!==source.id || ops.person(auth)?.person!==actor ||
        (!access.canEdit && !(item.createdBy.kind==="person" && item.createdBy.id===actor))) forbidden();
    const from = item.handoff?.target.kind==="bot" ? item.handoff.target.id : item.forBotId;
    if (from && !source.memberIds.includes(from)) forbidden();
    const senders = (from?[from]:source.memberIds).map(id=>store.bot(id)!);
    restricted.push(source.id,item.title,item.createdBy.id,item.createdBy.name);
    for (const line of store.activePath(origin.threadId)) {
      if (line.sender) restricted.push(line.sender.name);
      if (line.from) restricted.push(line.from.name);
      if (line.kind==="text" && line.text && line.text.length>=12 && line.text.length<=1000) restricted.push(line.text);
      for (const file of line.attachments ?? []) {
        if (file.kind!=="audio" && file.name) restricted.push(file.name);
      }
    }
    for (const delivery of item.handoff?.deliveries ?? []) {
      restricted.push(delivery.by);
      if (delivery.reviewer) restricted.push(delivery.reviewer);
      if (delivery.feedback) restricted.push(delivery.feedback);
      if (delivery.file) restricted.push(delivery.file.path.split("/").at(-1)!);
      if (delivery.text.length>=12 && delivery.text.length<=1000) restricted.push(delivery.text);
    }
    sourceVersion = [item.updatedAt,source.memberIds];
    for (const room of store.groups) {
      if (room.dm || room.id===source.id || !visible.group(room.id)) continue;
      const readers = people.filter(person=>person.visible.group(room.id));
      const bots = room.memberIds.map(id=>store.bot(id)).filter(usable);
      const allowed = roomReady(room) && readers.some(person=>person.id===actor) &&
        bots.every(bot=>senders.every(sender=>sender.id===bot.id || canReach(sender,bot))) && !board.full(room.id);
      const audience = [...bots,...readers].map(member=>member.name).join(", ");
      const assignee = bots.find(bot=>bot.id===room.memberIds[0])?.name;
      destinations.push({choice:{id:room.id,title:room.name,audience,assignee,kind:"room",allowed},
        members:[...room.memberIds,...readers.map(person=>person.id)]});
    }
  }

  function sees(target: FindingDestination, thread: string) {
    if (!host.visible(auth).thread(thread) || host.confined(thread)) return false;
    if (target.kind==="bot") return !!store.taskByThread(target.id,thread) && privateThread(host,team,thread,actor);
    return !!store.groupTaskByThread(target.id,thread) && !host.privateTo(thread) && board.get(thread)?.groupId===target.id;
  }

  function open(target: FindingDestination, text: string, key: string) {
    const title = Array.from(text.replace(/\s+/g," ")).slice(0,60).join("");
    if (target.kind==="bot") {
      const task = store.tasks(target.id).find(t=>t.creationKey===key);
      if (task) return task.threadId;
      const start = ops.newThreadStart(store.bot(target.id)!);
      const created = store.createTask(target.id,title,false,undefined,undefined,start.approvalMode,start.modelSelection,
        undefined,task=>ops.opened(auth,task.threadId),key);
      if (!created) forbidden();
      madeThread(target.id,created.threadId);
      return created.threadId;
    }
    const room = store.group(target.id);
    const person = ops.person(auth);
    if (!room || !person || person.person!==actor) forbidden();
    const task = store.groupTasks(room.id).find(t=>t.creationKey===key);
    if (task && board.get(task.threadId)) return task.threadId;
    const botId = room.memberIds[0]!;
    try {
      return board.create({
        groupId:room.id,title,text,forBotId:botId,createdBy:{kind:"person",id:actor,name:person.name},
        handoff:{target:{kind:"bot",id:botId},phase:"assigned",review:true,deliveries:[]},
      },title=>{
        const thread = task ?? store.createGroupTask(room.id,title,false,key);
        if (!thread) forbidden();
        const {threadId} = thread;
        if (task && !host.visible(auth).thread(threadId)) forbidden();
        if (!task) ops.opened(auth,threadId);
        const first = store.messagesFor(threadId)[0];
        if (!first) store.appendMessage(threadId,{role:"user",kind:"text",text,sender:ops.sender(auth)});
        else if (first.role!=="user" || first.text!==text) forbidden();
        return threadId;
      }).threadId;
    } catch (error) {
      if (error instanceof BoardError) throw new WorkflowError(error.status,"Work unavailable");
      throw error;
    }
  }
  return {scope,sourceVersion,restricted,destinations,visible:sees,open,
    draftable(botId,threadId,key) {
      return store.taskByThread(botId,threadId)?.creationKey===key && store.newestMessageId(threadId)===undefined;
    },
  };
}
