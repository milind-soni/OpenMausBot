import type { DepartmentPeopleChange } from "../../shared/department-people";
import type { DepartmentBotDefaults, DepartmentCoordination, DepartmentMetaSnapshot, DepartmentPerson } from "../../shared/departments";
import type { MausColor } from "../../shared/wire";
import { api } from "../state/api";
import type { Group } from "../state/store";

/** Saves one change to a department's people and leaves everyone it does not name as they are. */
export async function changeDepartmentMembers(
  section: string,
  change: DepartmentPeopleChange,
): Promise<{ section: string; people: DepartmentPerson[]; departmentMeta: DepartmentMetaSnapshot }> {
  return api(`/api/sidebar-sections/members?section=${encodeURIComponent(section)}`, { method: "PATCH", body: JSON.stringify(change) });
}

export async function saveDepartmentDefaults(
  section: string,
  defaults: {
    modelSelection?: DepartmentBotDefaults["modelSelection"] | null;
    approvalMode?: DepartmentBotDefaults["approvalMode"] | null;
    mcpServers?: string[] | null;
    soul?: string | null;
  },
): Promise<{ section: string; defaults: DepartmentBotDefaults | null; departmentMeta: DepartmentMetaSnapshot }> {
  return api(`/api/sidebar-sections/defaults?section=${encodeURIComponent(section)}`, {
    method: "PUT",
    body: JSON.stringify(defaults),
  });
}

export async function saveDepartmentColor(section: string, color: MausColor | null): Promise<{ departmentMeta: DepartmentMetaSnapshot }> {
  return api(`/api/sidebar-sections/color?section=${encodeURIComponent(section)}`, { method: "PUT", body: JSON.stringify({ color }) });
}

export async function saveDepartmentCoordination(
  coordination: DepartmentCoordination,
): Promise<{ coordination: DepartmentCoordination; departmentMeta: DepartmentMetaSnapshot }> {
  return api("/api/sidebar-sections/coordination", {
    method: "PUT",
    body: JSON.stringify(coordination),
  });
}

export type SkippedDepartmentReason = "has-bots" | "has-archived-bots" | "has-rooms" | "has-people" | "has-instructions" | "has-computer" | "error";

export interface DeleteEmptyDepartmentsResult {
  removed: string[];
  skipped: Array<{ section: string; reason: SkippedDepartmentReason; error?: string }>;
  sections: string[];
}

const DELETE_EMPTY_BATCH_SIZE = 200;

export async function deleteEmptyDepartments(sections: readonly string[]): Promise<DeleteEmptyDepartmentsResult> {
  if (!sections.length) return { removed: [], skipped: [], sections: [] };
  if (sections.length <= DELETE_EMPTY_BATCH_SIZE) {
    return api("/api/sidebar-sections/empty", {
      method: "DELETE",
      body: JSON.stringify({ sections }),
      timeoutMs: 10_000,
    });
  }
  const removed: string[] = [];
  const skipped: DeleteEmptyDepartmentsResult["skipped"] = [];
  let latestSections: string[] = [];
  for (let offset = 0; offset < sections.length; offset += DELETE_EMPTY_BATCH_SIZE) {
    const chunk = sections.slice(offset, offset + DELETE_EMPTY_BATCH_SIZE);
    const part = await api<DeleteEmptyDepartmentsResult>("/api/sidebar-sections/empty", {
      method: "DELETE",
      body: JSON.stringify({ sections: chunk }),
      timeoutMs: 10_000,
    });
    removed.push(...part.removed);
    skipped.push(...part.skipped);
    latestSections = part.sections;
  }
  return { removed, skipped, sections: latestSections };
}

export async function ensureDefaultGroup(
  target: { kind: "team" } | { kind: "department"; section: string },
): Promise<{ group: Group; created: boolean }> {
  return api("/api/groups/default", {
    method: "POST",
    body: JSON.stringify(target),
  });
}

export async function createCrossDepartmentRoom(input: {
  sections: string[];
  botIds?: string[];
  name?: string;
  bulletin?: string;
}): Promise<{ group: Group }> {
  return api("/api/groups/cross-department", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
