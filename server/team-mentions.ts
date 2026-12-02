import { mentionedDepartmentNames, taggableDepartments } from "../shared/department-mention.ts";
import { tagsEveryone } from "../shared/everyone-mention.ts";
import { teammateMentions, type MentionablePerson } from "../shared/person-mention.ts";
import { mentionsOnlyTeammates } from "../shared/person-only-mention.ts";
import type { RoomThreadOwner } from "../shared/room-threads.ts";
import { personKey } from "./person-key.ts";
import { mentionedBots, type BotRecord } from "./store.ts";

export type DepartmentMembersMap = Record<string, ReadonlyArray<{ email?: string }>>;

/** Whether the line @-tags at least one teammate, a name a bot shares being the bot's. */
export function tagsTeammate(text: string, people: readonly MentionablePerson[], botNames: readonly string[]): boolean {
  return people.length > 0 && teammateMentions(text, people, botNames).length > 0;
}

/** True when a room message @-mentions teammates (or a department's people) without addressing any bot in the room or @everyone. */
export function isPeopleOnlyGroupMention(input: {
  text: string;
  availableMembers: readonly Pick<BotRecord, "name" | "section" | "hidden">[];
  allBotNames: readonly string[];
  explicitRoomRespondersCount: number;
  people: readonly MentionablePerson[];
  departmentMembers: DepartmentMembersMap;
}): boolean {
  if (input.explicitRoomRespondersCount > 0) return false;
  const everyoneTagged = tagsEveryone(
    input.text,
    [...input.availableMembers, ...taggableDepartments(input.availableMembers)].map((one) => one.name),
  );
  if (everyoneTagged) return false;
  const deptNames = Object.keys(input.departmentMembers);
  if (mentionsOnlyTeammates(input.text, {
    people: input.people,
    botNames: input.allBotNames,
    departmentNames: deptNames,
  })) return true;
  if (!deptNames.length) return false;
  const taggedDepts = mentionedDepartmentNames(input.text, deptNames, input.allBotNames);
  return taggedDepts.some((dept) => (input.departmentMembers[dept]?.length ?? 0) > 0);
}

/** True when a shared Team Cloud bot chat message @-mentions teammates (or a department's people) without addressing this bot. */
export function isPeopleOnlyBotMention(input: {
  bot: Pick<BotRecord, "id" | "name" | "defaultBot">;
  isPrivateThread: boolean;
  text: string;
  mentions?: readonly string[];
  allBotNames: readonly string[];
  people: readonly MentionablePerson[];
  departmentMembers: DepartmentMembersMap;
}): boolean {
  if (input.bot.defaultBot?.person || input.isPrivateThread) return false;
  if (mentionedBots(input.text, [input.bot], input.mentions).length > 0) return false;
  const deptNames = Object.keys(input.departmentMembers);
  if (mentionsOnlyTeammates(input.text, {
    people: input.people,
    botNames: input.allBotNames,
    departmentNames: deptNames,
  })) return true;
  if (!deptNames.length) return false;
  const taggedDepts = mentionedDepartmentNames(input.text, deptNames, input.allBotNames);
  return taggedDepts.some((dept) => (input.departmentMembers[dept]?.length ?? 0) > 0);
}

/** Resolves a thread owner assignment against active Team Cloud people so only real org members can own threads. */
export function resolveTeamThreadOwner(
  input: { id: string; name?: string; email?: string },
  people: ReadonlyArray<{ email: string; leftAt?: number }>,
  personName: (key: string) => string | undefined,
): RoomThreadOwner | null {
  const active = people.filter((one) => one.leftAt === undefined);
  const email = (input.email ?? input.id).trim().toLowerCase();
  const hit = active.find((one) => one.email.toLowerCase() === email || personKey({ id: "", email: one.email }) === input.id);
  if (!hit) return null;
  const key = personKey({ id: "", email: hit.email });
  const known = personName(key)?.trim();
  const sent = input.name?.trim();
  const name = (known && !known.includes("@") ? known : undefined) || (sent && !sent.includes("@") ? sent : undefined) || known || hit.email.split("@")[0] || hit.email;
  return { id: key, name, email: hit.email };
}
