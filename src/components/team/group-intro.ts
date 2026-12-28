import { effectiveDefaultResponder } from "@/lib/group-routing";
import { intlLocale, t } from "@/lib/i18n";
import type { Bot, Group } from "@/state/store";
import { untouchedChief } from "./list";

const NAMED = 3;

/** The bots a group is said to have: the Chief nobody has written to only where it answers for the group. */
export const groupBots = (group: Pick<Group, "defaultResponder">, members: readonly Bot[]): Bot[] =>
  members.filter((bot) => !untouchedChief(bot) || (group.defaultResponder.kind === "member" && group.defaultResponder.botId === bot.id));

/** "Scout, Payroll and 2 more". */
export function namesOf(names: readonly string[], type: "conjunction" | "disjunction" = "conjunction"): string {
  const shown = names.length > NAMED + 1 ? names.slice(0, NAMED) : names;
  const rest = names.length - shown.length;
  return new Intl.ListFormat(intlLocale(), { type }).format(rest ? [...shown, t("room.intro.more", { count: rest })] : shown);
}

export function groupIntro(group: Pick<Group, "defaultResponder">, members: readonly Pick<Bot, "id" | "name">[], team: string): string {
  if (!members.length) return t("room.intro.people", { team });
  const responder = effectiveDefaultResponder(group, [...members]);
  if (responder.kind === "member") {
    const name = members.find((member) => member.id === responder.botId)!.name;
    const others = members.filter((member) => member.id !== responder.botId).map((member) => member.name);
    return others.length ? t("room.intro.lead", { name, others: namesOf(others, "disjunction") }) : t("room.intro.leadAlone", { name });
  }
  const names = namesOf(members.map((member) => member.name));
  if (members.length === 1) return t(responder.kind === "mentions" ? "room.intro.mentionOne" : "room.intro.leadAlone", { name: names });
  return t(responder.kind === "mentions" ? "room.intro.mentions" : responder.kind === "everyone" ? "room.intro.everyone" : "room.intro.auto", { names });
}

/** Who can read a group with these bots in it. The server lets in whoever can see its bots, and refuses to mix bots seen by
 * different people unless the group is open to everyone who sees any one of them: so one bot open to all opens the group. */
export function groupReaders(bots: readonly Pick<Bot, "name" | "onlyPeopleAdded">[], team: string): string {
  return bots.length && bots.every((bot) => bot.onlyPeopleAdded)
    ? t("room.readers.shared", { bots: namesOf(bots.map((bot) => bot.name), "disjunction") })
    : t("room.readers.everyone", { team });
}
