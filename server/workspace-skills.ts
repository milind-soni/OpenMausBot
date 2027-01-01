import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";

import { DESCRIPTION_MAX, isSkillName, isTruthyFrontmatterFlag, parseSkillMd, readSkillFrontmatter, replaceSkillFrontmatterName, SKILL_FILE_MAX_BYTES, SKILL_FRONTMATTER, SKILL_NAME_MAX, SKILL_VERSION_MAX } from "../shared/skill-md.ts";
import {
  ALL_BOTS_SCOPE,
  normalizeSkillScope,
  skillAppliesToBot,
  skillInScopeForBot,
  type LinkedSkillFolder,
  type SkillDeviceEntry,
  type SkillScope,
  type SkillSourceKind,
  type WorkspaceSkillItem,
  type WorkspaceSkillsSnapshot,
} from "../shared/workspace-skills.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { readFileNoFollow, skillIndexBlock, type ImportedSkillView } from "./imported-skills.ts";
import {
  prepareSkillFolder,
  SKILL_FOLDER_LIMITS,
  skillFolderDigest,
  writeSkillFolder,
  type SkillFolderFile,
} from "./skill-folder.ts";
import { librarySkillDirectory, readSkillLibraryIndex, skillsLibraryRoot } from "./skill-library.ts";
import { directoryEntryState, entryExistsWithoutFollowing, readReviewedSkillMd } from "./skill-storage.ts";
import { skillUsageFor } from "./skill-usage.ts";
import { listSkills, readSkillFile, scanSkillText, type SkillListing } from "./skills.ts";
import { ownSkillFiles } from "./skill-side-files.ts";
import { buildScriptSkillMd, ensureSkillFrontmatter, slugifySkillName } from "./workspace-skills-archive.ts";
import { librarySnapshotItems } from "./workspace-skills-library.ts";
import {
  listRelativeFiles,
  readFolderFilesFromDisk,
  scanComputerLocations,
  scanSkillDirectory,
  type ScannedDiskSkill,
} from "./workspace-skills-scan.ts";

export { scanComputerLocations };

const scopeSchema = z.object({
  allBots: z.boolean().default(true),
  departments: z.array(z.string()).default([]),
  bots: z.array(z.string()).default([]),
  devices: z.array(z.string()).optional(),
});

const workspaceEntrySchema = z.object({
  name: z.string(),
  description: z.string(),
  version: z.string().min(1).max(SKILL_VERSION_MAX).optional(),
  source: z.string(),
  sourceKind: z.enum(["claudeCode", "hermes", "codex", "openclaw", "agents", "cursor", "github", "local", "created", "linked", "bot"]).default("local"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.array(z.string()).default([]),
  filesSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  importedAt: z.string(),
  enabled: z.boolean().default(true),
  scope: scopeSchema.default({ allBots: true, departments: [], bots: [] }),
  botOff: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  // An older version drops this field and keeps the skill as a loose one.
  plugin: z.object({ name: z.string(), version: z.string().optional() }).optional().catch(undefined),
});

export type WorkspaceEntry = z.infer<typeof workspaceEntrySchema>;
const workspaceIndexSchema = z.record(z.string(), workspaceEntrySchema);

const linkedFolderSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  path: z.string().min(1),
  scope: scopeSchema.default({ allBots: true, departments: [], bots: [] }),
});
type StoredLinkedFolder = z.infer<typeof linkedFolderSchema>;
const linkedFoldersSchema = z.array(linkedFolderSchema);

const linkedOverrideSchema = z.record(
  z.string(),
  z.object({
    enabled: z.boolean().optional(),
    botOff: z.array(z.string()).default([]),
  }),
);
type LinkedOverrides = z.infer<typeof linkedOverrideSchema>;

export interface WorkspaceBotSummary {
  id: string;
  name: string;
  section?: string;
  hidden?: boolean;
  assignedSkills?: readonly string[];
}

export function workspaceSkillsRoot(dataDir: string = DATA_DIR): string {
  return join(dataDir, "workspace-skills");
}

function indexPath(dataDir: string): string {
  return join(workspaceSkillsRoot(dataDir), "index.json");
}

function linkedFoldersPath(dataDir: string): string {
  return join(workspaceSkillsRoot(dataDir), "linked-folders.json");
}

function linkedOverridesPath(dataDir: string): string {
  return join(workspaceSkillsRoot(dataDir), "linked-overrides.json");
}

export function workspaceSkillDir(name: string, dataDir: string = DATA_DIR): string {
  return join(workspaceSkillsRoot(dataDir), "skills", name);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function readWorkspaceIndex(dataDir: string = DATA_DIR): Record<string, WorkspaceEntry> {
  const index: Record<string, WorkspaceEntry> = Object.create(null);
  try {
    const parsed = workspaceIndexSchema.safeParse(JSON.parse(readFileSync(indexPath(dataDir), "utf8")));
    if (parsed.success) {
      for (const [name, entry] of Object.entries(parsed.data)) if (isSkillName(name)) index[name] = entry;
    }
  } catch {
    return index;
  }
  return index;
}

export function writeWorkspaceIndex(index: Record<string, WorkspaceEntry>, dataDir: string = DATA_DIR): void {
  const root = workspaceSkillsRoot(dataDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(indexPath(dataDir), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
}

export function readLinkedFolders(dataDir: string = DATA_DIR): StoredLinkedFolder[] {
  try {
    const parsed = linkedFoldersSchema.safeParse(JSON.parse(readFileSync(linkedFoldersPath(dataDir), "utf8")));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function writeLinkedFolders(folders: readonly StoredLinkedFolder[], dataDir: string = DATA_DIR): void {
  const root = workspaceSkillsRoot(dataDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(linkedFoldersPath(dataDir), `${JSON.stringify(folders, null, 2)}\n`, { mode: 0o600 });
}

function readLinkedOverrides(dataDir: string = DATA_DIR): LinkedOverrides {
  try {
    const parsed = linkedOverrideSchema.safeParse(JSON.parse(readFileSync(linkedOverridesPath(dataDir), "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function writeLinkedOverrides(overrides: LinkedOverrides, dataDir: string = DATA_DIR): void {
  const root = workspaceSkillsRoot(dataDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(linkedOverridesPath(dataDir), `${JSON.stringify(overrides, null, 2)}\n`, { mode: 0o600 });
}

function scanLinkedFolderItems(dataDir: string): { folders: LinkedSkillFolder[]; skills: WorkspaceSkillItem[]; diskById: Map<string, ScannedDiskSkill> } {
  const stored = readLinkedFolders(dataDir);
  const overrides = readLinkedOverrides(dataDir);
  const folders: LinkedSkillFolder[] = [];
  const skills: WorkspaceSkillItem[] = [];
  const diskById = new Map<string, ScannedDiskSkill>();

  for (const folder of stored) {
    const exists = existsSync(folder.path);
    const scanned = exists ? scanSkillDirectory(folder.path, { nested: true, maxDepth: 2, allowBareScripts: true }) : [];
    folders.push({
      id: folder.id,
      label: folder.label,
      path: folder.path,
      scope: normalizeSkillScope(folder.scope),
      count: scanned.length,
      ...(exists ? {} : { missing: true }),
    });
    for (const item of scanned) {
      const id = `linked:${folder.id}:${item.name}`;
      const override = overrides[id];
      diskById.set(id, item);
      skills.push({
        id,
        name: item.name,
        description: item.description,
        origin: "linked",
        source: folder.label,
        sourceKind: "linked",
        enabled: override?.enabled ?? true,
        scope: normalizeSkillScope(folder.scope),
        botOff: override?.botOff ?? [],
        editable: false,
        readOnly: true,
        warnings: item.warnings,
        files: item.files,
        diskPath: item.folder,
        containerId: folder.id,
        importedAt: item.importedAt,
      });
    }
  }
  return { folders, skills, diskById };
}

export function workspaceItemFromEntry(entry: WorkspaceEntry, dataDir: string, usage?: { uses: number; lastUsedAt?: number }): WorkspaceSkillItem {
  const dir = workspaceSkillDir(entry.name, dataDir);
  const files = entry.files.length ? ["SKILL.md", ...entry.files] : listRelativeFiles(dir);
  return {
    id: `ws:${entry.name}`,
    name: entry.name,
    description: entry.description,
    origin: "workspace",
    source: entry.source,
    sourceKind: entry.sourceKind,
    enabled: entry.enabled,
    scope: normalizeSkillScope(entry.scope),
    botOff: entry.botOff,
    editable: true,
    readOnly: false,
    warnings: entry.warnings,
    files: files.includes("SKILL.md") ? files : ["SKILL.md", ...files],
    diskPath: dir,
    importedAt: entry.importedAt,
    ...(entry.plugin ? { plugin: entry.plugin } : {}),
    ...(usage ? { usageCount: usage.uses, lastUsedAt: usage.lastUsedAt } : {}),
  };
}

export function listWorkspaceSkillsSnapshot(
  bots: readonly WorkspaceBotSummary[],
  options: {
    dataDir?: string;
    localAvailable?: boolean;
    home?: string;
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    devices?: SkillDeviceEntry[];
  } = {},
): WorkspaceSkillsSnapshot {
  const dataDir = options.dataDir ?? DATA_DIR;
  const localAvailable = options.localAvailable !== false;
  const usage = skillUsageFor();
  const wsIndex = readWorkspaceIndex(dataDir);
  const wsItems = Object.values(wsIndex)
    .map((entry) => workspaceItemFromEntry(entry, dataDir, usage[entry.name]))
    .sort((a, b) => a.name.localeCompare(b.name));
  const libraryItems = librarySnapshotItems(bots, dataDir, usage);

  const botItems: WorkspaceSkillItem[] = [];
  for (const bot of bots) {
    if (bot.hidden) continue;
    for (const skill of listSkills(bot.id)) {
      if (skill.allBots) continue;
      const side = ownSkillFiles(bot.id, skill.name)?.map((f) => f.path) ?? [];
      botItems.push({
        id: `bot:${bot.id}:${skill.name}`,
        name: skill.name,
        description: skill.description,
        origin: "bot",
        source: skill.source,
        sourceKind: "bot",
        enabled: skill.enabled,
        scope: { allBots: false, departments: [], bots: [bot.id] },
        botOff: [],
        editable: skill.editable,
        readOnly: false,
        warnings: skill.warnings,
        files: ["SKILL.md", ...side.sort()],
        containerId: bot.id,
        importedAt: skill.importedAt,
      });
    }
  }

  const linked = localAvailable ? scanLinkedFolderItems(dataDir) : { folders: [], skills: [] };
  const computer = localAvailable
    ? scanComputerLocations({ home: options.home, platform: options.platform, env: options.env })
    : { locations: [], skills: [] };

  return {
    skills: [...wsItems, ...libraryItems, ...botItems, ...linked.skills, ...computer.skills],
    computerLocations: computer.locations,
    linkedFolders: linked.folders,
    ...(options.devices ? { devices: options.devices } : {}),
    localAvailable,
  };
}

function uniqueWorkspaceName(name: string, index: Record<string, WorkspaceEntry>, suffix = ""): string {
  const candidate = (ending: string) => {
    const stem = name.slice(0, SKILL_NAME_MAX - ending.length).replace(/-$/, "");
    return `${stem}${ending}`;
  };
  const first = candidate(suffix);
  if (!index[first]) return first;
  for (let i = 2; i < 100; i++) {
    const numbered = candidate(`${suffix}-${i}`);
    if (!index[numbered]) return numbered;
  }
  return candidate(`${suffix}-${randomUUID().slice(0, 8)}`);
}

function rewriteSkillNameInFrontmatter(text: string, nextName: string): string {
  const replaced = replaceSkillFrontmatterName(text, nextName);
  if (replaced !== null) return replaced;
  const fm = SKILL_FRONTMATTER.exec(text);
  if (!fm) return ensureSkillFrontmatter(text, nextName);
  const eol = fm[1]!.endsWith("\r\n") ? "\r\n" : "\n";
  return `${fm[1]}name: ${nextName}${eol}${fm[2]}${fm[3]}${text.slice(fm[0].length)}`;
}

const skillMdTooLarge = (text: string): { error: string } | null =>
  Buffer.byteLength(text, "utf8") > SKILL_FILE_MAX_BYTES ? { error: `SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024} KB.` } : null;

function prepareRenamedSkillMd(name: string, entry: WorkspaceEntry, nextName: string, dataDir: string): string | { error: string } {
  const raw = readIntactWorkspaceSkillMd(name, entry, dataDir);
  if (raw === null) return { error: WORKSPACE_CHANGED_WARNING };
  const nextMd = rewriteSkillNameInFrontmatter(raw, nextName);
  return skillMdTooLarge(nextMd) ?? nextMd;
}

export function createWorkspaceSkill(input: {
  name: string;
  description?: string;
  instructions?: string;
  scope?: Partial<SkillScope>;
  dataDir?: string;
}): WorkspaceSkillItem | { error: string } {
  const dataDir = input.dataDir ?? DATA_DIR;
  const name = slugifySkillName(input.name);
  if (!isSkillName(name)) return { error: "Use lowercase letters, numbers, and single hyphens for the skill name." };
  const index = readWorkspaceIndex(dataDir);
  if (index[name]) return { error: `A skill named "${name}" already exists.` };
  const description = (input.description?.trim() || "Describe when bots should use this skill.").slice(0, DESCRIPTION_MAX);
  const yamlDesc = /[:#[\]{}&*!|>'"%@`]/.test(description) ? JSON.stringify(description) : description;
  const body = input.instructions?.trim() || `# ${name}\n\nWrite clear instructions for how bots should perform this task.`;
  const skillMd = `---\nname: ${name}\ndescription: ${yamlDesc}\n---\n\n${body}\n`;
  return installWorkspaceSkillFolder({
    source: "Created here",
    sourceKind: "created",
    files: [{ path: "SKILL.md", content: skillMd, executable: false }],
    scope: input.scope,
    autoEnableClean: true,
    dataDir,
  });
}

export function installWorkspaceSkillFolder(input: {
  source: string;
  sourceKind: SkillSourceKind;
  files: readonly SkillFolderFile[];
  scope?: Partial<SkillScope>;
  autoEnableClean?: boolean;
  renameOnCollision?: boolean;
  plugin?: { name: string; version?: string };
  dataDir?: string;
}): WorkspaceSkillItem | { error: string } {
  const dataDir = input.dataDir ?? DATA_DIR;
  const prepared = prepareSkillFolder(input.files);
  if ("error" in prepared) return prepared;

  const index = readWorkspaceIndex(dataDir);
  let name = prepared.parsed.name;
  let skillMd = prepared.skillMd;
  if (index[name]) {
    if (!input.renameOnCollision) return { error: `A skill named "${name}" already exists in the workspace.` };
    name = uniqueWorkspaceName(name, index);
    skillMd = rewriteSkillNameInFrontmatter(skillMd, name);
    const oversized = skillMdTooLarge(skillMd);
    if (oversized) return oversized;
  }

  const sideFiles = prepared.files;
  const warnings = prepared.warnings;

  const dir = workspaceSkillDir(name, dataDir);
  const staged = join(workspaceSkillsRoot(dataDir), "skills", `.stage-${name}-${randomUUID()}`);
  try {
    mkdirSync(join(workspaceSkillsRoot(dataDir), "skills"), { recursive: true, mode: 0o700 });
    writeSkillFolder(staged, skillMd, sideFiles);
    const filesSha256 = sideFiles.length ? skillFolderDigest(staged, sideFiles.map((f) => f.path), { remember: false }) ?? undefined : undefined;
    if (entryExistsWithoutFollowing(dir)) rmSync(dir, { recursive: true, force: true });
    renameSync(staged, dir);

    const entry: WorkspaceEntry = {
      name,
      description: prepared.parsed.description,
      ...(prepared.parsed.version ? { version: prepared.parsed.version } : {}),
      source: input.source,
      sourceKind: input.sourceKind,
      sha256: sha256Hex(skillMd),
      files: sideFiles.map((f) => f.path),
      ...(filesSha256 ? { filesSha256 } : {}),
      importedAt: new Date().toISOString(),
      enabled: (input.autoEnableClean ?? true) && warnings.length === 0,
      scope: normalizeSkillScope(input.scope ?? ALL_BOTS_SCOPE),
      botOff: [],
      ...(input.plugin ? { plugin: input.plugin } : {}),
      warnings,
    };
    index[name] = entry;
    writeWorkspaceIndex(index, dataDir);
    return workspaceItemFromEntry(entry, dataDir);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    return { error: `Could not store skill: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function updateWorkspaceSkill(
  name: string,
  patch: {
    scope?: Partial<SkillScope>;
    enabled?: boolean;
    rename?: string;
    botToggle?: { botId: string; enabled: boolean };
  },
  dataDir: string = DATA_DIR,
): WorkspaceSkillItem | { error: string } {
  const index = readWorkspaceIndex(dataDir);
  const entry = index[name];
  if (!entry) return { error: `No workspace skill named "${name}".` };

  if (patch.rename !== undefined) {
    const nextName = slugifySkillName(patch.rename);
    if (!isSkillName(nextName)) return { error: "Use lowercase letters, numbers, and single hyphens for the skill name." };
    if (nextName !== name) {
      if (index[nextName]) return { error: `A skill named "${nextName}" already exists.` };
      const fromDir = workspaceSkillDir(name, dataDir);
      const toDir = workspaceSkillDir(nextName, dataDir);
      try {
        const nextMd = prepareRenamedSkillMd(name, entry, nextName, dataDir);
        if (typeof nextMd !== "string") return nextMd;
        renameSync(fromDir, toDir);
        writeFileAtomic(join(toDir, "SKILL.md"), nextMd, { mode: 0o600 });
        const nextEntry: WorkspaceEntry = { ...entry, name: nextName, sha256: sha256Hex(nextMd) };
        delete index[name];
        index[nextName] = nextEntry;
        writeWorkspaceIndex(index, dataDir);
        return workspaceItemFromEntry(nextEntry, dataDir);
      } catch (error) {
        return { error: `Could not rename skill: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
  }

  if (patch.scope !== undefined) entry.scope = normalizeSkillScope(patch.scope);
  if (patch.enabled !== undefined) entry.enabled = patch.enabled;
  if (patch.botToggle) {
    const { botId, enabled } = patch.botToggle;
    const off = new Set(entry.botOff);
    if (enabled) off.delete(botId);
    else off.add(botId);
    entry.botOff = [...off].sort();
  }
  index[name] = entry;
  writeWorkspaceIndex(index, dataDir);
  return workspaceItemFromEntry(entry, dataDir);
}

export function updateLinkedSkillOverride(
  id: string,
  patch: { enabled?: boolean; botToggle?: { botId: string; enabled: boolean } },
  dataDir: string = DATA_DIR,
): { ok: true } {
  const overrides = readLinkedOverrides(dataDir);
  const current = overrides[id] ?? { botOff: [] };
  if (patch.enabled !== undefined) current.enabled = patch.enabled;
  if (patch.botToggle) {
    const off = new Set(current.botOff);
    if (patch.botToggle.enabled) off.delete(patch.botToggle.botId);
    else off.add(patch.botToggle.botId);
    current.botOff = [...off].sort();
  }
  overrides[id] = current;
  writeLinkedOverrides(overrides, dataDir);
  return { ok: true };
}

export function duplicateWorkspaceSkill(
  name: string,
  targetScope?: Partial<SkillScope>,
  dataDir: string = DATA_DIR,
): WorkspaceSkillItem | { error: string } {
  const index = readWorkspaceIndex(dataDir);
  const entry = index[name];
  if (!entry) return { error: `No workspace skill named "${name}".` };
  const nextName = uniqueWorkspaceName(name, index, "-copy");
  const fromDir = workspaceSkillDir(name, dataDir);
  const toDir = workspaceSkillDir(nextName, dataDir);
  const stageDir = join(workspaceSkillsRoot(dataDir), "skills", `.dup-${randomUUID()}`);
  let promoted = false;
  try {
    const nextMd = prepareRenamedSkillMd(name, entry, nextName, dataDir);
    if (typeof nextMd !== "string") return nextMd;
    cpSync(fromDir, stageDir, { recursive: true, force: false, errorOnExist: true });
    writeFileAtomic(join(stageDir, "SKILL.md"), nextMd, { mode: 0o600 });
    if (entryExistsWithoutFollowing(toDir)) throw new Error(`Destination already exists: ${nextName}`);
    renameSync(stageDir, toDir);
    promoted = true;
    const nextEntry: WorkspaceEntry = {
      ...entry, name: nextName, sha256: sha256Hex(nextMd), botOff: [], plugin: undefined,
      scope: targetScope ? normalizeSkillScope(targetScope) : normalizeSkillScope(entry.scope),
      importedAt: new Date().toISOString(),
    };
    index[nextName] = nextEntry;
    writeWorkspaceIndex(index, dataDir);
    return workspaceItemFromEntry(nextEntry, dataDir);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    if (promoted) rmSync(toDir, { recursive: true, force: true });
    return { error: `Could not duplicate skill: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function deleteWorkspaceSkill(name: string, dataDir: string = DATA_DIR): { ok: true } | { error: string } {
  const index = readWorkspaceIndex(dataDir);
  if (!index[name]) return { error: `No workspace skill named "${name}".` };
  delete index[name];
  writeWorkspaceIndex(index, dataDir);
  rmSync(workspaceSkillDir(name, dataDir), { recursive: true, force: true });
  return { ok: true };
}

const pluginSkillNames = (index: Record<string, WorkspaceEntry>, plugin: string): string[] =>
  Object.keys(index).filter((name) => index[name]!.plugin?.name === plugin);

export function isPluginInstalled(plugin: string, dataDir: string = DATA_DIR): boolean {
  return pluginSkillNames(readWorkspaceIndex(dataDir), plugin).length > 0;
}

/** Every skill a plugin brought, off or back on for one bot. A skill that is off for every bot stays off. */
export function togglePluginForBot(plugin: string, botId: string, enabled: boolean, dataDir: string = DATA_DIR): boolean {
  const index = readWorkspaceIndex(dataDir);
  const names = pluginSkillNames(index, plugin);
  for (const name of names) {
    const others = index[name]!.botOff.filter((id) => id !== botId);
    index[name]!.botOff = enabled ? others : [...others, botId].sort();
  }
  if (names.length) writeWorkspaceIndex(index, dataDir);
  return names.length > 0;
}

/** Removes the skills the plugin brought, and no others. */
export function deletePlugin(plugin: string, dataDir: string = DATA_DIR): boolean {
  const index = readWorkspaceIndex(dataDir);
  const names = pluginSkillNames(index, plugin);
  for (const name of names) delete index[name];
  if (names.length) writeWorkspaceIndex(index, dataDir);
  for (const name of names) rmSync(workspaceSkillDir(name, dataDir), { recursive: true, force: true });
  return names.length > 0;
}

function safeRelativeFilePath(filePath: string): string | null {
  const clean = filePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean.includes("\0")) return null;
  const parts = clean.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) return null;
  return clean;
}

export function readSkillItemFile(
  id: string,
  filePath: string,
  options: { dataDir?: string; home?: string; platform?: NodeJS.Platform; env?: Record<string, string | undefined> } = {},
): string | null {
  const dataDir = options.dataDir ?? DATA_DIR;
  const rel = safeRelativeFilePath(filePath);
  if (!rel) return null;

  if (id.startsWith("ws:")) {
    const name = id.slice(3);
    if (!isSkillName(name)) return null;
    const full = join(workspaceSkillDir(name, dataDir), rel);
    return readFileNoFollow(full, SKILL_FOLDER_LIMITS.fileBytes)?.toString("utf8") ?? null;
  }
  if (id.startsWith("library:")) {
    const name = id.slice(8);
    if (!isSkillName(name)) return null;
    const full = join(librarySkillDirectory(skillsLibraryRoot(dataDir), name), rel);
    return readFileNoFollow(full, SKILL_FOLDER_LIMITS.fileBytes)?.toString("utf8") ?? null;
  }
  if (id.startsWith("bot:")) {
    const [, botId, name] = id.split(":");
    if (!botId || !name || !isSkillName(name)) return null;
    if (rel === "SKILL.md") return readSkillFile(botId, name);
    const side = ownSkillFiles(botId, name)?.find((f) => f.path === rel);
    return side ? (typeof side.content === "string" ? side.content : Buffer.from(side.content).toString("utf8")) : null;
  }
  if (id.startsWith("linked:")) {
    const linked = scanLinkedFolderItems(dataDir);
    const disk = linked.diskById.get(id);
    if (!disk) return null;
    if (rel === "SKILL.md" && !disk.files.includes("SKILL.md") && disk.files.length === 1) {
      const text = readFileNoFollow(disk.file, SKILL_FOLDER_LIMITS.fileBytes)?.toString("utf8");
      if (text === undefined) return null;
      return buildScriptSkillMd(disk.name, [{ path: disk.files[0]!, text }]);
    }
    const full = join(disk.folder, rel);
    return readFileNoFollow(full, SKILL_FOLDER_LIMITS.fileBytes)?.toString("utf8") ?? null;
  }
  if (id.startsWith("computer:")) {
    const computer = scanComputerLocations(options);
    const item = computer.skills.find((skill) => skill.id === id);
    if (!item?.diskPath) return null;
    const full = join(item.diskPath, rel);
    return readFileNoFollow(full, SKILL_FOLDER_LIMITS.fileBytes)?.toString("utf8") ?? null;
  }
  return null;
}

export function writeWorkspaceSkillFile(
  name: string,
  filePath: string,
  content: string,
  dataDir: string = DATA_DIR,
): WorkspaceSkillItem | { error: string } {
  const index = readWorkspaceIndex(dataDir);
  const entry = index[name];
  if (!entry) return { error: `No workspace skill named "${name}".` };
  const rel = safeRelativeFilePath(filePath);
  if (!rel) return { error: "Invalid file path inside skill folder." };
  if (Buffer.byteLength(content, "utf8") > SKILL_FOLDER_LIMITS.fileBytes) {
    return { error: "File is too large." };
  }

  const dir = workspaceSkillDir(name, dataDir);
  if (rel === "SKILL.md") {
    const normalized = rewriteSkillNameInFrontmatter(content, name);
    const oversized = skillMdTooLarge(normalized);
    if (oversized) return oversized;
    const parsed = parseSkillMd(normalized);
    if ("error" in parsed) return parsed;
    writeFileAtomic(join(dir, "SKILL.md"), normalized, { mode: 0o600 });
    entry.description = parsed.description;
    if (parsed.version) entry.version = parsed.version;
    else delete entry.version;
    entry.sha256 = sha256Hex(normalized);
    entry.warnings = scanSkillText(normalized);
  } else {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
    writeFileAtomic(full, content, { mode: 0o600 });
    const files = listRelativeFiles(dir).filter((p) => p !== "SKILL.md");
    entry.files = files;
    entry.filesSha256 = files.length ? skillFolderDigest(dir, files, { remember: false }) ?? undefined : undefined;
  }
  index[name] = entry;
  writeWorkspaceIndex(index, dataDir);
  return workspaceItemFromEntry(entry, dataDir);
}

export function deleteWorkspaceSkillFile(name: string, filePath: string, dataDir: string = DATA_DIR): WorkspaceSkillItem | { error: string } {
  const index = readWorkspaceIndex(dataDir);
  const entry = index[name];
  if (!entry) return { error: `No workspace skill named "${name}".` };
  const rel = safeRelativeFilePath(filePath);
  if (!rel || rel === "SKILL.md") return { error: "SKILL.md cannot be deleted individually." };
  const dir = workspaceSkillDir(name, dataDir);
  rmSync(join(dir, rel), { force: true });
  const files = listRelativeFiles(dir).filter((p) => p !== "SKILL.md");
  entry.files = files;
  entry.filesSha256 = files.length ? skillFolderDigest(dir, files, { remember: false }) ?? undefined : undefined;
  index[name] = entry;
  writeWorkspaceIndex(index, dataDir);
  return workspaceItemFromEntry(entry, dataDir);
}

export function copyExternalSkillToWorkspace(
  sourceId: string,
  targetScope: Partial<SkillScope>,
  options: { dataDir?: string; home?: string; platform?: NodeJS.Platform; env?: Record<string, string | undefined> } = {},
): WorkspaceSkillItem | { error: string } {
  const dataDir = options.dataDir ?? DATA_DIR;
  if (sourceId.startsWith("bot:")) {
    const [, botId, name] = sourceId.split(":");
    if (!botId || !name || !isSkillName(name)) return { error: "Invalid bot skill." };
    const md = readSkillFile(botId, name);
    if (!md) return { error: `Could not read "${name}".` };
    const sides = ownSkillFiles(botId, name) ?? [];
    const files: SkillFolderFile[] = [
      { path: "SKILL.md", content: md, executable: false },
      ...sides.map((f) => ({
        path: f.path,
        content: f.content,
        executable: false,
      })),
    ];
    return installWorkspaceSkillFolder({
      source: "Promoted from bot",
      sourceKind: "bot",
      files,
      scope: targetScope,
      autoEnableClean: true,
      renameOnCollision: true,
      dataDir,
    });
  }

  let folderPath: string | null = null;
  let sourceLabel = "Local folder";
  let sourceKind: SkillSourceKind = "local";

  if (sourceId.startsWith("computer:")) {
    const computer = scanComputerLocations(options);
    const item = computer.skills.find((skill) => skill.id === sourceId);
    if (!item?.diskPath) return { error: "That skill was not found on this computer." };
    folderPath = item.diskPath;
    sourceLabel = item.source;
    sourceKind = item.sourceKind;
  } else if (sourceId.startsWith("library:")) {
    const name = sourceId.slice(8);
    if (!isSkillName(name)) return { error: "Invalid library skill." };
    const root = skillsLibraryRoot(dataDir);
    const entry = readSkillLibraryIndex(root)[name];
    if (!entry) return { error: "That library skill was not found." };
    folderPath = librarySkillDirectory(root, name);
    sourceLabel = entry.source;
    sourceKind = entry.github ? "github" : "local";
  } else if (sourceId.startsWith("linked:")) {
    const linked = scanLinkedFolderItems(dataDir);
    const disk = linked.diskById.get(sourceId);
    const item = linked.skills.find((skill) => skill.id === sourceId);
    if (!disk || !item) return { error: "That linked skill was not found." };
    if (!disk.files.includes("SKILL.md") && disk.files.length === 1) {
      const bytes = readFileNoFollow(disk.file, SKILL_FOLDER_LIMITS.fileBytes);
      if (!bytes) return { error: "Could not read that script." };
      const scriptPath = `scripts/${disk.files[0]!}`;
      const md = buildScriptSkillMd(disk.name, [{ path: scriptPath, text: bytes.toString("utf8") }]);
      return installWorkspaceSkillFolder({
        source: item.source,
        sourceKind: "linked",
        files: [
          { path: "SKILL.md", content: md, executable: false },
          { path: scriptPath, content: bytes, executable: true },
        ],
        scope: targetScope,
        autoEnableClean: true,
        renameOnCollision: true,
        dataDir,
      });
    }
    folderPath = disk.folder;
    sourceLabel = item.source;
    sourceKind = "linked";
  }

  if (!folderPath) return { error: "Unsupported skill source." };
  const files = readFolderFilesFromDisk(folderPath);
  if (!files.some((f) => f.path === "SKILL.md")) return { error: "No SKILL.md found in that folder." };
  return installWorkspaceSkillFolder({
    source: sourceLabel,
    sourceKind,
    files,
    scope: targetScope,
    autoEnableClean: true,
    renameOnCollision: true,
    dataDir,
  });
}

export function addLinkedSkillFolder(
  rawPath: string,
  scope?: Partial<SkillScope>,
  dataDir: string = DATA_DIR,
): LinkedSkillFolder | { error: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) return { error: "Choose an absolute local folder path." };
  let real: string;
  try {
    real = realpathSync(trimmed);
    if (!statSync(real).isDirectory()) return { error: "That path is not a folder." };
  } catch {
    return { error: "That folder does not exist or cannot be read." };
  }
  const home = homedir();
  const relToHome = relative(home, real);
  if (relToHome === "") return { error: "Pick a specific skills folder rather than your entire home folder." };

  const folders = readLinkedFolders(dataDir);
  const existing = folders.find((f) => resolve(f.path) === resolve(real));
  if (existing) {
    const count = scanSkillDirectory(existing.path, { nested: true, maxDepth: 2 }).length;
    return { ...existing, scope: normalizeSkillScope(existing.scope), count };
  }
  const entry: StoredLinkedFolder = {
    id: randomUUID().slice(0, 12),
    label: basename(real) || real,
    path: real,
    scope: normalizeSkillScope(scope ?? ALL_BOTS_SCOPE),
  };
  folders.push(entry);
  writeLinkedFolders(folders, dataDir);
  const count = scanSkillDirectory(entry.path, { nested: true, maxDepth: 2, allowBareScripts: true }).length;
  return { ...entry, count };
}

export function updateLinkedSkillFolder(
  id: string,
  patch: { scope?: Partial<SkillScope>; label?: string },
  dataDir: string = DATA_DIR,
): LinkedSkillFolder | { error: string } {
  const folders = readLinkedFolders(dataDir);
  const entry = folders.find((f) => f.id === id);
  if (!entry) return { error: "No such linked folder." };
  if (patch.scope) entry.scope = normalizeSkillScope(patch.scope);
  if (patch.label?.trim()) entry.label = patch.label.trim().slice(0, 80);
  writeLinkedFolders(folders, dataDir);
  const exists = existsSync(entry.path);
  const count = exists ? scanSkillDirectory(entry.path, { nested: true, maxDepth: 2 }).length : 0;
  return { ...entry, count, ...(exists ? {} : { missing: true }) };
}

export function removeLinkedSkillFolder(id: string, dataDir: string = DATA_DIR): { ok: true } | { error: string } {
  const folders = readLinkedFolders(dataDir);
  const next = folders.filter((f) => f.id !== id);
  if (next.length === folders.length) return { error: "No such linked folder." };
  writeLinkedFolders(next, dataDir);
  return { ok: true };
}

/** A bot as workspace skills see it: `deviceIds` are the computers and clouds it runs on, for device-scoped skills. */
export interface WorkspaceSkillBot {
  id: string;
  section?: string | null;
  deviceIds?: readonly string[];
}

/** `disable-model-invocation: true` in the skill's SKILL.md: only a person runs it, as `/name`. */
// Read on its own, not through parseSkillMd: a linked SKILL.md may leave out the name and description the scanner fills in.
const modelOffText = (text: string | null | undefined): { disableModelInvocation?: true } =>
  text && isTruthyFrontmatterFlag(readSkillFrontmatter(text)?.fields["disable-model-invocation"]) ? { disableModelInvocation: true } : {};

const modelOff = (file: string): { disableModelInvocation?: true } =>
  modelOffText(readFileNoFollow(file, SKILL_FILE_MAX_BYTES)?.toString("utf8"));

const WORKSPACE_CHANGED_WARNING = "stored skill files changed after review — enablement is blocked";

function readIntactWorkspaceSkillMd(name: string, entry: WorkspaceEntry, dataDir: string): string | null {
  if (!isSkillName(name)) return null;
  const root = workspaceSkillsRoot(dataDir);
  const folder = workspaceSkillDir(name, dataDir);
  if ([root, join(root, "skills"), folder].some((dir) => directoryEntryState(dir) !== "directory")) return null;
  const skillMd = readReviewedSkillMd(folder, entry.sha256);
  if (skillMd === null) return null;
  const sideFiles = entry.files.filter((filePath) => filePath !== "SKILL.md");
  if (entry.filesSha256) return sideFiles.length > 0 && skillFolderDigest(folder, sideFiles, { remember: false }) === entry.filesSha256 ? skillMd : null;
  return sideFiles.length === 0 ? skillMd : null;
}

export function workspaceSkillsForBot(
  bot: WorkspaceSkillBot,
  shadowed: ReadonlySet<string>,
  dataDir: string = DATA_DIR,
): ImportedSkillView[] {
  const out: ImportedSkillView[] = [];
  const seen = new Set(shadowed);

  const index = readWorkspaceIndex(dataDir);
  for (const name of Object.keys(index).sort()) {
    if (seen.has(name)) continue;
    const entry = index[name]!;
    if (!skillInScopeForBot(normalizeSkillScope(entry.scope), bot, bot.deviceIds)) continue;
    seen.add(name);
    if (!entry.enabled || entry.botOff.includes(bot.id)) continue;
    const skillMd = readIntactWorkspaceSkillMd(name, entry, dataDir);
    if (skillMd === null) continue;
    const folder = workspaceSkillDir(name, dataDir);
    const file = join(folder, "SKILL.md");
    out.push({ name, description: entry.description, folder, file, ...modelOffText(skillMd) });
  }

  const linked = scanLinkedFolderItems(dataDir);
  for (const skill of linked.skills) {
    if (seen.has(skill.name) || !skill.enabled || !skill.diskPath) continue;
    if (!skillAppliesToBot(skill.scope, bot, skill.botOff, bot.deviceIds)) continue;
    seen.add(skill.name);
    const file = join(skill.diskPath, "SKILL.md");
    out.push({ name: skill.name, description: skill.description, folder: skill.diskPath, file, ...modelOff(file) });
  }
  return out;
}

export function workspaceSkillListingsForBot(
  bot: WorkspaceSkillBot,
  shadowed: ReadonlySet<string>,
  dataDir: string = DATA_DIR,
): Array<SkillListing & { origin: "all-bots"; allBots?: true; workspaceId: string }> {
  const out: Array<SkillListing & { origin: "all-bots"; allBots?: true; workspaceId: string }> = [];
  const seen = new Set(shadowed);

  const index = readWorkspaceIndex(dataDir);
  for (const name of Object.keys(index).sort()) {
    if (seen.has(name)) continue;
    const entry = index[name]!;
    const scope = normalizeSkillScope(entry.scope);
    if (!skillInScopeForBot(scope, bot, bot.deviceIds)) continue;
    seen.add(name);
    const skillMd = readIntactWorkspaceSkillMd(name, entry, dataDir);
    const intact = skillMd !== null;
    const enabled = intact && entry.enabled && !entry.botOff.includes(bot.id);
    out.push({
      name,
      description: entry.description,
      enabled,
      editable: false,
      source: scope.allBots ? entry.source : scope.departments.includes(bot.section?.trim() ?? "") ? `${bot.section} · ${entry.source}` : entry.source,
      sha256: entry.sha256,
      importedAt: entry.importedAt,
      warnings: intact ? entry.warnings : [...entry.warnings, WORKSPACE_CHANGED_WARNING],
      skippedFiles: [],
      origin: "all-bots",
      ...(scope.allBots ? { allBots: true as const } : {}),
      workspaceId: `ws:${name}`,
      ...modelOffText(skillMd),
    });
  }

  const linked = scanLinkedFolderItems(dataDir);
  for (const skill of linked.skills) {
    if (seen.has(skill.name)) continue;
    if (!skillInScopeForBot(skill.scope, bot, bot.deviceIds)) continue;
    seen.add(skill.name);
    const enabled = skill.enabled && !skill.botOff.includes(bot.id);
    out.push({
      name: skill.name,
      description: skill.description,
      enabled,
      editable: false,
      source: skill.source,
      sha256: "",
      importedAt: skill.importedAt,
      warnings: skill.warnings,
      skippedFiles: [],
      origin: "all-bots",
      ...(skill.scope.allBots ? { allBots: true as const } : {}),
      workspaceId: skill.id,
      ...(skill.diskPath ? modelOff(join(skill.diskPath, "SKILL.md")) : {}),
    });
  }
  return out;
}

export function readWorkspaceSkillForBot(
  bot: WorkspaceSkillBot,
  name: string,
  dataDir: string = DATA_DIR,
): string | null {
  const entry = readWorkspaceIndex(dataDir)[name];
  if (entry && skillInScopeForBot(normalizeSkillScope(entry.scope), bot, bot.deviceIds)) {
    return readIntactWorkspaceSkillMd(name, entry, dataDir);
  }
  const match = workspaceSkillsForBot(bot, new Set(), dataDir).find((skill) => skill.name === name);
  return match ? readFileNoFollow(match.file, SKILL_FILE_MAX_BYTES)?.toString("utf8") ?? null : null;
}

export function toggleWorkspaceSkillForBot(
  bot: WorkspaceSkillBot,
  name: string,
  enabled: boolean,
  dataDir: string = DATA_DIR,
): SkillListing | null {
  const index = readWorkspaceIndex(dataDir);
  if (index[name]) {
    updateWorkspaceSkill(name, { botToggle: { botId: bot.id, enabled } }, dataDir);
    return workspaceSkillListingsForBot(bot, new Set(), dataDir).find((s) => s.name === name) ?? null;
  }
  const linked = scanLinkedFolderItems(dataDir);
  const found = linked.skills.find((s) => s.name === name);
  if (found) {
    updateLinkedSkillOverride(found.id, { botToggle: { botId: bot.id, enabled } }, dataDir);
    return workspaceSkillListingsForBot(bot, new Set(), dataDir).find((s) => s.name === name) ?? null;
  }
  return null;
}

export function workspaceSkillsPrompt(skills: readonly ImportedSkillView[]): string {
  return skillIndexBlock({
    intro: "Workspace skills:",
    guidance: "These skills are available across your workspace or department. Before starting a task one of them covers, read its exact SKILL.md path above with your file tools and follow it.",
    more: (count) => `${count} more workspace skill${count === 1 ? "" : "s"} ${count === 1 ? "is" : "are"} available. Call skills_list if needed.`,
  }, skills);
}
