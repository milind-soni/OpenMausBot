import { createHash } from "node:crypto";
import { routineVisible, type VisibleSet } from "../bot-visibility.ts";
import { isReadAndDraftEngine } from "../read-and-draft.ts";
import type { RequestAuth } from "../request-auth.ts";
import { routineEdits } from "../routes/routines.ts";
import type { GroupRecord } from "../store.ts";
import type { ExampleAccess } from "../workflows/examples.ts";
import { WorkflowError } from "../workflows/store.ts";
import type { SetupHost } from "./workflow-setup.ts";

export interface ExampleHost {
  reviewers?(): {id: string; name: string; visible: VisibleSet}[];
  managesGroup?(auth: RequestAuth, group: GroupRecord): boolean;
}

export function exampleAccess(host: SetupHost & ExampleHost, auth: RequestAuth, visible: VisibleSet,
  actor: string, tenant: string, team: boolean): ExampleAccess {
  const routes = host.routineRoutes;
  const editable = !routes.moveFrozen() && !(auth.kind === "session" && auth.session.installation);
  const bots = editable ? host.store.bots.filter(bot => !bot.hidden && !bot.movedTo &&
    visible.bot(bot.id) && visible.level(bot.id) === "edit" &&
    (team || isReadAndDraftEngine(host.setupDriver(bot.id)))).map(({id, name}) => ({id, name})) : [];
  const choices = new Set(bots.map(bot => bot.id));
  const people = team && editable ? host.reviewers?.() ?? [] : [];
  const audiences: Record<string, string> = Object.create(null);
  const readers: Record<string, string[]> = Object.create(null);
  const groups = team && people.some(person => person.id === actor) ? host.store.groups.flatMap(group => {
    const {id, name, memberIds} = group;
    if (group.dm || !visible.group(id) || !memberIds.length || !memberIds.every(bot => choices.has(bot)) ||
        !host.managesGroup?.(auth, group)) return [];
    const humans = people.filter(person => person.visible.group(id));
    const reviewers = humans.filter(person => memberIds.every(bot => ["edit","chat"].includes(person.visible.level(bot))))
      .map(({id, name}) => ({id, name}));
    if (!reviewers.length) return [];
    const members = [id, [...memberIds].sort(), humans.map(person => person.id).sort()];
    audiences[id] = createHash("sha256").update(JSON.stringify(members)).digest("hex");
    readers[id] = [...bots.filter(bot => memberIds.includes(bot.id)), ...humans].map(member => member.name);
    return [{id, name, botIds: memberIds, reviewers}];
  }) : [];
  const members = new Set(groups.flatMap(group => group.botIds));
  return {
    actor, tenant, team, groups, audiences, readers, bots: team ? bots.filter(bot => members.has(bot.id)) : bots,
    prepare(body) {
      if (team || !choices.has(body.botId)) throw new WorkflowError(403, "Schedule unavailable");
      const manager = routes.routines();
      const edits = routineEdits(routes, auth, visible, manager);
      const refused = edits.routineBodyRefusal(body);
      if (refused) throw new WorkflowError(refused.status, "Schedule unavailable");
      return (id, pending) => {
        if (pending && !manager.routineHeld(id)) edits.create(body, id);
        const saved = manager.routineById(id);
        if (!saved || !routineVisible(saved, visible) || !visible.mayChangeRoutine(saved) || routes.authorBarred?.(id) ||
            saved.sourceThreadId || saved.resultsThreadId || saved.groupId || host.home(saved) !== null) {
          throw new WorkflowError(404, "Schedule unavailable");
        }
        return saved;
      };
    },
  };
}
