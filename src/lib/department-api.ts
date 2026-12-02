import type { DepartmentCoordination, DepartmentMetaSnapshot, DepartmentPerson } from "../../shared/departments";
import type { BotAccessLevel } from "../../shared/bot-access";
import { api } from "../state/api";
import type { Group } from "../state/store";

export async function fetchDepartmentMeta(): Promise<DepartmentMetaSnapshot> {
  return api<DepartmentMetaSnapshot>("/api/sidebar-sections/meta");
}

export async function saveDepartmentMembers(
  section: string,
  people: Array<Partial<DepartmentPerson> & { name: string }>,
  options?: { syncBotAccess?: boolean; accessLevel?: BotAccessLevel },
): Promise<{ section: string; people: DepartmentPerson[]; departmentMeta: DepartmentMetaSnapshot }> {
  return api(`/api/sidebar-sections/members?section=${encodeURIComponent(section)}`, {
    method: "PUT",
    body: JSON.stringify({
      people,
      ...(options?.syncBotAccess ? { syncBotAccess: true } : {}),
      ...(options?.accessLevel ? { accessLevel: options.accessLevel } : {}),
    }),
  });
}

export async function saveDepartmentCoordination(
  coordination: DepartmentCoordination,
): Promise<{ coordination: DepartmentCoordination; departmentMeta: DepartmentMetaSnapshot }> {
  return api("/api/sidebar-sections/coordination", {
    method: "PUT",
    body: JSON.stringify(coordination),
  });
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
