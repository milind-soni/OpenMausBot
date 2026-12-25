import { higherLevel, sharedLevel, type BotAccessLevel } from "../../../shared/bot-access";
import { botOwner } from "../../../shared/bot-owner";
import type { DepartmentPerson } from "../../../shared/departments";
import { activeLocale, intlLocale, t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { hasFiniteCost, usdText } from "@/lib/usage";
import type { Bot } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { accessOfBot } from "../bot-access/access";
import type { UsageCapView } from "../UsageCaps";
import { untouchedChief } from "./list";

export type DepartmentMembers = Readonly<Record<string, readonly DepartmentPerson[]>>;

const byName = (a: Bot, b: Bot) => a.name.localeCompare(b.name);
const isTeams = (bot: Bot) => !bot.defaultBot?.person && !isPlaceId(bot.id);

/** Every bot of the team by name. A person's own MausBot is theirs alone and is no bot of the team. */
export const teamBots = (bots: readonly Bot[]): Bot[] => bots.filter((bot) => !bot.hidden && isTeams(bot) && !untouchedChief(bot)).sort(byName);

/** What a person leaves behind: every bot they own that is still here, archived ones too. */
export const ownedBy = (bots: readonly Bot[], email: string): Bot[] => bots.filter((bot) => botOwner(bot) === email && !bot.movedTo && isTeams(bot)).sort(byName);

const RANK: Record<string, number> = { owner: 0, admin: 1 };
export const inOrder = (people: readonly TeamPerson[]): TeamPerson[] =>
  [...people].sort((a, b) => (RANK[a.role] ?? 2) - (RANK[b.role] ?? 2) || a.name.localeCompare(b.name));

/** Someone's address where another person here has the same name: it tells the two apart. */
export const twinAddress = ({ email, name }: Pick<TeamPerson, "email" | "name">, people: ReadonlyArray<Pick<TeamPerson, "email" | "name">>): string | undefined =>
  people.some((other) => other.email !== email && other.name === name) ? email : undefined;

const departmentOf = (bot: Bot, members: DepartmentMembers) => members[bot.section?.trim() ?? ""] ?? [];

export interface Reach {
  level: BotAccessLevel;
  /** What they would still have with nothing given to them by name. */
  inherited: BotAccessLevel;
  owner: boolean;
  /** The department that gives them what they inherit; absent when everyone on the team has it. */
  department?: string;
}

export function reachOf(bot: Bot, email: string, members: DepartmentMembers): Reach {
  const access = accessOfBot(bot);
  if (botOwner(bot) === email) return { level: "edit", inherited: "edit", owner: true };
  const { [email]: own = "none", ...people } = access.people;
  const everyone = sharedLevel({ ...access, people }, email);
  const listed = departmentOf(bot, members).filter((person) => person.email?.trim().toLowerCase() === email);
  const department: BotAccessLevel = listed.some((person) => person.lead) ? "edit" : listed.length ? "chat" : "none";
  const inherited = higherLevel(everyone, department);
  return { level: higherLevel(inherited, own), inherited, owner: false, ...(department !== "none" && inherited !== everyone ? { department: bot.section!.trim() } : {}) };
}

export function sharedWith(bot: Bot, members: DepartmentMembers): string {
  const access = accessOfBot(bot), owner = botOwner(bot);
  if (access.everyone !== "none") return t("teamHome.bots.everyone");
  const people = new Set([...Object.keys(access.people), ...departmentOf(bot, members).flatMap((person) => person.email?.trim().toLowerCase() || [])]);
  if (owner) people.delete(owner);
  if (!people.size) return t("teamHome.bots.notShared");
  return people.size === 1 ? t("team.people.countOne") : t("team.people.countMany", { count: people.size });
}

/** Dollars as a person reads them: cents while they matter, whole dollars from a hundred on. */
export function money(usd: number): string {
  if (Number.isInteger(usd) || usd >= 100) {
    return activeLocale() === "en" ? `$${Math.round(usd).toLocaleString("en-US")}`
      : new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(usd);
  }
  return usdText(Math.max(usd, 0.01), 2);
}

export interface UsageByPerson {
  groups: ReadonlyArray<{ key: string; label: string; costUsd: number | null }>;
  total: { costUsd: number | null; turns: number };
  caps: UsageCapView | null;
}

/** What ran this month with no person behind it: routines, and bots asking each other. */
export const spentAlone = (usage: UsageByPerson | null): number =>
  (usage?.groups ?? []).reduce((sum, { key, costUsd }) => key.startsWith("user:") || !hasFiniteCost(costUsd) ? sum : sum + Math.max(costUsd, 0), 0);

export const spentBy = (usage: UsageByPerson | null, email: string): number | null => {
  const usd = usage?.groups.find((group) => group.key === `user:${email}`)?.costUsd;
  return hasFiniteCost(usd) && usd > 0 ? usd : null;
};

/** Who spent most comes first, then everyone who spent nothing, as `inOrder` has them. */
export function bySpending(people: readonly TeamPerson[], usage: UsageByPerson | null): TeamPerson[] {
  const spent = new Map(people.map(({ email }) => [email, spentBy(usage, email) ?? 0]));
  return inOrder(people).sort((a, b) => spent.get(b.email)! - spent.get(a.email)!);
}

/** This month in UTC, which is how the limit counts it. */
export function thisMonth(now = new Date()): { from: string; to: string } {
  const today = now.toISOString().slice(0, 10);
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

export function limitText(caps: UsageCapView): string {
  const limits = { ...caps.server, ...caps.env.values?.server };
  const said = [limits.monthlyUsd && t("teamHome.limit.month", { amount: money(limits.monthlyUsd) }), limits.dailyUsd && t("teamHome.limit.day", { amount: money(limits.dailyUsd) })].filter(Boolean);
  if (said.length) return said.join(", ");
  return t(caps.caps.length ? "teamHome.limit.other" : "teamHome.limit.none");
}

/** What was typed as a limit: 0 for none, null when it is no amount. */
export function typedLimit(text: string): number | null {
  const bare = text.trim().replace(/^\$/, "").replace(/,/g, "").trim();
  if (!bare) return 0;
  const usd = Number(bare);
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}
