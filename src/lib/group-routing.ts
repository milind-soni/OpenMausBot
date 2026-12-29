import type { Bot, ConfigStatus, Group, GroupDefaultResponder } from "@/state/store";
import { everyoneCallsBots, tagsEveryone } from "../../shared/everyone-mention";
import { departmentMentions, taggableDepartments } from "../../shared/department-mention";
import type { MentionablePerson } from "../../shared/person-mention";
import { mentionsOnlyTeammates } from "../../shared/person-only-mention";
import { resolveMentions } from "../../shared/room-mentions";
import { t } from "./i18n";

export function jevRoomRoutingOn(config: ConfigStatus | null | undefined): boolean {
  return Boolean(config?.decider?.enabled && config.decider.jobs.roomRouting);
}

export function effectiveDefaultResponder(
  group: Pick<Group, "defaultResponder">,
  members: Array<{ id: string }>,
): GroupDefaultResponder {
  const value = group.defaultResponder;
  if (value?.kind === "everyone" || value?.kind === "mentions") return value;
  if (value?.kind === "member" && members.some((member) => member.id === value.botId)) return value;
  if (value?.kind === "auto") {
    return value.fallbackBotId && members.some((member) => member.id === value.fallbackBotId) ? value : { kind: "auto" };
  }
  return members[0] ? { kind: "member", botId: members[0].id } : { kind: "mentions" };
}

export function defaultResponderName(group: Group, members: Bot[]): string | null {
  const value = effectiveDefaultResponder(group, members);
  if (value.kind === "auto") return (members.find((member) => member.id === value.fallbackBotId) ?? members[0])?.name ?? null;
  if (value.kind !== "member") return null;
  return members.find((member) => member.id === value.botId)?.name ?? null;
}

export function groupResponseHint(group: Group, members: Bot[], { jevOn = true }: { jevOn?: boolean } = {}): string {
  if (group.dm) return t("room.hint.dm");
  const value = effectiveDefaultResponder(group, members);
  if (value.kind === "everyone") return t("room.hint.everyone");
  if (value.kind === "mentions") return t("room.hint.mentions");
  if (value.kind === "auto" && jevOn) return t("room.hint.auto");
  const name = defaultResponderName(group, members) ?? t("room.hint.leadFallback");
  return t("room.hint.lead", { name });
}

export function groupComposerHint(group: Group, members: Bot[], { jevOn = true }: { jevOn?: boolean } = {}): string {
  if (group.dm) return t("composer.hint.dm");
  const value = effectiveDefaultResponder(group, members);
  if (value.kind === "everyone") return t("composer.hint.everyone");
  if (value.kind === "mentions") return t("composer.hint.mentions");
  if (value.kind === "auto" && jevOn) return t("composer.hint.auto");
  return t("composer.hint.responder", {
    name: defaultResponderName(group, members) ?? t("composer.hint.lead"),
  });
}

export function openTaskWorking(group: Pick<Group, "threadId" | "working" | "tasks">): boolean {
  const task = group.tasks?.find((candidate) => candidate.threadId === group.threadId);
  return task ? Boolean(task.working) : Boolean(group.working);
}

/** Who answers this line, as the room reads it. `ambiguous`: it @-tags a name several members share and none of them
 * was picked from the @ list, so the room refuses it and nobody answers. */
export function roomRouteForComposer<T extends { id: string; name: string; section?: string; hidden?: boolean }>(
  text: string,
  members: T[],
  group: Pick<Group, "defaultResponder" | "defaultKind">,
  picked: readonly string[] = [],
  people: readonly MentionablePerson[] = [],
  teamLayout = false,
): { responders: T[]; ambiguous: boolean } {
  const available = members.filter((member) => !member.hidden);
  if (everyoneCallsBots(group, teamLayout) && tagsEveryone(text, [...available, ...taggableDepartments(available)].map((one) => one.name))) return { responders: available, ambiguous: false };
  const mentioned = resolveMentions(text, available, picked);
  if (mentioned.ambiguous.length) return { responders: [], ambiguous: true };
  const tagged = [...new Set([...mentioned.bots, ...departmentMentions(text, available)])];
  if (tagged.length) return { responders: tagged, ambiguous: false };
  if (mentionsOnlyTeammates(text, { people, botNames: available.map((one) => one.name) })) return { responders: [], ambiguous: false };
  const fallback = effectiveDefaultResponder(group, available);
  if (fallback.kind === "everyone" || fallback.kind === "auto") return { responders: available, ambiguous: false };
  const lead = fallback.kind === "member" ? available.find((member) => member.id === fallback.botId) : undefined;
  return { responders: lead ? [lead] : [], ambiguous: false };
}

export function roomRespondersForComposer<T extends { id: string; name: string; hidden?: boolean }>(
  text: string,
  members: T[],
  group: Pick<Group, "defaultResponder">,
  picked: readonly string[] = [],
): T[] {
  return roomRouteForComposer(text, members, group, picked).responders;
}

export function goalCoordinatorForComposer<
  T extends { id: string; name: string; hidden?: boolean; chiefOfStaff?: boolean },
>(
  text: string,
  members: T[],
  group: Pick<Group, "defaultResponder">,
  picked: readonly string[] = [],
): T | null {
  const available = members.filter((member) => !member.hidden);
  const explicitlyMentioned = roomRespondersForComposer(
    text,
    available,
    { defaultResponder: { kind: "mentions" } },
    picked,
  )[0];
  if (explicitlyMentioned) return explicitlyMentioned;
  const configuredResponder = group.defaultResponder;
  const lead = configuredResponder?.kind === "member" ? configuredResponder.botId
    : configuredResponder?.kind === "auto" ? configuredResponder.fallbackBotId : undefined;
  if (lead) {
    const configured = available.find((member) => member.id === lead);
    if (configured) return configured;
  }
  return available.find((member) => member.chiefOfStaff) ?? available[0] ?? null;
}

/** Who answers a /btw side question in a room: the bot the question names, else the one already answering beside this
 * thread (`open`), else the bot that would lead a /goal here, the room's lead. @everyone names no one bot. `sameName`:
 * the question @-tags a name several members share and none was picked, so it must not be sent until one is. */
export function sideQuestionBotForComposer<
  T extends { id: string; name: string; hidden?: boolean; chiefOfStaff?: boolean },
>(
  text: string,
  members: T[],
  group: Pick<Group, "defaultResponder">,
  picked: readonly string[] = [],
  open?: string,
): { bot: T | null; sameName: T[] | null } {
  const available = members.filter((member) => !member.hidden);
  const mentioned = resolveMentions(text, available, picked);
  const named = mentioned.ambiguous.length ? undefined : [...mentioned.bots, ...departmentMentions(text, available)][0];
  const bot = named ?? available.find((member) => member.id === open) ?? goalCoordinatorForComposer("", available, group);
  return { bot, sameName: mentioned.ambiguous[0] ?? null };
}

/** The room's refusal for a line that @-tags a shared name, shown before a /btw leaves the composer. */
export function sameNameNotice(sharing: readonly { name: string; title?: string; chiefOfStaff?: boolean }[]): string {
  const choices = sharing.map((bot) => {
    const role = bot.title?.trim() || (bot.chiefOfStaff ? t("server.rooms.sameName.chief") : "");
    return role ? t("server.rooms.sameName.choice", { name: bot.name, role }) : bot.name;
  });
  const name = sharing[0]?.name ?? "";
  return choices.length === 2
    ? t("server.rooms.sameName.two", { name, first: choices[0]!, second: choices[1]! })
    : t("server.rooms.sameName.many", { name, count: choices.length, choices: choices.join("; ") });
}
