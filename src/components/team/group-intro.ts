import { effectiveDefaultResponder } from "@/lib/group-routing";
import { intlLocale, t } from "@/lib/i18n";
import type { Bot, Group } from "@/state/store";

const NAMED = 3;

/** "Scout, Payroll and 2 more". */
export function namesOf(names: readonly string[], type: "conjunction" | "disjunction" = "conjunction"): string {
  const shown = names.length > NAMED + 1 ? names.slice(0, NAMED) : names;
  const rest = names.length - shown.length;
  return new Intl.ListFormat(intlLocale(), { type }).format(rest ? [...shown, t("room.intro.more", { count: rest })] : shown);
}

/** What an empty group chat says over its composer: who is in it and how to ask one of them. */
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
