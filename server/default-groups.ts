import type { DepartmentPerson } from "../shared/departments.ts";
import type { GrantedLevel } from "../shared/bot-access.ts";
// Auto-managed default groups (per-department and all-team/cross-department) plus cross-department sync room helper.
import { canCoordinateAcrossDepartments, departmentSectionKey } from "../shared/departments.ts";
import { narrowestAudience, sameAudience } from "./bot-visibility.ts";
import { readDepartmentCoordination } from "./section-context.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";

export interface DefaultGroupsDeps {
  store: Store;
  /** Optional hook called after creating/updating a group (e.g. to broadcast or update audiences). */
  afterChange?: (group: GroupRecord, created: boolean) => void;
  /** Checks whether a group with `memberIds` has an audience conflict; returns null when allowed. */
  roomAudienceConflict: (memberIds: string[]) => string | null;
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
  const hasMixedAudience = bots.some((a) => bots.some((b) => a.id !== b.id && !sameAudience(a.visibility, b.visibility)));
  if (!roomAudienceConflict(allIds)) {
    const crossDept = hasMixedAudience && bots.some((a) =>
      bots.some((b) => a.id !== b.id && !sameAudience(a.visibility, b.visibility) && canCoordinateAcrossDepartments(a, b, coordination)));
    return { memberIds: allIds, crossDepartment: crossDept };
  }
  // Fallback when some bots have incompatible audiences: pick the largest same-audience cluster (preferring chiefs/first bot).
  let best: BotRecord[] = [];
  for (const seed of bots) {
    const cluster = bots.filter((b) => sameAudience(seed.visibility, b.visibility));
    if (cluster.length > best.length) best = cluster;
  }
  return { memberIds: best.map((b) => b.id), crossDepartment: false };
}

function defaultResponderFor(bots: readonly BotRecord[]): GroupRecord["defaultResponder"] {
  const chief = bots.find((b) => b.chiefOfStaff);
  if (chief) return { kind: "member", botId: chief.id };
  return { kind: "auto" };
}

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
  const floor = narrowestAudience(memberBots.map((b) => b.visibility));
  if (floor !== "everyone") deps.store.patchGroup(group.id, { audienceFloor: floor });
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  return { group: fresh, created: true };
}

/** Ensures the workspace's all-team / inter-department default group ("Team Hub") exists and stays synced. */
export function ensureTeamDefaultGroup(
  deps: DefaultGroupsDeps,
): { group: GroupRecord; created: boolean } | { error: string; status: number } {
  const allBots = eligibleTeamBots(deps.store);
  const existing = deps.store.groups.find((g) => !g.dm && g.defaultKind === "team");
  if (allBots.length === 0) {
    if (existing) return { group: existing, created: false };
    return { error: "Create at least one team bot before opening the default team group", status: 400 };
  }

  // Prefer department chiefs + unsectioned bots if there are multiple departments with chiefs; otherwise include all active team bots (capped reasonably).
  const bySection = new Map<string, BotRecord[]>();
  for (const bot of allBots) {
    const key = departmentSectionKey(bot.section);
    const list = bySection.get(key) ?? [];
    list.push(bot);
    bySection.set(key, list);
  }
  const picked: BotRecord[] = [];
  if (allBots.length <= 8) {
    picked.push(...allBots);
  } else {
    for (const [, list] of bySection) {
      const chiefs = list.filter((b) => b.chiefOfStaff);
      picked.push(...(chiefs.length > 0 ? chiefs : list.slice(0, 2)));
    }
  }

  const { memberIds, crossDepartment } = compatibleMembers(picked, deps.roomAudienceConflict);
  if (memberIds.length === 0) {
    return { error: "No reachable team bots can share this group yet. Enable inter-department coordination first.", status: 409 };
  }

  if (existing) {
    const desired = [...new Set([...memberIds, ...existing.memberIds.filter((id) => allBots.some((b) => b.id === id))])];
    const unchanged = desired.length === existing.memberIds.length && desired.every((id, idx) => existing.memberIds[idx] === id);
    if (!unchanged && !deps.roomAudienceConflict(desired)) {
      const updated = deps.store.patchGroup(existing.id, {
        memberIds: desired,
        ...(crossDepartment ? { crossDepartment: true } : {}),
      });
      if (updated) {
        deps.afterChange?.(updated, false);
        return { group: updated, created: false };
      }
    }
    return { group: existing, created: false };
  }

  const memberBots = memberIds.map((id) => allBots.find((b) => b.id === id)!).filter(Boolean);
  const group = deps.store.createGroup(
    uniqueRoomName(deps.store, "Team Hub"),
    memberIds,
    false,
    undefined,
    {
      completed: true,
      defaultKind: "team",
      crossDepartment,
      defaultResponder: defaultResponderFor(memberBots),
      bulletin: "Default all-team coordination group. Use threads here to coordinate across departments and keep everyone aligned.",
    },
  );
  if (!crossDepartment) {
    const floor = narrowestAudience(memberBots.map((b) => b.visibility));
    if (floor !== "everyone") deps.store.patchGroup(group.id, { audienceFloor: floor });
  }
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  return { group: fresh, created: true };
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

  const hasMixedAudience = requested.some((a) => requested.some((b) => a.id !== b.id && !sameAudience(a.visibility, b.visibility)));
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
    const floor = narrowestAudience(requested.map((b) => b.visibility));
    if (floor !== "everyone") deps.store.patchGroup(group.id, { audienceFloor: floor });
  }
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  return { group: fresh };
}

/** Grants Team Cloud bot access to emails listed in a department roster when bots are not already open to everyone. */
export function syncDepartmentBotAccess(
  bots: readonly BotRecord[],
  section: string,
  people: readonly DepartmentPerson[],
  level: GrantedLevel,
  grant: (bot: BotRecord, next: { everyone: "none" | "view" | "chat" | "edit"; people: Record<string, GrantedLevel> }) => void,
): void {
  const emails = [...new Set(people.map((p) => p.email?.trim().toLowerCase() ?? "").filter((email) => email.includes("@")))];
  if (emails.length === 0) return;
  for (const bot of bots) {
    if (bot.hidden || bot.defaultBot || departmentSectionKey(bot.section) !== section) continue;
    const current = bot.access;
    if (current?.everyone && current.everyone !== "none") continue;
    const nextPeople: Record<string, GrantedLevel> = { ...current?.people };
    let changed = false;
    for (const email of emails) {
      if (!nextPeople[email]) { nextPeople[email] = level; changed = true; }
    }
    if (changed) grant(bot, { everyone: current?.everyone ?? "none", people: nextPeople });
  }
}
