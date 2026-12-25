// Auto-managed default groups (per-department and all-team/cross-department) plus cross-department sync room helper.
import { botOwner } from "../shared/bot-owner.ts";
import { canCoordinateAcrossDepartments, departmentSectionKey } from "../shared/departments.ts";
import { narrowestAudience, sameAudience } from "./bot-visibility.ts";
import { audienceOf } from "./department-access.ts";
import { readDepartmentCoordination, writeEveryoneRemoved } from "./section-context.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";

export interface DefaultGroupsDeps {
  store: Store;
  /** Optional hook called after creating/updating a group (e.g. to broadcast or update audiences). */
  afterChange?: (group: GroupRecord, created: boolean) => void;
  /** Checks whether a group with `memberIds` has an audience conflict; returns null when allowed. */
  roomAudienceConflict: (memberIds: string[]) => string | null;
  /** Called when opening "Everyone" again clears the team's earlier delete of it (e.g. to rebroadcast department meta). */
  everyoneRestored?: () => void;
  /** A team where people talk among themselves: in its own group a bot answers only when called with @. */
  answersWhenCalled?: () => boolean;
}

const eligibleTeamBots = (store: Store): BotRecord[] =>
  store.bots.filter((bot) => !bot.hidden && !bot.defaultBot);

/** Selects the largest mutually compatible subset of `bots` for a single room (respecting cross-department coordination). */
function compatibleMembers(
  bots: readonly BotRecord[],
  roomAudienceConflict: (memberIds: string[]) => string | null,
): { memberIds: string[]; crossDepartment: boolean } {
  if (bots.length === 0) return { memberIds: [], crossDepartment: false };
  const allIds = bots.map((b) => b.id);
  const coordination = readDepartmentCoordination();
  const hasMixedAudience = bots.some((a) => bots.some((b) => a.id !== b.id && !sameAudience(audienceOf(a), audienceOf(b))));
  if (!roomAudienceConflict(allIds)) {
    const crossDept = hasMixedAudience && bots.some((a) =>
      bots.some((b) => a.id !== b.id && !sameAudience(audienceOf(a), audienceOf(b)) && canCoordinateAcrossDepartments(a, b, coordination)));
    return { memberIds: allIds, crossDepartment: crossDept };
  }
  // Fallback when some bots have incompatible audiences: pick the largest same-audience cluster (preferring chiefs/first bot).
  let best: BotRecord[] = [];
  for (const seed of bots) {
    const cluster = bots.filter((b) => sameAudience(audienceOf(seed), audienceOf(b)));
    if (cluster.length > best.length) best = cluster;
  }
  return { memberIds: best.map((b) => b.id), crossDepartment: false };
}

function defaultResponderFor(bots: readonly BotRecord[]): GroupRecord["defaultResponder"] {
  const chief = bots.find((b) => b.chiefOfStaff);
  if (chief) return { kind: "member", botId: chief.id };
  return { kind: "auto" };
}

const teamResponder = (deps: DefaultGroupsDeps, bots: readonly BotRecord[]): GroupRecord["defaultResponder"] =>
  bots.length && !deps.answersWhenCalled?.() ? defaultResponderFor(bots) : { kind: "mentions" };

function uniqueRoomName(store: Store, preferred: string): string {
  const existing = new Set(store.groups.filter((g) => !g.dm).map((g) => g.name.trim().toLowerCase()));
  if (!existing.has(preferred.trim().toLowerCase())) return preferred;
  const withSuffix = `${preferred} Group`;
  if (!existing.has(withSuffix.trim().toLowerCase())) return withSuffix;
  let i = 2;
  while (existing.has(`${preferred} ${i}`.trim().toLowerCase())) i += 1;
  return `${preferred} ${i}`;
}

/** Ensures a default group exists for `section` and keeps its members synced with the department's bots. */
export function ensureDepartmentDefaultGroup(
  deps: DefaultGroupsDeps,
  rawSection: string,
): { group: GroupRecord; created: boolean } | { error: string; status: number } {
  const section = departmentSectionKey(rawSection);
  if (!section) return { error: "Department name is required", status: 400 };
  const bots = eligibleTeamBots(deps.store).filter((b) => departmentSectionKey(b.section) === section);
  const existing = deps.store.groups.find((g) => !g.dm && g.defaultKind === "department" && departmentSectionKey(g.section) === section);

  if (bots.length === 0) {
    if (existing) return { group: existing, created: false };
    return { error: `Add at least one bot to ${section} before opening its default group`, status: 400 };
  }

  const { memberIds } = compatibleMembers(bots, deps.roomAudienceConflict);
  if (memberIds.length === 0) return { error: `No compatible bots available in ${section}`, status: 409 };

  if (existing) {
    const desired = [...new Set([...memberIds, ...existing.memberIds.filter((id) => bots.some((b) => b.id === id))])];
    const unchanged = desired.length === existing.memberIds.length && desired.every((id, idx) => existing.memberIds[idx] === id);
    if (!unchanged && !deps.roomAudienceConflict(desired)) {
      const updated = deps.store.patchGroup(existing.id, { memberIds: desired });
      if (updated) {
        deps.afterChange?.(updated, false);
        return { group: updated, created: false };
      }
    }
    return { group: existing, created: false };
  }

  const memberBots = memberIds.map((id) => bots.find((b) => b.id === id)!).filter(Boolean);
  const group = deps.store.createGroup(
    uniqueRoomName(deps.store, section),
    memberIds,
    false,
    section,
    {
      completed: true,
      defaultKind: "department",
      defaultResponder: defaultResponderFor(memberBots),
      bulletin: `Default team group for the ${section} department. Start a new thread for each project, request, or discussion.`,
    },
  );
  const floor = narrowestAudience(memberBots.map((b) => audienceOf(b)));
  if (floor !== "everyone") deps.store.patchGroup(group.id, { audienceFloor: floor });
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  return { group: fresh, created: true };
}

const openToEveryone = (bot: BotRecord): boolean => !bot.hidden && !bot.defaultBot && audienceOf(bot) === "everyone";
/** The Chief a new team starts with, before anyone has written to it. */
const untouchedChief = (bot: BotRecord): boolean =>
  Boolean(bot.chiefOfStaff) && !botOwner(bot) && !(bot.tasks ?? []).some((task) => task.askedAt !== undefined);

/** The bots everyone on the team can see, the only ones "Everyone" seats: a room is seen only by people who see every
 * bot in it, so one restricted bot would narrow it. All of them where a bot answers only when called; elsewhere, past 8,
 * each department's Chiefs (else its first two). */
function teamWideBots({ store, answersWhenCalled }: DefaultGroupsDeps): BotRecord[] {
  const open = store.bots.filter(openToEveryone);
  if (answersWhenCalled?.()) return open.filter((bot) => !untouchedChief(bot));
  if (open.length <= 8) return open;
  const bySection = new Map<string, BotRecord[]>();
  for (const bot of open) bySection.set(departmentSectionKey(bot.section), [...(bySection.get(departmentSectionKey(bot.section)) ?? []), bot]);
  return [...bySection.values()].flatMap((list) => {
    const chiefs = list.filter((bot) => bot.chiefOfStaff);
    return chiefs.length > 0 ? chiefs : list.slice(0, 2);
  });
}

function narrowedEarlier(store: Store, group: GroupRecord): boolean {
  if (group.audienceFloor !== undefined && group.audienceFloor !== "everyone") return true;
  const bots = group.memberIds.map((id) => store.bot(id)).filter((bot): bot is BotRecord => Boolean(bot));
  return Boolean(group.crossDepartment) && bots.length > 0 && !bots.some((bot) => audienceOf(bot) === "everyone");
}

/** Ensures the Organization's all-team default group ("Everyone") exists and stays everyone's: it seats only bots everyone
 * can see, none when there are none (a room for people alone), and never keeps a narrower audience.
 * Security invariant: a group an older server narrowed (an audience floor) is never widened, since its threads were
 * written for that narrower audience; it stays as it is under another name and a new "Everyone" takes its place. */
export function ensureTeamDefaultGroup(
  deps: DefaultGroupsDeps,
): { group: GroupRecord; created: boolean } | { error: string; status: number } {
  const seated = teamWideBots(deps);
  const memberIds = seated.map((bot) => bot.id);
  let existing = deps.store.groups.find((g) => !g.dm && g.defaultKind === "team");

  if (existing && narrowedEarlier(deps.store, existing)) {
    const retired = deps.store.patchGroup(existing.id, { defaultKind: undefined, name: uniqueRoomName(deps.store, `${existing.name} (earlier)`) });
    if (retired) deps.afterChange?.(retired, false);
    existing = undefined;
  }

  if (existing) {
    const kept = existing.memberIds.filter((id) => {
      const bot = deps.store.bot(id);
      return Boolean(bot && openToEveryone(bot));
    });
    const desired = [...new Set([...memberIds, ...kept])];
    const current = existing;
    const unchanged = desired.length === current.memberIds.length && desired.every((id, idx) => current.memberIds[idx] === id)
      && !current.crossDepartment;
    if (!unchanged) {
      const responder = current.defaultResponder.kind === "member" && !desired.includes(current.defaultResponder.botId)
        ? teamResponder(deps, desired.map((id) => deps.store.bot(id)).filter((bot): bot is BotRecord => Boolean(bot))) : current.defaultResponder;
      const updated = deps.store.patchGroup(current.id, { memberIds: desired, crossDepartment: false, defaultResponder: responder });
      if (updated) {
        deps.afterChange?.(updated, false);
        clearEveryoneRemoved(deps);
        return { group: updated, created: false };
      }
    }
    clearEveryoneRemoved(deps);
    return { group: existing, created: false };
  }

  const group = deps.store.createGroup(
    uniqueRoomName(deps.store, "Everyone"),
    memberIds,
    false,
    undefined,
    {
      completed: true,
      defaultKind: "team",
      defaultResponder: teamResponder(deps, seated),
      bulletin: "Default all-team coordination group. Use threads here to coordinate across departments and keep everyone aligned.",
    },
  );
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  clearEveryoneRemoved(deps);
  return { group: fresh, created: true };
}

function clearEveryoneRemoved(deps: DefaultGroupsDeps): void {
  if (writeEveryoneRemoved(false)) deps.everyoneRestored?.();
}

/** Keeps already-created default groups in sync when department membership or coordination changes. Does NOT create new groups unexpectedly. */
export function syncExistingDefaultGroups(deps: DefaultGroupsDeps, section?: string): void {
  const targetSection = departmentSectionKey(section);
  if (targetSection) {
    const existingDept = deps.store.groups.find((g) => !g.dm && g.defaultKind === "department" && departmentSectionKey(g.section) === targetSection);
    if (existingDept) ensureDepartmentDefaultGroup(deps, targetSection);
  }
  const existingTeam = deps.store.groups.find((g) => !g.dm && g.defaultKind === "team");
  if (existingTeam) ensureTeamDefaultGroup(deps);
}

/** A bot changed: "Everyone", once it exists, seats it or lets it go. */
export function syncEveryoneWith(deps: DefaultGroupsDeps, bot: BotRecord): void {
  const everyone = deps.store.groups.find((group) => !group.dm && group.defaultKind === "team");
  if (!everyone) return;
  const leaves = everyone.memberIds.includes(bot.id) && audienceOf(bot) !== "everyone";
  const joins = Boolean(deps.answersWhenCalled?.()) && !everyone.memberIds.includes(bot.id) && openToEveryone(bot) && !untouchedChief(bot);
  if (leaves || joins) ensureTeamDefaultGroup(deps);
}

/** Creates an explicit cross-department sync group spanning 2+ departments. */
export function createCrossDepartmentGroup(
  deps: DefaultGroupsDeps,
  input: { sections: string[]; botIds?: string[]; name?: string; bulletin?: string },
): { group: GroupRecord } | { error: string; status: number } {
  const sections = [...new Set(input.sections.map(departmentSectionKey).filter(Boolean))];
  if (sections.length < 2) return { error: "Pick at least two departments to coordinate", status: 400 };

  const allBots = eligibleTeamBots(deps.store);
  const requested = input.botIds?.length
    ? allBots.filter((b) => input.botIds!.includes(b.id))
    : allBots.filter((b) => sections.includes(departmentSectionKey(b.section)));

  if (requested.length < 2) {
    return { error: "Select at least two bots across the chosen departments", status: 400 };
  }

  const memberIds = requested.map((b) => b.id);
  const conflict = deps.roomAudienceConflict(memberIds);
  if (conflict) return { error: conflict, status: 409 };

  const hasMixedAudience = requested.some((a) => requested.some((b) => a.id !== b.id && !sameAudience(audienceOf(a), audienceOf(b))));
  const preferredName = input.name?.trim() || sections.join(" ↔ ");
  const group = deps.store.createGroup(
    uniqueRoomName(deps.store, preferredName),
    memberIds,
    false,
    undefined,
    {
      completed: true,
      crossDepartment: hasMixedAudience || sections.length >= 2,
      defaultResponder: defaultResponderFor(requested),
      bulletin: input.bulletin?.trim() || `Inter-department coordination between ${sections.join(", ")}.`,
    },
  );
  if (!hasMixedAudience) {
    const floor = narrowestAudience(requested.map((b) => audienceOf(b)));
    if (floor !== "everyone") deps.store.patchGroup(group.id, { audienceFloor: floor });
  }
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  return { group: fresh };
}
