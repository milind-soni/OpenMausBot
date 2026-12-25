import { higherLevel, sharedLevel, type BotAccessLevel } from "../../../shared/bot-access";
import { botOwner, nameFromEmail } from "../../../shared/bot-owner";
import type { DepartmentPerson } from "../../../shared/departments";
import { describeEntry, whoLabel, type ActivityEntry } from "@/lib/activity";
import { clockOptions, namesLocale } from "@/lib/clock-time";
import { activeLocale, intlLocale, t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { hasFiniteCost, usdText } from "@/lib/usage";
import { en, type LocaleKey } from "@/locales";
import type { Bot } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { accessOfBot } from "../bot-access/access";
import type { UsageCapView } from "../UsageCaps";

export type DepartmentMembers = Readonly<Record<string, readonly DepartmentPerson[]>>;

const byName = (a: Bot, b: Bot) => a.name.localeCompare(b.name);
const isTeams = (bot: Bot) => !bot.defaultBot?.person && !isPlaceId(bot.id);

/** Every bot of the team by name. A person's own MausBot is theirs alone and is no bot of the team. */
export const teamBots = (bots: readonly Bot[]): Bot[] => bots.filter((bot) => !bot.hidden && isTeams(bot)).sort(byName);

/** What a person leaves behind: every bot they own that is still here, archived ones too. */
export const ownedBy = (bots: readonly Bot[], email: string): Bot[] => bots.filter((bot) => botOwner(bot) === email && !bot.movedTo && isTeams(bot)).sort(byName);

const RANK: Record<string, number> = { owner: 0, admin: 1 };
/** The Owner, the Admins, then everyone else, each by name. */
export const inOrder = (people: readonly TeamPerson[]): TeamPerson[] =>
  [...people].sort((a, b) => (RANK[a.role] ?? 2) - (RANK[b.role] ?? 2) || a.name.localeCompare(b.name));

const departmentOf = (bot: Bot, members: DepartmentMembers) => members[bot.section?.trim() ?? ""] ?? [];

export interface Reach {
  level: BotAccessLevel;
  /** What they would still have with nothing given to them by name. */
  inherited: BotAccessLevel;
  owner: boolean;
  /** The department that gives them what they inherit; absent when everyone on the team has it. */
  department?: string;
}

/** What one member of the team may do with a bot, and where they get it. */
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

/** Who besides its owner a bot is shared with. */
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

export interface Spender { key: string; name: string; usd: number }

/** Who spent, the most first. What no person started is one line of its own. */
export function spenders(usage: UsageByPerson, people: readonly TeamPerson[]): Spender[] {
  const names = new Map(people.map((person) => [`user:${person.email}`, person.name]));
  const found: Spender[] = [];
  let alone = 0;
  for (const { key, label, costUsd } of usage.groups) {
    if (!hasFiniteCost(costUsd) || costUsd <= 0) continue;
    if (key.startsWith("user:")) found.push({ key, name: names.get(key) ?? nameFromEmail(label), usd: costUsd });
    else alone += costUsd;
  }
  if (alone) found.push({ key: "alone", name: t("teamHome.spending.alone"), usd: alone });
  return found.sort((a, b) => b.usd - a.usd);
}

export const spentBy = (usage: UsageByPerson | null, email: string): number | null => {
  const usd = usage?.groups.find((group) => group.key === `user:${email}`)?.costUsd;
  return hasFiniteCost(usd) && usd > 0 ? usd : null;
};

/** This month in UTC, which is how the limit counts it. */
export function thisMonth(now = new Date()): { from: string; to: string } {
  const today = now.toISOString().slice(0, 10);
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

/** The limits on the whole team in words, the monthly one first. */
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

type AdminEntry = Extract<ActivityEntry, { type: "admin" }>;

const DONE: Record<string, LocaleKey> = {
  "bot.create": "teamHome.history.made", "bot.update": "teamHome.history.changed", "bot.delete": "teamHome.history.deleted",
  "access.update": "teamHome.history.shared", "visibility.update": "teamHome.history.shared", "access.allow": "teamHome.history.allowed", "access.decline": "teamHome.history.declined",
  "owner.update": "teamHome.history.owner", "bot.pause": "teamHome.history.paused", "bot.resume": "teamHome.history.resumed",
  "all.pause": "teamHome.history.pausedAll", "all.resume": "teamHome.history.resumedAll", "budget.update": "teamHome.history.limit", "mcp.update": "teamHome.history.apps",
};
const RULE: Record<string, LocaleKey> = {
  makeBots: "teamHome.history.rule.makeBots", shareWithEveryone: "teamHome.history.rule.shareWithEveryone", connectApps: "teamHome.history.rule.connectApps",
};

function said(entry: AdminEntry, nameOf: (who: string) => string): string {
  const who = nameOf(entry.who), name = nameOf(entry.target?.name ?? "");
  if (entry.action === "member.left") return t("teamHome.history.left", { name });
  const owner = entry.action === "owner.update" ? entry.after?.owner : undefined;
  if (typeof owner === "string") return t("teamHome.history.gave", { who, name, to: nameOf(owner) });
  if (entry.action === "config.update" && entry.changed?.every((path) => path === "everyBotRules")) return t("teamHome.history.everyBot", { who });
  const key = entry.action === "rules.update" ? RULE[entry.target?.id ?? ""] : DONE[entry.action];
  if (key) return t(key, { who, name });
  return Object.hasOwn(en, `activity.action.${entry.action}`) ? t("teamHome.history.other", { who, what: describeEntry(entry) }) : t("teamHome.history.settings", { who });
}

export interface HistoryLine { key: string; text: string; when: string }

/** What people changed on the team, the newest first. The same change several times in a row is one line. */
export function historyLines(entries: readonly ActivityEntry[], people: readonly TeamPerson[], now = new Date()): HistoryLine[] {
  const names = new Map(people.map((person) => [person.email, person.name]));
  const nameOf = (who: string) => names.get(who) ?? (/^\S+@\S+$/.test(who) ? nameFromEmail(who) : whoLabel(who));
  const lines: HistoryLine[] = [];
  entries.forEach((entry, index) => {
    if (entry.type !== "admin") return;
    const text = said(entry, nameOf);
    if (lines.at(-1)?.text !== text) lines.push({ key: `${entry.at}-${index}`, text, when: shortTime(new Date(entry.at), now) });
  });
  return lines;
}

/** The time for today, the day for anything older. */
function shortTime(at: Date, now: Date): string {
  if (Number.isNaN(at.getTime())) return "";
  if (at.toDateString() === now.toDateString()) return at.toLocaleTimeString(intlLocale(), clockOptions(intlLocale()));
  return at.toLocaleDateString(namesLocale(), { month: "short", day: "numeric", ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}
