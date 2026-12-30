import { accessFromVisibility, atLeast, changedAccess, type BotAccess, type BotAccessChange, type BotAccessLevel, type GrantedLevel } from "../../../shared/bot-access";
import type { DepartmentPerson } from "../../../shared/departments";
import { api, type Bot } from "@/state/store";
import type { TeamPeople, TeamPerson } from "@/state/team-people";

/** The sharing this copy of the bot carries; an admin's copy from an older server carries only its visibility. */
export function accessOfBot(bot: Pick<Bot, "access" | "visibility">): BotAccess {
  return bot.access ?? accessFromVisibility(bot.visibility);
}

/** Whether this person may change the bot's sharing; off a team nobody shares a bot. */
export const canShare = (bot: Pick<Bot, "yourAccess">): boolean => bot.yourAccess === "edit";

/** The level a person gets when added; there is none to give when everyone already edits. */
export const levelWhenAdded = (everyone: BotAccessLevel): GrantedLevel | null => (everyone === "edit" ? null : "chat");

/** Admins and the owner can always edit, so they are never added; everyone else on the team not yet added can be. */
export function addablePeople(team: Pick<TeamPeople, "people">, access: BotAccess, owner: string | null, query: string): TeamPerson[] {
  const wanted = query.trim().toLowerCase();
  return team.people
    .filter((person) => person.role === "member" && person.email !== owner && !Object.hasOwn(access.people, person.email))
    .filter((person) => !wanted || person.name.toLowerCase().includes(wanted) || person.email.includes(wanted))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function withPerson(access: BotAccess, email: string, level: GrantedLevel | null): BotAccess {
  return changedAccess(access, { people: { [email]: level } });
}

export const personOf = (entry: string, team: Pick<TeamPeople, "people"> | null): TeamPerson | null => team?.people.find((person) => person.email === entry) ?? null;
export const nameOf = (entry: string, team: Pick<TeamPeople, "people"> | null): string => personOf(entry, team)?.name ?? entry;

export async function saveOwner(botId: string, email: string): Promise<Bot> {
  const answer = await api<{ bot: Bot }>(`/api/bots/${botId}/reports-to`, { method: "PUT", body: JSON.stringify({ email }) });
  return answer.bot;
}

/** Only what this change names, so a teammate's change at the same moment stays. */
export async function changeAccess(botId: string, change: BotAccessChange): Promise<Bot> {
  const answer = await api<{ bot: Bot }>(`/api/bots/${botId}/access`, { method: "PATCH", body: JSON.stringify(change) });
  return answer.bot;
}

/** A change this person made to a bot's sharing, on the sharing as they saw it. */
export interface AccessChange { change: BotAccessChange; before: BotAccess; text: string }

/** Puts back what the change set, and nothing else. What a teammate has changed again since stays as they left it; with
 * nothing of the change left to take back, this fails. */
export async function undoAccess(bot: Pick<Bot, "id" | "access" | "visibility">, { change, before }: Pick<AccessChange, "change" | "before">): Promise<Bot> {
  const now = accessOfBot(bot);
  // This page's copy may not show the change yet: what it replaced counts as it still standing.
  const stands = (current: BotAccessLevel | undefined, set: BotAccessLevel | null | undefined, was: BotAccessLevel | undefined) => current === (set ?? undefined) || current === was;
  const people = Object.entries(change.people ?? {}).filter(([entry, level]) => stands(now.people[entry], level, before.people[entry]))
    .map(([entry]) => [entry, before.people[entry] ?? null] as const);
  const everyone = change.everyone !== undefined && stands(now.everyone, change.everyone, before.everyone);
  if (!people.length && !everyone) throw new Error("changed again since");
  return changeAccess(bot.id, { ...(everyone ? { everyone: before.everyone } : {}), ...(people.length ? { people: Object.fromEntries(people) } : {}) });
}

/** Files the bot in a department, whose people then use it, or takes it out. An admin may move any bot; a Lead moves the
 * bots they can edit, in and out of their own department. */
export async function saveDepartment(botId: string, section: string, inside: boolean, admin: boolean): Promise<{ sections: string[]; bots: Bot[] }> {
  return api(`/api/sidebar-sections${admin ? "" : "/bots"}?section=${encodeURIComponent(section)}`,
    { method: "PUT", body: JSON.stringify({ addBotIds: inside ? [botId] : [], removeBotIds: inside ? [] : [botId] }) });
}

export type DepartmentMembers = Readonly<Record<string, readonly DepartmentPerson[]>>;
type Team = Pick<TeamPeople, "people" | "me" | "admin">;

const peopleOf = (members: DepartmentMembers, section: string) =>
  new Map((members[section] ?? []).flatMap((person) => (person.email ? [[person.email.trim().toLowerCase(), person] as const] : [])));

export function departmentSize(members: DepartmentMembers, section: string, team: Pick<TeamPeople, "people">): number {
  const listed = peopleOf(members, section);
  return team.people.filter((person) => listed.has(person.email)).length;
}

export function mayMoveDepartment(members: DepartmentMembers, section: string, team: Team): boolean {
  return team.admin || Boolean(team.me && peopleOf(members, section).get(team.me.email)?.lead);
}

export function addableDepartments(members: DepartmentMembers, team: Team): Array<{ name: string; count: number }> {
  return Object.keys(members)
    .filter((name) => name && mayMoveDepartment(members, name, team))
    .map((name) => ({ name, count: departmentSize(members, name, team) }))
    .filter((department) => department.count > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The people to list under what everyone gets: whoever has more than that by name, and whoever was changed just now
 * (`kept`), so a row never leaves under the pointer. The last one added comes first. */
export function listedEntries(access: BotAccess, owner: string | null, team: Pick<TeamPeople, "people"> | null, added: readonly string[], kept: readonly string[]): string[] {
  const place = (entry: string) => { const at = added.lastIndexOf(entry); return at < 0 ? added.length : added.length - 1 - at; };
  return Object.keys(access.people)
    .filter((entry) => entry !== owner && (added.includes(entry) || kept.includes(entry) || !atLeast(access.everyone, access.people[entry]!)))
    .sort((a, b) => place(a) - place(b) || nameOf(a, team).localeCompare(nameOf(b, team)));
}

/** How well a name or address answers what was typed, 0 the best and null not at all. The part of an address after the @
 * is the same for a whole team, so it counts only once an @ is typed. */
export function matchRank(name: string, email: string | null, query: string): number | null {
  const wanted = query.trim().toLowerCase(), whole = name.toLowerCase();
  if (whole.startsWith(wanted)) return 0;
  if (whole.split(/[\s-]+/).some((word) => word.startsWith(wanted))) return 1;
  if (email && (wanted.includes("@") ? email.includes(wanted) : email.startsWith(wanted))) return 2;
  return wanted.length > 1 && whole.includes(wanted) ? 3 : null;
}

export function bestMatches<T>(all: readonly T[], query: string, of: (one: T) => { name: string; email: string | null }): T[] {
  return all.flatMap((one) => { const { name, email } = of(one), rank = matchRank(name, email, query); return rank === null ? [] : [{ one, rank }]; })
    .sort((a, b) => a.rank - b.rank).map(({ one }) => one);
}
