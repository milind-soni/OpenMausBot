// Live department membership -> automatic Team Cloud bot access & department-lead delegation.
import { atLeast, type BotAccess, type GrantedLevel } from "../shared/bot-access.ts";
import { botOwner } from "../shared/bot-owner.ts";
import { departmentSectionKey, isDepartmentLead, type DepartmentPerson } from "../shared/departments.ts";
import { ownerOrAdmin, type RequestAuth } from "./request-auth.ts";
import { readAllDepartmentMembers, readDepartmentMembers } from "./section-context.ts";
import type { BotRecord } from "./store.ts";

/** Whether `auth` is a Team Cloud member session designated as a lead of the named department `section`. */
export function isSessionDepartmentLead(auth: RequestAuth, section?: string | null): boolean {
  const key = departmentSectionKey(section);
  if (!key) return false;
  if (auth.kind !== "session" || auth.session.membershipAuthority !== "team" || !auth.session.email) return false;
  return isDepartmentLead(readAllDepartmentMembers(), key, auth.session.email);
}

/** Whether `auth` may manage a named department (people, bots, brief): owner/admin anywhere, or a Team Cloud lead for their own department. */
export function canManageDepartment(auth: RequestAuth, section?: string | null): boolean {
  if (ownerOrAdmin(auth)) return true;
  return isSessionDepartmentLead(auth, section);
}

export interface ReconcileDepartmentAccessOptions {
  /** Roster before this save, used to revoke removed members and downgrade demoted leads. */
  previousPeople?: readonly DepartmentPerson[];
  /** Access level granted to regular (non-lead) department members. Defaults to "chat". */
  memberLevel?: GrantedLevel;
  /** Optional organization membership filter (Team Cloud): skips external/non-org emails when syncing bot access. */
  isTeamMember?: (email: string) => boolean;
  /** Persists the updated access object for a bot (and refreshes visibility/groups/SSE). */
  grant: (bot: BotRecord, next: BotAccess) => void;
}

function emailsByStatus(
  people: readonly DepartmentPerson[],
  isTeamMember?: (email: string) => boolean,
): Map<string, { lead: boolean }> {
  const out = new Map<string, { lead: boolean }>();
  for (const person of people) {
    const email = person.email?.trim().toLowerCase() ?? "";
    if (!email || !email.includes("@")) continue;
    if (isTeamMember && !isTeamMember(email)) continue;
    const prev = out.get(email);
    out.set(email, { lead: Boolean(prev?.lead || person.lead) });
  }
  return out;
}

/**
 * Reconciles Team Cloud bot access for every non-personal bot in `section` against the department's roster:
 * - Active regular members receive at least `memberLevel` (default "chat")
 * - Active department leads receive "edit" so they can manage their department's bots
 * - Removed members lose their department-granted per-bot entry (bot owners are always preserved)
 * - Demoted leads return to `memberLevel` (or the bot's `everyone` level if already sufficient)
 */
export function reconcileDepartmentBotAccess(
  bots: readonly BotRecord[],
  rawSection: string,
  nextPeople: readonly DepartmentPerson[],
  options: ReconcileDepartmentAccessOptions,
): number {
  const section = departmentSectionKey(rawSection);
  if (!section) return 0;
  const memberLevel: GrantedLevel = options.memberLevel ?? "chat";
  const nextMap = emailsByStatus(nextPeople, options.isTeamMember);
  const prevMap = emailsByStatus(options.previousPeople ?? [], options.isTeamMember);
  let updated = 0;

  for (const bot of bots) {
    if (bot.hidden || bot.defaultBot || departmentSectionKey(bot.section) !== section) continue;
    const owner = botOwner(bot);
    const everyone = bot.access?.everyone ?? "none";
    const people: Record<string, GrantedLevel> = { ...bot.access?.people };
    let changed = false;

    // 1. Revoke access for people removed from the department (never strip the bot's owner).
    for (const [email] of prevMap) {
      if (nextMap.has(email) || email === owner) continue;
      if (people[email] !== undefined) {
        delete people[email];
        changed = true;
      }
    }

    // 2. Downgrade demoted leads back to memberLevel (preserving owners).
    for (const [email, prev] of prevMap) {
      const next = nextMap.get(email);
      if (!prev.lead || !next || next.lead || email === owner) continue;
      if (people[email] === "edit") {
        if (atLeast(everyone, memberLevel)) {
          delete people[email];
        } else {
          people[email] = memberLevel;
        }
        changed = true;
      }
    }

    // 3. Grant active department members & leads.
    for (const [email, info] of nextMap) {
      if (email === owner) continue;
      const desired: GrantedLevel = info.lead ? "edit" : memberLevel;
      const current = people[email] ?? "none";
      if (info.lead) {
        if (everyone !== "edit" && current !== "edit") {
          people[email] = "edit";
          changed = true;
        }
      } else if (!atLeast(everyone, desired) && !atLeast(current, desired)) {
        people[email] = desired;
        changed = true;
      }
    }

    if (changed) {
      options.grant(bot, { everyone, people });
      updated += 1;
    }
  }
  return updated;
}

/** Applies `section`'s current department roster to a single newly-created or moved bot. */
export function applyDepartmentAccessToBot(
  bot: BotRecord,
  rawSection: string | undefined,
  options: Omit<ReconcileDepartmentAccessOptions, "previousPeople">,
): boolean {
  const section = departmentSectionKey(rawSection);
  if (!section || bot.hidden || bot.defaultBot) return false;
  const members = readDepartmentMembers(section);
  if (members.length === 0) return false;
  return reconcileDepartmentBotAccess([bot], section, members, options) > 0;
}
