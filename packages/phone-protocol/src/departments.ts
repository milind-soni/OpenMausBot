// Per-department people roster, default group markers, and inter-department coordination policy.
// Pure data types & helpers shared across server, desktop/web frontend, and phone protocol.

import type { MausColor } from "./wire.ts";

export interface DepartmentPerson {
  /** Stable identifier: lowercased email when present, otherwise a normalized id/slug. */
  id: string;
  /** Display name of the person in this department. */
  name: string;
  /** Optional email address (matches Team Cloud people when on a Team Cloud). */
  email?: string;
  /** Optional role or title within the department (e.g. "Eng Lead", "PM", "Design"). */
  role?: string;
  /** Marks this person as a lead/point-of-contact for the department. */
  lead?: boolean;
}

export type DepartmentCoordinationMode = "all" | "chiefs";

/** How bots in different departments reach each other on their own: every bot, only through each department's Chief, or
 * not at all. A person's own messages, the rooms people make and a person's own MausBot are never limited by it. */
export type DepartmentReach = "open" | "chiefs" | "closed";
export const DEPARTMENT_REACHES: readonly DepartmentReach[] = ["open", "chiefs", "closed"];

export interface DepartmentCoordination {
  /** Absent: "open", which is how every team worked before departments could be walled. */
  reach?: DepartmentReach;
  /** The Chief coordinates: on top of `reach`, a bot hands work only to a Chief of Staff or a person's own MausBot, and those
   * to any bot, inside a department and outside any. Absent: off. An app that does not know it shows `reach` alone. */
  coordinator?: boolean;
  /** When true, bots in linked departments can coordinate across department boundaries even when departments have different audiences/people. */
  enabled: boolean;
  /** "all": any non-personal bot in linked departments may coordinate; "chiefs": department Chiefs (or solo/lead bots) bridge departments. */
  mode: DepartmentCoordinationMode;
  /** Explicit department pairs allowed to coordinate. Empty or absent means all departments coordinate with each other. */
  links?: Array<[string, string]>;
}

export interface DepartmentBotDefaults {
  /** Default model selection for new bots created in this department. */
  modelSelection?: {
    instanceId: string;
    model: string;
    effort?: "low" | "medium" | "high" | "max" | "xhigh";
  };
  /** Default approval mode for new bots created in this department. */
  approvalMode?: "ask" | "auto";
  /** Default MCP servers mounted for new bots created in this department. */
  mcpServers?: string[];
  /** Default starting instructions (soul) for new bots created in this department. */
  soul?: string;
}

export interface DepartmentMetaSnapshot {
  /** Parent by child department name. Missing entries are root departments. */
  parents?: Record<string, string>;
  /** People assigned to each department, keyed by department name. */
  members: Record<string, DepartmentPerson[]>;
  /** Workspace-level inter-department coordination policy. */
  coordination: DepartmentCoordination;
  /** Per-department defaults inherited by newly created bots, keyed by department name. */
  defaults?: Record<string, DepartmentBotDefaults>;
  /** Each coloured department's colour, a name from the bot palette (MAUS_COLOR_NAMES), keyed by department name. Absent from older servers. */
  colors?: Record<string, MausColor>;
  /** The strictest department rule the team's admin portal allows; the team runs the stricter of it and `coordination.reach`. */
  ruleFloor?: "chiefs" | "closed";
  /** The team deleted its "Everyone" room: the sidebar stops offering it until someone opens it again on purpose. */
  everyoneRemoved?: true;
}

export type DefaultGroupKind = "team" | "department";

export const DEFAULT_DEPARTMENT_COORDINATION: DepartmentCoordination = {
  enabled: false,
  mode: "all",
};

export const EMPTY_DEPARTMENT_META: DepartmentMetaSnapshot = {
  parents: {},
  members: {},
  coordination: { ...DEFAULT_DEPARTMENT_COORDINATION },
};

const MAX_PEOPLE_PER_DEPARTMENT = 200;

export function departmentSectionKey(section?: string | null): string {
  return section?.trim() || "";
}

/** Stable identifier for a department person entry. */
export function normalizeDepartmentPersonId(input: { id?: string; email?: string; name: string }): string {
  const email = input.email?.trim().toLowerCase();
  if (email) return email;
  const rawId = input.id?.trim().toLowerCase();
  if (rawId) return rawId;
  const slug = input.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug ? `person:${slug}` : `person:${Math.random().toString(36).slice(2, 10)}`;
}

/** Cleans, deduplicates, and caps a department's people list. */
export function normalizeDepartmentPeople(raw: readonly Partial<DepartmentPerson>[]): DepartmentPerson[] {
  const seen = new Set<string>();
  const out: DepartmentPerson[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const email = typeof entry.email === "string" ? entry.email.trim().toLowerCase() : "";
    const name = (typeof entry.name === "string" ? entry.name.trim() : "") || email;
    if (!name) continue;
    const id = normalizeDepartmentPersonId({ id: typeof entry.id === "string" ? entry.id : undefined, email: email || undefined, name });
    if (seen.has(id)) continue;
    seen.add(id);
    const role = typeof entry.role === "string" ? entry.role.trim().slice(0, 80) : "";
    out.push({
      id,
      name: name.slice(0, 120),
      ...(email ? { email: email.slice(0, 200) } : {}),
      ...(role ? { role } : {}),
      ...(entry.lead === true ? { lead: true } : {}),
    });
    if (out.length >= MAX_PEOPLE_PER_DEPARTMENT) break;
  }
  return out;
}

/** Normalizes a list of undirected department links, dropping self-links and duplicates. */
export function normalizeDepartmentLinks(raw?: ReadonlyArray<readonly [string, string]>): Array<[string, string]> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Array<[string, string]> = [];
  for (const pair of raw) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const a = departmentSectionKey(pair[0]);
    const b = departmentSectionKey(pair[1]);
    if (!a || !b || a === b) continue;
    const sorted: [string, string] = a.localeCompare(b) <= 0 ? [a, b] : [b, a];
    const key = `${sorted[0]}\u0000${sorted[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sorted);
  }
  return out;
}

const EFFORTS = new Set(["low", "medium", "high", "max", "xhigh"]);

/** Normalizes per-department new-bot defaults, returning undefined when no defaults are set. */
export function normalizeDepartmentBotDefaults(raw?: Partial<DepartmentBotDefaults> | null): DepartmentBotDefaults | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: DepartmentBotDefaults = {};
  if (raw.modelSelection && typeof raw.modelSelection === "object") {
    const instanceId = typeof raw.modelSelection.instanceId === "string" ? raw.modelSelection.instanceId.trim() : "";
    const model = typeof raw.modelSelection.model === "string" ? raw.modelSelection.model.trim() : "";
    const effort = typeof raw.modelSelection.effort === "string" && EFFORTS.has(raw.modelSelection.effort)
      ? raw.modelSelection.effort as NonNullable<DepartmentBotDefaults["modelSelection"]>["effort"]
      : undefined;
    if (instanceId && model) out.modelSelection = effort ? { instanceId, model, effort } : { instanceId, model };
  }
  if (raw.approvalMode === "ask" || raw.approvalMode === "auto") out.approvalMode = raw.approvalMode;
  if (Array.isArray(raw.mcpServers)) {
    const servers = [...new Set(raw.mcpServers.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean))].slice(0, 50);
    if (servers.length > 0) out.mcpServers = servers;
  }
  if (typeof raw.soul === "string" && raw.soul.trim()) out.soul = raw.soul.trim().slice(0, 12_000);
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeDepartmentCoordination(raw?: Partial<DepartmentCoordination> | null): DepartmentCoordination {
  const enabled = raw?.enabled === true;
  const mode: DepartmentCoordinationMode = raw?.mode === "chiefs" ? "chiefs" : "all";
  const links = normalizeDepartmentLinks(raw?.links);
  const reach = DEPARTMENT_REACHES.find((value) => value === raw?.reach);
  return { ...(reach ? { reach } : {}), ...(raw?.coordinator === true ? { coordinator: true } : {}), enabled, mode, ...(links.length > 0 ? { links } : {}) };
}

/** Whether two distinct named departments are linked for inter-department coordination. */
export function departmentsLinked(
  coordination: DepartmentCoordination | null | undefined,
  fromSection?: string | null,
  toSection?: string | null,
): boolean {
  if (!coordination?.enabled) return false;
  const a = departmentSectionKey(fromSection);
  const b = departmentSectionKey(toSection);
  if (!a || !b || a === b) return false;
  if (!coordination.links || coordination.links.length === 0) return true;
  return coordination.links.some(([left, right]) => (left === a && right === b) || (left === b && right === a));
}

export interface CoordinationBotLike {
  id: string;
  hidden?: boolean;
  section?: string;
  chiefOfStaff?: boolean;
  defaultBot?: unknown;
}

/** Whether two non-personal bots shared with different people may still reach each other under `coordination`: in
 * linked departments, or a Chief of Staff and a bot of its own department. Two other bots of one department shared with
 * different people stay apart. */
export function canCoordinateAcrossDepartments(
  from: CoordinationBotLike,
  target: CoordinationBotLike,
  coordination: DepartmentCoordination | null | undefined,
): boolean {
  if (from.id === target.id || from.hidden || target.hidden) return false;
  if (from.defaultBot || target.defaultBot) return false;
  const own = departmentSectionKey(from.section);
  const sameDepartment = Boolean(coordination?.enabled && own && own === departmentSectionKey(target.section) && (from.chiefOfStaff || target.chiefOfStaff));
  if (!sameDepartment && !departmentsLinked(coordination, from.section, target.section)) return false;
  if (coordination?.mode === "chiefs") {
    return Boolean(from.chiefOfStaff) || Boolean(target.chiefOfStaff);
  }
  return true;
}

/** Filters a DepartmentMetaSnapshot down to only the sections visible to a member. */
export function filterDepartmentMeta(
  meta: DepartmentMetaSnapshot,
  visibleSections: ReadonlySet<string>,
): DepartmentMetaSnapshot {
  const parents: Record<string, string> = Object.create(null);
  for (const [section, parent] of Object.entries(meta.parents ?? {})) {
    if (visibleSections.has(section) && visibleSections.has(parent)) parents[section] = parent;
  }
  const members: Record<string, DepartmentPerson[]> = Object.create(null);
  for (const [section, list] of Object.entries(meta.members)) {
    if (visibleSections.has(section) && list.length > 0) members[section] = list;
  }
  const links = meta.coordination.links?.filter(([a, b]) => visibleSections.has(a) && visibleSections.has(b));
  const defaults: Record<string, DepartmentBotDefaults> = Object.create(null);
  for (const [section, entry] of Object.entries(meta.defaults ?? {})) {
    if (visibleSections.has(section)) defaults[section] = entry;
  }
  const colors = Object.fromEntries(Object.entries(meta.colors ?? {}).filter(([section]) => visibleSections.has(section)));
  return {
    ...(Object.keys(parents).length > 0 ? { parents } : {}),
    members,
    coordination: {
      ...(meta.coordination.reach ? { reach: meta.coordination.reach } : {}),
      ...(meta.coordination.coordinator ? { coordinator: true } : {}),
      enabled: meta.coordination.enabled,
      mode: meta.coordination.mode,
      ...(links && links.length > 0 ? { links } : {}),
    },
    ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    ...(Object.keys(colors).length > 0 ? { colors } : {}),
    ...(meta.ruleFloor ? { ruleFloor: meta.ruleFloor } : {}),
    ...(meta.everyoneRemoved ? { everyoneRemoved: true } : {}),
  };
}
