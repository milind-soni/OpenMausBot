// Wire contract for the workspace Skills Finder: one library of skills scoped across all bots, departments, or
// individual bots, plus auto-scanned computer locations and linked local folders.

export interface SkillScope {
  /** Available to every current and future bot unless explicitly switched off for one bot. */
  allBots: boolean;
  /** Department names (matching bot.section) that receive this skill. */
  departments: string[];
  /** Individual bot IDs that receive this skill. */
  bots: string[];
  /** Device or cloud computer IDs (e.g. "local", "cloud", "cloud:<id>", "vps:<alias>") that receive this skill. */
  devices?: string[];
}

export type SkillOriginKind = "workspace" | "bot" | "computer" | "linked" | "library";

export type SkillCollisionPolicy = "ask" | "rename" | "update" | "merge-scope";

export interface SkillImportConflict {
  name: string;
  existingSha256: string;
  existingFilesSha256?: string;
  existingVersion?: string;
  incomingSha256: string;
  incomingFilesSha256?: string;
  incomingVersion?: string;
  /** True when SKILL.md and every side file match byte-for-byte. */
  identical: boolean;
  existingScope: SkillScope;
}

export type SkillSourceKind =
  | "claudeCode"
  | "hermes"
  | "codex"
  | "openclaw"
  | "agents"
  | "cursor"
  | "github"
  | "local"
  | "created"
  | "linked"
  | "bot";

export interface WorkspaceSkillItem {
  /** Stable identifier used by Finder selection, preview, and mutation endpoints. */
  id: string;
  name: string;
  description: string;
  origin: SkillOriginKind;
  /** Human-readable provenance, e.g. "~/.hermes/skills", "github.com/owner/repo", or "Created here". */
  source: string;
  sourceKind: SkillSourceKind;
  /** Global enabled state for workspace skills, or enabled state for a bot-only skill. */
  enabled: boolean;
  scope: SkillScope;
  /** Bot IDs that explicitly toggled this skill off for themselves. */
  botOff: string[];
  /** True when the user can edit SKILL.md and add/remove files inside this skill folder. */
  editable: boolean;
  /** True for external read-only locations (computer AI tools or linked folders). */
  readOnly: boolean;
  warnings: string[];
  /** Relative file paths inside the skill folder (SKILL.md first, then sorted side files). */
  files: string[];
  /** Absolute local path on disk when available on this computer, for Reveal in Finder. */
  diskPath?: string;
  /** For origin === "computer", the location id; for origin === "linked", the linked folder id; for origin === "bot", the bot id. */
  containerId?: string;
  importedAt: string;
  usageCount?: number;
  lastUsedAt?: number;
  /** The plugin this skill came in with; skills of one plugin share its name. */
  plugin?: { name: string; version?: string };
}

/** A part of a plugin that is found but not added: bots cannot use it yet. */
export interface PluginNotAdded {
  kind: "commands" | "agents" | "hooks" | "mcpServers";
  names: string[];
}

/** What a plugin folder or archive holds, shown before any of it is added. */
export interface PluginReview {
  name: string;
  version?: string;
  description: string;
  /** Hash of every file reviewed: adding refuses anything else. */
  digest: string;
  /** A plugin with this name was added before. */
  installed: boolean;
  skills: PluginReviewedSkill[];
  /** Commands, added as skills only a person runs as `/name`. A server from before them leaves this out. */
  commands?: PluginReviewedSkill[];
  notAdded: PluginNotAdded[];
}

export interface PluginReviewedSkill {
    name: string;
    description: string;
    scripts: number;
    warnings: string[];
    /** It calls files of the plugin outside its own folder, which are not added. */
    needsPluginFiles?: true;
    /** Why this one cannot be added. */
    error?: string;
}

export interface ComputerSkillLocation {
  id: string;
  source: SkillSourceKind;
  label: string;
  path: string;
  count: number;
  exists: boolean;
}

export interface LinkedSkillFolder {
  id: string;
  label: string;
  path: string;
  scope: SkillScope;
  count: number;
  missing?: boolean;
}

export type SkillDeviceKind = "local" | "cloud" | "vps";

export interface SkillDeviceEntry {
  /** Stable identifier: "local", "cloud", "cloud:<teamId>", or "vps:<alias>". */
  id: string;
  label: string;
  kind: SkillDeviceKind;
  status: "online" | "asleep" | "offline" | "unknown";
  subtitle?: string;
  botIds: string[];
  here?: boolean;
}

export interface WorkspaceSkillsSnapshot {
  skills: WorkspaceSkillItem[];
  computerLocations: ComputerSkillLocation[];
  linkedFolders: LinkedSkillFolder[];
  /** Devices, cloud desktops, and servers known to this workspace. */
  devices?: SkillDeviceEntry[];
  /** True when the server runs on this computer and can scan local AI folders and link folders. */
  localAvailable: boolean;
}

export const ALL_BOTS_SCOPE: SkillScope = { allBots: true, departments: [], bots: [] };

export function normalizeSkillScope(raw?: Partial<SkillScope> | null): SkillScope {
  if (!raw) return { allBots: true, departments: [], bots: [] };
  const allBots = raw.allBots === true;
  const departments = allBots
    ? []
    : [...new Set((raw.departments ?? []).map((d) => d.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const bots = allBots
    ? []
    : [...new Set((raw.bots ?? []).map((b) => b.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const devices = allBots
    ? []
    : [...new Set((raw.devices ?? []).map((d) => d.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return devices.length ? { allBots, departments, bots, devices } : { allBots, departments, bots };
}

export function skillAppliesToBot(
  scope: SkillScope,
  bot: { id: string; section?: string | null },
  botOff: readonly string[] = [],
  botDeviceIds: readonly string[] = [],
): boolean {
  if (botOff.includes(bot.id)) return false;
  return skillInScopeForBot(scope, bot, botDeviceIds);
}

export function skillInScopeForBot(
  scope: SkillScope,
  bot: { id: string; section?: string | null },
  botDeviceIds: readonly string[] = [],
): boolean {
  if (scope.allBots) return true;
  const dept = bot.section?.trim();
  if (dept && scope.departments.includes(dept)) return true;
  if (scope.bots.includes(bot.id)) return true;
  if (scope.devices?.length && botDeviceIds.length) {
    return botDeviceIds.some((id) => scope.devices!.includes(id));
  }
  return false;
}
