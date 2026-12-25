import { createHash } from "node:crypto";

import { botOwner } from "../shared/bot-owner.ts";
import type { TeamSetupRename, TeamSetupRequest, TeamSetupUndo } from "../shared/team-setup.ts";
import { outsideDepartmentReason, setupChangeCovered } from "./peer-roster.ts";
import { ensureSections as ensureRegisteredSections, sectionContextKey } from "./section-context.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import type { TeamComputers } from "./team-computers.ts";

const section = (value?: string) => value?.trim() || "";

export interface TeamSetupDepartments {
  sections(): string[];
  hasTeamComputer(sectionName: string): boolean;
  groupsInSection(sectionName: string): Array<{ id: string; busyBotId?: string | null }>;
  renameSection(from: string, to: string, ignoreBusyBotId?: string): string | undefined;
  deleteEmptySection(sectionName: string): string | undefined;
  ensureSections(names: readonly string[]): void;
  reorderSections(names: readonly string[]): string[] | null;
}

export interface TeamSetupDepartmentStore {
  readonly sections: string[];
  readonly groups: readonly Pick<GroupRecord, "id" | "section" | "busyBotId">[];
  renameSection(name: string, nextName: string, computers?: TeamComputers, ignoreBusyBotId?: string): string | undefined;
  changeEmptySection(name: string, nextName: string | null): string | undefined;
  reorderSections(names: readonly string[], first?: boolean): string[] | null;
}

/** Wires Store + TeamComputers + sidebar lifecycle callbacks into TeamSetupRequestService. */
export function createTeamSetupDepartments(deps: {
  store: TeamSetupDepartmentStore;
  teamComputers: TeamComputers;
  onSectionChanged?(from: string, to: string | null): void;
  broadcastSections?(): void;
}): TeamSetupDepartments {
  const { store, teamComputers, onSectionChanged, broadcastSections } = deps;
  return {
    sections: () => store.sections,
    hasTeamComputer: (name) => Boolean(teamComputers.forSection(name)),
    groupsInSection: (name) => store.groups.filter((group) => sectionContextKey(group.section) === name),
    renameSection: (from, to, ignoreBusyBotId) => {
      const error = store.renameSection(from, to, teamComputers, ignoreBusyBotId);
      if (!error) onSectionChanged?.(from, to);
      return error;
    },
    deleteEmptySection: (name) => {
      if (teamComputers.forSection(name)) return `Unassign the team computer from department ${JSON.stringify(name)} before deleting it`;
      const error = store.changeEmptySection(name, null);
      if (!error) onSectionChanged?.(name, null);
      return error;
    },
    ensureSections: (names) => {
      const added = ensureRegisteredSections([...names]);
      if (added.length) broadcastSections?.();
    },
    reorderSections: (names) => store.reorderSections(names, false),
  };
}

export function hasDepartmentOps(request: Pick<TeamSetupRequest, "renameTeams" | "deleteEmptyTeams" | "sectionOrder">): boolean {
  return Boolean(request.renameTeams?.length || request.deleteEmptyTeams?.length || request.sectionOrder?.length);
}

export function sectionOrderRevision(sections: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(sections)).digest("hex");
}

export function departmentRenameMap(renames?: readonly TeamSetupRename[]): Map<string, string> {
  return new Map((renames ?? []).map((entry) => [entry.from, entry.to]));
}

export function departmentControlCharFree(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export function departmentOpsCovered(chief: BotRecord | null | undefined, request: TeamSetupRequest, bots: readonly BotRecord[]): boolean {
  const renames = request.renameTeams ?? [];
  if (!renames.length) return true;
  const sources = new Set(renames.map((entry) => entry.from));
  return bots.filter((bot) => sources.has(section(bot.section))).every((bot) => setupChangeCovered(chief, bot));
}

export function departmentCardLines(request: TeamSetupRequest): string[] {
  const lines: string[] = [];
  if (request.renameTeams?.length) {
    lines.push(`Rename departments: ${request.renameTeams.map((entry) => `${JSON.stringify(entry.from)} → ${JSON.stringify(entry.to)}`).join(", ")}.`);
  }
  if (request.deleteEmptyTeams?.length) {
    lines.push(`Delete empty departments: ${request.deleteEmptyTeams.map((name) => JSON.stringify(name)).join(", ")}.`);
  }
  if (request.sectionOrder?.length) {
    lines.push(`Reorder departments: ${request.sectionOrder.map((name) => JSON.stringify(name)).join(" → ")}.`);
  }
  return lines;
}

export interface ValidateDepartmentContext {
  chief: BotRecord;
  request: TeamSetupRequest;
  existingTeams: ReadonlySet<string>;
  bots: readonly BotRecord[];
  departments?: TeamSetupDepartments;
  hasTeamAuthority(from: BotRecord, target?: string): boolean;
  targetBusy(botId: string, sourceThreadId?: string): boolean;
  confirming: boolean;
  immediate: boolean;
  fail(message: string, status?: number): never;
}

/** Pre-operations validation of renameTeams, deleteEmptyTeams, and sectionOrder (structure, authority, collisions, busy state). */
export function validateDepartmentPlanBeforeOps(ctx: ValidateDepartmentContext): {
  renameMap: Map<string, string>;
  renameTargets: Set<string>;
  deleteSet: Set<string>;
} {
  const { chief, request, existingTeams, bots, departments, hasTeamAuthority, targetBusy, confirming, immediate, fail } = ctx;
  const renames = request.renameTeams ?? [];
  const deletions = request.deleteEmptyTeams ?? [];
  const order = request.sectionOrder ?? [];
  const renameMap = new Map<string, string>();
  const renameTargets = new Set<string>();
  const deleteSet = new Set<string>();
  if (!renames.length && !deletions.length && !order.length) return { renameMap, renameTargets, deleteSet };
  if (!chief.chiefOfStaff) throw fail("Only a Chief of Staff can rename, delete, or reorder departments", 403);
  if (botOwner(chief)) throw fail("Personal Chiefs cannot rename, delete, or reorder workspace departments", 403);
  if (!departments) throw fail("Department lifecycle operations are not available in this workspace", 400);

  const registered = new Set(departments.sections());

  for (const entry of renames) {
    if (entry.from === entry.to) fail(`Department ${JSON.stringify(entry.from)} is already named ${JSON.stringify(entry.to)}`);
    if (renameMap.has(entry.from)) fail(`Department ${JSON.stringify(entry.from)} appears twice in renameTeams`);
    if (renameTargets.has(entry.to)) fail(`Two departments cannot both be renamed to ${JSON.stringify(entry.to)}`);
    renameMap.set(entry.from, entry.to);
    renameTargets.add(entry.to);
  }
  for (const entry of renames) {
    if (renameTargets.has(entry.from) || renameMap.has(entry.to)) fail("Cannot chain or swap department renames in one setup");
  }
  for (const name of request.newTeams) {
    if (renameMap.has(name) || renameTargets.has(name)) fail(`Department ${JSON.stringify(name)} cannot be both created and renamed in one setup`);
  }

  for (const entry of renames) {
    if (!registered.has(entry.from)) fail(`Department ${JSON.stringify(entry.from)} does not exist`, 409);
    if (!hasTeamAuthority(chief, entry.from)) fail(outsideDepartmentReason(chief, { section: entry.from }), 403);
    if (existingTeams.has(entry.to) || registered.has(entry.to) || departments.hasTeamComputer(entry.to)) {
      fail(`A department named ${JSON.stringify(entry.to)} already exists`, 409);
    }
    const affected = bots.filter((bot) => section(bot.section) === entry.from || bot.managedSections?.some((s) => section(s) === entry.from));
    for (const bot of affected) {
      if (bot.id === chief.id) {
        const selfComputerBound = section(chief.section) === entry.from && departments.hasTeamComputer(entry.from);
        const sourceThreadId = immediate && !selfComputerBound ? request.threadId : undefined;
        if (targetBusy(chief.id, sourceThreadId) && (confirming || immediate)) {
          fail(`Stop @${chief.name}'s work before renaming department ${JSON.stringify(entry.from)}`, 409);
        }
      } else if (targetBusy(bot.id)) {
        fail(`Stop @${bot.name}'s work before renaming department ${JSON.stringify(entry.from)}`, 409);
      }
    }
    if (departments.groupsInSection(entry.from).some((group) => Boolean(group.busyBotId))) {
      fail(`Stop department ${JSON.stringify(entry.from)}'s active work before renaming it`, 409);
    }
  }

  for (const name of deletions) {
    if (deleteSet.has(name)) fail(`Department ${JSON.stringify(name)} appears twice in deleteEmptyTeams`);
    deleteSet.add(name);
    if (request.newTeams.includes(name) || renameMap.has(name) || renameTargets.has(name)) {
      fail(`Department ${JSON.stringify(name)} cannot be both deleted and created or renamed in one setup`);
    }
    if (!registered.has(name)) fail(`Department ${JSON.stringify(name)} does not exist`, 409);
    if (!hasTeamAuthority(chief, name)) fail(outsideDepartmentReason(chief, { section: name }), 403);
    if (departments.hasTeamComputer(name)) fail(`Unassign the team computer from department ${JSON.stringify(name)} before deleting it`, 409);
    if (departments.groupsInSection(name).length > 0) fail(`Move all group chats out of department ${JSON.stringify(name)} before deleting it`, 409);
  }

  if (order.length) {
    if (new Set(order).size !== order.length) fail("sectionOrder cannot list the same department twice");
    const projectedSections = new Set<string>();
    for (const name of departments.sections()) {
      const mapped = renameMap.get(name) ?? name;
      if (!deleteSet.has(mapped)) projectedSections.add(mapped);
    }
    for (const name of request.newTeams) projectedSections.add(name);
    for (const name of order) {
      if (deleteSet.has(name)) fail(`Department ${JSON.stringify(name)} is being deleted in this setup and cannot appear in sectionOrder`);
      if (renameMap.has(name)) {
        fail(`Department ${JSON.stringify(name)} is being renamed to ${JSON.stringify(renameMap.get(name))} in this setup; use ${JSON.stringify(renameMap.get(name))} in sectionOrder`);
      }
      if (!projectedSections.has(name)) fail(`Unknown department in sectionOrder: ${JSON.stringify(name)}`, 409);
      if (!request.newTeams.includes(name) && !renameTargets.has(name) && !hasTeamAuthority(chief, name)) {
        fail(outsideDepartmentReason(chief, { section: name }), 403);
      }
    }
  }

  return { renameMap, renameTargets, deleteSet };
}

/** Post-operations validation: ensures every department in deleteEmptyTeams has zero projected bots (including archived). */
export function validateEmptyDepartmentsAfterOps(
  deleteSet: ReadonlySet<string>,
  projected: ReadonlyArray<{ section: string }>,
  fail: (message: string, status?: number) => never,
): void {
  for (const name of deleteSet) {
    if (projected.some((bot) => bot.section === name)) {
      fail(`Move all bots (including archived bots) out of department ${JSON.stringify(name)} before deleting it`, 409);
    }
  }
}

export function applyDepartmentRenames(
  departments: TeamSetupDepartments,
  renames: readonly TeamSetupRename[],
  ignoreBusyBotId?: string,
): TeamSetupRename[] {
  const applied: TeamSetupRename[] = [];
  for (const entry of renames) {
    const error = departments.renameSection(entry.from, entry.to, ignoreBusyBotId);
    if (error) {
      rollbackDepartmentRenames(departments, applied, ignoreBusyBotId);
      throw new Error(error);
    }
    applied.push(entry);
  }
  return applied;
}

export function rollbackDepartmentRenames(
  departments: TeamSetupDepartments,
  applied: readonly TeamSetupRename[],
  ignoreBusyBotId?: string,
): void {
  for (let i = applied.length - 1; i >= 0; i -= 1) {
    const entry = applied[i]!;
    try {
      departments.renameSection(entry.to, entry.from, ignoreBusyBotId);
    } catch {
      // Best-effort rollback if a mid-plan error occurred after partial renames.
    }
  }
}

/** Validates department state before Undo mutates anything; returns null if safe to reverse. */
export function departmentUndoProblem(
  undo: TeamSetupUndo,
  departments: TeamSetupDepartments | undefined,
  bots: readonly BotRecord[],
  targetBusy: (botId: string) => boolean,
  staleMessage: string,
): { error: string; status: number; stale?: true } | null {
  const hasUndo = Boolean(undo.sectionRevision || undo.renamedTeams?.length || undo.deletedTeams?.length || undo.previousSections?.length);
  if (!hasUndo) return null;
  if (!departments) return { error: "Department lifecycle undo is not available in this workspace", status: 409 };
  if (undo.sectionRevision && sectionOrderRevision(departments.sections()) !== undo.sectionRevision) {
    return { error: staleMessage, status: 409, stale: true };
  }
  const currentSections = new Set(departments.sections());
  for (const entry of undo.renamedTeams ?? []) {
    if (!currentSections.has(entry.to) || currentSections.has(entry.from) || departments.hasTeamComputer(entry.from)) {
      return { error: staleMessage, status: 409, stale: true };
    }
    const affected = bots.filter((bot) => section(bot.section) === entry.to || bot.managedSections?.some((s) => section(s) === entry.to));
    if (affected.some((bot) => targetBusy(bot.id)) || departments.groupsInSection(entry.to).some((group) => Boolean(group.busyBotId))) {
      return { error: "Wait for the bots this setup changed to finish their work, then undo.", status: 409 };
    }
  }
  for (const name of undo.deletedTeams ?? []) {
    if (currentSections.has(name)) return { error: staleMessage, status: 409, stale: true };
  }
  return null;
}

/** Step 1 of department undo (after deleting created bots, before restoring bot fields): recreate deleted empty teams and reverse renames. */
export function undoDepartmentDeletesAndRenames(undo: TeamSetupUndo, departments: TeamSetupDepartments): void {
  if (undo.deletedTeams?.length) departments.ensureSections(undo.deletedTeams);
  const renames = undo.renamedTeams ?? [];
  for (let i = renames.length - 1; i >= 0; i -= 1) {
    const entry = renames[i]!;
    const error = departments.renameSection(entry.to, entry.from);
    if (error) throw new Error(error);
  }
}

/** Step 2 of department undo (after restoring bot fields & managedSections): restore previous sidebar order. */
export function undoDepartmentOrder(undo: TeamSetupUndo, departments: TeamSetupDepartments): void {
  if (undo.previousSections?.length) {
    const live = new Set(departments.sections());
    const restorable = undo.previousSections.filter((name) => live.has(name));
    if (restorable.length) departments.reorderSections(restorable);
  }
}
