import {
  ALL_BOTS_SCOPE,
  normalizeSkillScope,
  skillInScopeForBot,
  type SkillDeviceEntry,
  type SkillDeviceKind,
  type SkillScope,
  type WorkspaceSkillItem,
  type WorkspaceSkillsSnapshot,
} from "../../../shared/workspace-skills";

export const SKILL_DRAG_MIME = "application/x-omb-skills";
export const BOT_DRAG_MIME = "application/x-omb-bot";

export type FinderBaseLocation =
  | { kind: "root" }
  | { kind: "all-bots" }
  | { kind: "department"; department: string }
  | { kind: "bot"; botId: string }
  | { kind: "device"; deviceId: string }
  | { kind: "computer"; locationId: string }
  | { kind: "linked"; folderId: string };

export type FinderLocation =
  | FinderBaseLocation
  | { kind: "skill"; skillId: string; parent: FinderBaseLocation };

export type FinderViewMode = "list" | "icons";
export type FinderSortKey = "name" | "scope" | "source";
export type FinderSortDir = "asc" | "desc";

export interface FinderBotSummary {
  id: string;
  name: string;
  section?: string;
  color?: string;
  avatar?: string;
  hidden?: boolean;
}

export interface FinderFolderEntry {
  id: string;
  label: string;
  subtitle: string;
  count: number;
  location: FinderBaseLocation;
  kind: "all-bots" | "department" | "bot" | "device" | "computer" | "linked";
  bot?: FinderBotSummary;
  deviceKind?: SkillDeviceKind;
  status?: "online" | "asleep" | "offline" | "unknown";
}

export interface FinderBreadcrumb {
  label: string;
  location: FinderLocation;
}

export function sameLocation(a: FinderLocation, b: FinderLocation): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "root":
    case "all-bots":
      return true;
    case "department":
      return b.kind === "department" && a.department === b.department;
    case "bot":
      return b.kind === "bot" && a.botId === b.botId;
    case "device":
      return b.kind === "device" && a.deviceId === b.deviceId;
    case "computer":
      return b.kind === "computer" && a.locationId === b.locationId;
    case "linked":
      return b.kind === "linked" && a.folderId === b.folderId;
    case "skill":
      return b.kind === "skill" && a.skillId === b.skillId && sameLocation(a.parent, b.parent);
  }
}

export function parentLocation(loc: FinderLocation, bots: readonly FinderBotSummary[] = []): FinderLocation | null {
  if (loc.kind === "root") return null;
  if (loc.kind === "skill") return loc.parent;
  if (loc.kind === "bot") {
    const bot = bots.find((b) => b.id === loc.botId);
    if (bot?.section) return { kind: "department", department: bot.section };
  }
  return { kind: "root" };
}

export function scopeForLocation(loc: FinderLocation): SkillScope {
  const base = loc.kind === "skill" ? loc.parent : loc;
  switch (base.kind) {
    case "department":
      return { allBots: false, departments: [base.department], bots: [] };
    case "bot":
      return { allBots: false, departments: [], bots: [base.botId] };
    case "device":
      return { allBots: false, departments: [], bots: [], devices: [base.deviceId] };
    default:
      return { ...ALL_BOTS_SCOPE };
  }
}

export function isWritableLocation(loc: FinderLocation): boolean {
  const base = loc.kind === "skill" ? loc.parent : loc;
  return base.kind === "root"
    || base.kind === "all-bots"
    || base.kind === "department"
    || base.kind === "bot"
    || base.kind === "device";
}

export function skillsForLocation(
  loc: FinderLocation,
  snapshot: WorkspaceSkillsSnapshot,
  bots: readonly FinderBotSummary[],
): WorkspaceSkillItem[] {
  switch (loc.kind) {
    case "root":
      return [];
    case "all-bots":
      return snapshot.skills.filter((s) => (s.origin === "workspace" || s.origin === "linked") && s.scope.allBots);
    case "department":
      return snapshot.skills.filter((s) =>
        (s.origin === "workspace" || s.origin === "linked")
        && (s.scope.departments.includes(loc.department) || s.scope.allBots),
      );
    case "bot": {
      const bot = bots.find((b) => b.id === loc.botId);
      if (!bot) return [];
      const botDevices = (snapshot.devices ?? []).filter((d) => d.botIds.includes(bot.id)).map((d) => d.id);
      return snapshot.skills.filter((s) => {
        if (s.origin === "bot") return s.containerId === bot.id;
        if (s.origin === "workspace" || s.origin === "linked") return skillInScopeForBot(s.scope, bot, botDevices);
        return false;
      });
    }
    case "device":
      return snapshot.skills.filter((s) =>
        (s.origin === "workspace" || s.origin === "linked")
        && (Boolean(s.scope.devices?.includes(loc.deviceId)) || s.scope.allBots),
      );
    case "computer":
      return snapshot.skills.filter((s) => s.origin === "computer" && s.containerId === loc.locationId);
    case "linked":
      return snapshot.skills.filter((s) => s.origin === "linked" && s.containerId === loc.folderId);
    case "skill":
      return [];
  }
}

export function directCountForLocation(
  loc: FinderBaseLocation,
  snapshot: WorkspaceSkillsSnapshot,
  bots: readonly FinderBotSummary[],
): number {
  if (loc.kind === "department") {
    return snapshot.skills.filter((s) => (s.origin === "workspace" || s.origin === "linked") && s.scope.departments.includes(loc.department)).length;
  }
  if (loc.kind === "device") {
    return snapshot.skills.filter((s) => (s.origin === "workspace" || s.origin === "linked") && Boolean(s.scope.devices?.includes(loc.deviceId))).length;
  }
  return skillsForLocation(loc, snapshot, bots).length;
}

export function foldersForLocation(
  loc: FinderLocation,
  snapshot: WorkspaceSkillsSnapshot,
  departments: readonly string[],
  bots: readonly FinderBotSummary[],
  labels: { allBots: string; workspaceSubtitle: string; departmentSubtitle: string; botSubtitle: string; deviceSubtitle?: string },
): FinderFolderEntry[] {
  const visible = bots.filter((b) => !b.hidden);
  if (loc.kind === "department") {
    return visible
      .filter((b) => b.section === loc.department)
      .map((bot) => ({
        id: `folder:bot:${bot.id}`,
        label: bot.name,
        subtitle: labels.botSubtitle,
        count: directCountForLocation({ kind: "bot", botId: bot.id }, snapshot, bots),
        location: { kind: "bot", botId: bot.id },
        kind: "bot" as const,
        bot,
      }));
  }
  if (loc.kind !== "root") return [];
  const deptSet = new Set(departments);
  const out: FinderFolderEntry[] = [
    {
      id: "folder:all-bots",
      label: labels.allBots,
      subtitle: labels.workspaceSubtitle,
      count: directCountForLocation({ kind: "all-bots" }, snapshot, bots),
      location: { kind: "all-bots" },
      kind: "all-bots",
    },
  ];
  for (const department of departments) {
    const deptBots = visible.filter((b) => b.section === department).length;
    const deptSkills = directCountForLocation({ kind: "department", department }, snapshot, bots);
    out.push({
      id: `folder:dept:${department}`,
      label: department,
      subtitle: labels.departmentSubtitle,
      count: deptBots + deptSkills,
      location: { kind: "department", department },
      kind: "department",
    });
  }
  for (const bot of visible) {
    if (bot.section && deptSet.has(bot.section)) continue;
    out.push({
      id: `folder:bot:${bot.id}`,
      label: bot.name,
      subtitle: bot.section || labels.botSubtitle,
      count: directCountForLocation({ kind: "bot", botId: bot.id }, snapshot, bots),
      location: { kind: "bot", botId: bot.id },
      kind: "bot",
      bot,
    });
  }
  for (const device of snapshot.devices ?? []) {
    out.push({
      id: `folder:device:${device.id}`,
      label: device.label,
      subtitle: device.subtitle || labels.deviceSubtitle || device.kind,
      count: directCountForLocation({ kind: "device", deviceId: device.id }, snapshot, bots),
      location: { kind: "device", deviceId: device.id },
      kind: "device",
      deviceKind: device.kind,
      status: device.status,
    });
  }
  return out;
}

export function rootFolders(
  snapshot: WorkspaceSkillsSnapshot,
  departments: readonly string[],
  bots: readonly FinderBotSummary[],
  labels: { allBots: string; workspaceSubtitle: string; departmentSubtitle: string; botSubtitle: string },
): FinderFolderEntry[] {
  return foldersForLocation({ kind: "root" }, snapshot, departments, bots, labels);
}

export function scopeSummaryLabel(
  skill: WorkspaceSkillItem,
  bots: readonly FinderBotSummary[],
  labels: { allBots: string; none: string; botCount: (count: number) => string; deptCount: (count: number) => string },
  devices: readonly SkillDeviceEntry[] = [],
): string {
  if (skill.origin === "computer") return skill.source;
  if (skill.scope.allBots) return labels.allBots;
  const parts: string[] = [];
  if (skill.scope.departments.length === 1) parts.push(skill.scope.departments[0]!);
  else if (skill.scope.departments.length > 1) parts.push(labels.deptCount(skill.scope.departments.length));
  if (skill.scope.bots.length === 1) {
    const bot = bots.find((b) => b.id === skill.scope.bots[0]);
    parts.push(bot?.name ?? skill.scope.bots[0]!);
  } else if (skill.scope.bots.length > 1) {
    parts.push(labels.botCount(skill.scope.bots.length));
  }
  for (const deviceId of skill.scope.devices ?? []) {
    const dev = devices.find((d) => d.id === deviceId);
    parts.push(dev?.label ?? deviceId);
  }
  return parts.length ? parts.join(", ") : labels.none;
}

export function nextScopeForTransfer(
  current: SkillScope,
  target: FinderBaseLocation,
  mode: "copy" | "cut",
  source?: FinderBaseLocation,
): SkillScope {
  const clean = normalizeSkillScope(current);
  const curDevices = clean.devices ?? [];
  if (target.kind === "all-bots" || target.kind === "root") {
    return { allBots: true, departments: [], bots: [] };
  }
  if (mode === "cut") {
    if (target.kind === "department") {
      if (source?.kind === "department" && !clean.allBots) {
        const depts = clean.departments.filter((d) => d !== source.department);
        return normalizeSkillScope({ allBots: false, departments: [...depts, target.department], bots: clean.bots, devices: curDevices });
      }
      return { allBots: false, departments: [target.department], bots: [] };
    }
    if (target.kind === "bot") {
      if (source?.kind === "bot" && !clean.allBots) {
        const bots = clean.bots.filter((id) => id !== source.botId);
        return normalizeSkillScope({ allBots: false, departments: clean.departments, bots: [...bots, target.botId], devices: curDevices });
      }
      return { allBots: false, departments: [], bots: [target.botId] };
    }
    if (target.kind === "device") {
      if (source?.kind === "device" && !clean.allBots) {
        const devices = curDevices.filter((id) => id !== source.deviceId);
        return normalizeSkillScope({ allBots: false, departments: clean.departments, bots: clean.bots, devices: [...devices, target.deviceId] });
      }
      return normalizeSkillScope({ allBots: false, departments: [], bots: [], devices: [target.deviceId] });
    }
  }
  if (clean.allBots) return clean;
  if (target.kind === "department") {
    return normalizeSkillScope({ allBots: false, departments: [...clean.departments, target.department], bots: clean.bots, devices: curDevices });
  }
  if (target.kind === "bot") {
    return normalizeSkillScope({ allBots: false, departments: clean.departments, bots: [...clean.bots, target.botId], devices: curDevices });
  }
  if (target.kind === "device") {
    return normalizeSkillScope({ allBots: false, departments: clean.departments, bots: clean.bots, devices: [...curDevices, target.deviceId] });
  }
  return clean;
}

export function filterAndSortSkills(
  skills: readonly WorkspaceSkillItem[],
  query: string,
  sortKey: FinderSortKey,
  sortDir: FinderSortDir,
  scopeLabel: (skill: WorkspaceSkillItem) => string,
): WorkspaceSkillItem[] {
  const q = query.trim().toLowerCase();
  const filtered = q
    ? skills.filter((s) =>
        s.name.toLowerCase().includes(q)
        || s.description.toLowerCase().includes(q)
        || s.source.toLowerCase().includes(q))
    : [...skills];
  const factor = sortDir === "asc" ? 1 : -1;
  return filtered.sort((a, b) => {
    const left = sortKey === "name" ? a.name : sortKey === "source" ? a.source : scopeLabel(a);
    const right = sortKey === "name" ? b.name : sortKey === "source" ? b.source : scopeLabel(b);
    const cmp = left.localeCompare(right);
    return (cmp !== 0 ? cmp : a.name.localeCompare(b.name)) * factor;
  });
}

export function breadcrumbsForLocation(
  loc: FinderLocation,
  snapshot: WorkspaceSkillsSnapshot,
  bots: readonly FinderBotSummary[],
  labels: { root: string; allBots: string },
): FinderBreadcrumb[] {
  const root: FinderBreadcrumb = { label: labels.root, location: { kind: "root" } };
  if (loc.kind === "root") return [root];
  const base = loc.kind === "skill" ? loc.parent : loc;
  const crumbs: FinderBreadcrumb[] = [root];
  if (base.kind === "all-bots") {
    crumbs.push({ label: labels.allBots, location: base });
  } else if (base.kind === "department") {
    crumbs.push({ label: base.department, location: base });
  } else if (base.kind === "bot") {
    const bot = bots.find((b) => b.id === base.botId);
    if (bot?.section) {
      crumbs.push({ label: bot.section, location: { kind: "department", department: bot.section } });
    }
    crumbs.push({ label: bot?.name ?? base.botId, location: base });
  } else if (base.kind === "device") {
    const dev = (snapshot.devices ?? []).find((d) => d.id === base.deviceId);
    crumbs.push({ label: dev?.label ?? base.deviceId, location: base });
  } else if (base.kind === "computer") {
    const locEntry = snapshot.computerLocations.find((c) => c.id === base.locationId);
    crumbs.push({ label: locEntry?.label ?? base.locationId, location: base });
  } else if (base.kind === "linked") {
    const folder = snapshot.linkedFolders.find((f) => f.id === base.folderId);
    crumbs.push({ label: folder?.label ?? base.folderId, location: base });
  }
  if (loc.kind === "skill") {
    const skill = snapshot.skills.find((s) => s.id === loc.skillId);
    crumbs.push({ label: skill?.name ?? loc.skillId, location: loc });
  }
  return crumbs;
}
