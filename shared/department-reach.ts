import { botOwner, type OwnedBot } from "./bot-owner.ts";
import type { DepartmentReach } from "./departments.ts";

export interface ReachBot extends OwnedBot {
  id: string;
  hidden?: boolean;
  managedSections?: string[];
}

const departmentOf = (bot: Pick<ReachBot, "section">): string => bot.section?.trim() || "";

/** A Chief of Staff nobody owns, in charge of `department`: its own, or one it was put in charge of. A Chief someone owns
 * answers for that person's bots, not for a department. */
export function inChargeOf(bot: ReachBot, department: string): boolean {
  if (bot.chiefOfStaff !== true || botOwner(bot)) return false;
  return departmentOf(bot) === department ||
    (Array.isArray(bot.managedSections) && bot.managedSections.some((name) => typeof name === "string" && name.trim() === department));
}

/** The Chiefs in charge of `department`, its own first. */
export function departmentChiefs<T extends ReachBot>(bots: readonly T[], department: string): T[] {
  return bots.filter((bot) => !bot.hidden && inChargeOf(bot, department))
    .sort((a, b) => Number(departmentOf(b) === department) - Number(departmentOf(a) === department));
}

/** Whether anyone is in charge of `department`. */
export const departmentHasChief = (bots: readonly ReachBot[], department: string): boolean =>
  bots.some((bot) => !bot.hidden && inChargeOf(bot, department));

/** Who speaks for a department across the wall: its Chiefs, or every bot in it while nobody is in charge of it. */
export function speaksForDepartment(bot: ReachBot, bots: readonly ReachBot[]): boolean {
  const department = departmentOf(bot);
  return inChargeOf(bot, department) || !departmentHasChief(bots.filter((other) => other.id !== bot.id), department);
}

/** A team's own rules from its admin portal, on top of the app's department rule. Department names are trimmed; bot ids
 * are the Cloud's own. */
export interface TeamCoordinationRules {
  /** The strictest department rule: the Cloud runs the stricter of this and the app's own choice. */
  reach?: "chiefs" | "closed";
  /** One way: a bot in the first department never hands work to a bot in the second, Chiefs included. */
  blocked?: [string, string][];
  /** One way, for each bot's own hand-offs. `also` lets it past the department rule only, never past a block, `only` or
   * `never`, or who can see the bots. */
  bots?: Record<string, { only?: string[]; never?: string[]; also?: string[] }>;
}

const STRICTNESS: Record<DepartmentReach, number> = { open: 0, chiefs: 1, closed: 2 };
/** The stricter of the app's own department rule and the team's floor. */
export const stricterReach = (own: DepartmentReach | undefined, floor: TeamCoordinationRules["reach"] | undefined): DepartmentReach =>
  floor && STRICTNESS[floor] > STRICTNESS[own ?? "open"] ? floor : own ?? "open";

const botRules = (rules: TeamCoordinationRules | null | undefined, id: string) => rules?.bots && Object.hasOwn(rules.bots, id) ? rules.bots[id] : undefined;

/** Which of the team's own rules stops `from` handing work to `target`, or null. Unlike the department rule these hold
 * everywhere: in a department, in a room, for a Chief and for a person's own MausBot. */
export function teamRuleWall(from: ReachBot, target: ReachBot, rules: TeamCoordinationRules | null | undefined): "never" | "only" | "blocked" | null {
  if (!rules) return null;
  const own = botRules(rules, from.id);
  if (own?.never?.includes(target.id)) return "never";
  if (own?.only && !own.only.includes(target.id)) return "only";
  const [mine, theirs] = [departmentOf(from), departmentOf(target)];
  if (mine && theirs && mine !== theirs && rules.blocked?.some(([a, b]) => a.trim() === mine && b.trim() === theirs)) return "blocked";
  return null;
}

/** Whether the team's rules let `from` past the department rule to `target`. */
export const worksAlsoWith = (from: ReachBot, target: ReachBot, rules: TeamCoordinationRules | null | undefined): boolean =>
  botRules(rules, from.id)?.also?.includes(target.id) === true;

/** Who the other bots hand work to while the Chief coordinates: a Chief of Staff, or a person's own MausBot. */
export const coordinates = (bot: Pick<ReachBot, "chiefOfStaff" | "defaultBot">): boolean => bot.chiefOfStaff === true || Boolean(bot.defaultBot);

/** While the Chief coordinates: a hand-off with neither of them at either end. */
export const skipsChief = (from: ReachBot, target: ReachBot): boolean => !coordinates(from) && !coordinates(target);

/** Why a department rule stops `from` reaching `target` on its own, or null when it does not. `no-chief`: neither
 * department has a Chief, and two departments only meet through one. */
export type DepartmentWall = "closed" | "through-own-chief" | "through-their-chief" | "no-chief";

/** The department rule alone, for two bots the rest of the reach rules already allow. Bots outside any department, two bots
 * in one department, a person's own MausBot and a Chief someone owns with that person's bots are never walled; a Chief in
 * charge of a department reaches into it under every rule. */
export function departmentWall(from: ReachBot, target: ReachBot, reach: DepartmentReach | undefined, bots: readonly ReachBot[]): DepartmentWall | null {
  if (!reach || reach === "open") return null;
  const [mine, theirs] = [departmentOf(from), departmentOf(target)];
  if (!mine || !theirs || mine === theirs || from.defaultBot || target.defaultBot) return null;
  const owner = botOwner(from), targetOwner = botOwner(target);
  if ((from.chiefOfStaff && owner && owner === targetOwner) || (target.chiefOfStaff && targetOwner && targetOwner === owner)) return null;
  if (inChargeOf(from, theirs) || inChargeOf(target, mine)) return null;
  if (reach === "closed") return "closed";
  if (!speaksForDepartment(from, bots)) return "through-own-chief";
  if (!speaksForDepartment(target, bots)) return "through-their-chief";
  return inChargeOf(from, mine) || inChargeOf(target, theirs) ? null : "no-chief";
}
