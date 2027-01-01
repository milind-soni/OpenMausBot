import type { CampaignTarget } from "../../shared/workflows.ts";
import type { RequestAuth } from "../request-auth.ts";
import { hashText } from "../skill-ownership/sections.ts";
import type { CampaignAccess } from "../workflows/campaigns.ts";
import { canonical } from "../workflows/store.ts";
import type { DecisionHost } from "./workflow-decisions.ts";

export function campaignAccess(host:DecisionHost, auth:RequestAuth, tenant:string, team:boolean,
  actor:string, target:CampaignTarget):CampaignAccess|undefined {
  const visible=host.visible(auth);
  const people=team ? host.reviewers?.() : undefined;
  const current=team ? people?.find(person=>person.id===actor)?.visible : visible;
  if (!current) return;
  const views=[visible,current];
  const bots="botId" in target ? [target.botId] : host.store.group(target.groupId)?.memberIds;
  if (!bots?.length) return;
  const versions=[];
  for (const id of [...bots].sort()) {
    const bot=host.store.bot(id);
    if (!bot || bot.hidden || bot.movedTo || views.some(v=>!v.bot(id))) return;
    versions.push([id,bot.createdAt]);
  }
  const writable=views.every(v=>bots.every(id=>["chat","edit"].includes(v.level(id))));
  if ("botId" in target) {
    return {scope:{tenant,actor,audience:{kind:"private",personKey:actor}},bots,reviewer:actor,
      canEdit:writable,source:hashText(canonical(versions))};
  }
  const {groupId,threadId}=target;
  const room=host.store.group(groupId);
  if (!team || !room || room.dm || views.some(v=>!v.group(groupId) || !v.thread(threadId)) ||
      host.privateTo(threadId) || host.confined(threadId) || host.shared(threadId) ||
      !host.store.groupTaskByThread(groupId,threadId)) return;
  const item=host.board.get(threadId);
  const flow=item?.handoff;
  const last=flow?.deliveries.at(-1);
  if (!item || item.groupId!==groupId || item.threadId!==threadId || item.state!=="done" ||
      item.createdBy.kind!=="person" || !flow?.review || flow.phase!=="approved" ||
      !last?.reviewer || last.feedback || (flow.target.kind==="bot" && !bots.includes(flow.target.id))) return;
  const reviewer=item.createdBy.id;
  const readers=people?.filter(({visible:v})=>v.group(groupId) && v.thread(threadId)).map(p=>p.id).sort();
  if (!readers?.includes(reviewer)) return;
  const admin=auth.scopes.includes("admin") && views.every(v=>!v.member);
  const source=hashText(canonical([versions,readers,reviewer,item.createdAt,item.updatedAt,flow.deliveries.length,last.at]));
  return {scope:{tenant,actor,audience:{kind:"room",groupId}},bots,reviewer,source,
    canEdit:writable && (admin || reviewer===actor)};
}
