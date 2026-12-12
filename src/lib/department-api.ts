import type { DepartmentBotDefaults, DepartmentCoordination, DepartmentMetaSnapshot, DepartmentPerson } from "../../shared/departments";
import type { MausColor } from "../../shared/wire";
import { api } from "../state/api";
import type { Group } from "../state/store";

export async function fetchDepartmentMeta(): Promise<DepartmentMetaSnapshot> {
  return api<DepartmentMetaSnapshot>("/api/sidebar-sections/meta");
}

export async function saveDepartmentMembers(
  section: string,
  people: Array<Partial<DepartmentPerson> & { name: string }>,
): Promise<{ section: string; people: DepartmentPerson[]; departmentMeta: DepartmentMetaSnapshot }> {
  return api(`/api/sidebar-sections/members?section=${encodeURIComponent(section)}`, { method: "PUT", body: JSON.stringify({ people }) });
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
