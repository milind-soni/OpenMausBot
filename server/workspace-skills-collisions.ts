// Import collision detection and resolution for workspace skills: lets Skill Finder ask whether to merge scope,
// replace files in place, or keep a renamed copy instead of silently creating -2/-3 clones.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  ALL_BOTS_SCOPE,
  normalizeSkillScope,
  type SkillCollisionPolicy,
  type SkillImportConflict,
  type SkillScope,
  type SkillSourceKind,
  type WorkspaceSkillItem,
} from "../shared/workspace-skills.ts";
import { DATA_DIR } from "./config.ts";
import {
  prepareSkillFolder,
  readNoFollow,
  skillFolderDigest,
  writeSkillFolder,
  type PreparedSkillFolder,
  type SkillFolderFile,
} from "./skill-folder.ts";
import { directoryEntryState, entryExistsWithoutFollowing } from "./skill-storage.ts";
import {
  installWorkspaceSkillFolder,
  readWorkspaceIndex,
  workspaceItemFromEntry,
  workspaceSkillDir,
  workspaceSkillsRoot,
  writeWorkspaceIndex,
  type WorkspaceEntry,
} from "./workspace-skills.ts";

export interface IncomingWorkspaceSkillBundle {
  files: readonly SkillFolderFile[];
  source: string;
  sourceKind: SkillSourceKind;
  plugin?: { name: string; version?: string };
  label?: string;
}

export type ImportWorkspaceSkillBundlesResult =
  | { ok: true; skills: WorkspaceSkillItem[]; errors: string[] }
  | { ok: false; status: 409; error: string; conflicts: SkillImportConflict[] }
  | { ok: false; status: 422; error: string };

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function memorySideFilesDigest(files: readonly PreparedSkillFolder["files"][number][]): string | undefined {
  if (!files.length) return undefined;
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${sha256Hex(file.content)}\n`);
  }
  return hash.digest("hex");
}

/** Platform-independent byte-for-byte check against the stored workspace folder (avoids Windows 0o100 mode-bit drift). */
function sideFilesMatchStored(dir: string, incoming: readonly PreparedSkillFolder["files"][number][]): boolean {
  const directories = new Map<string, Set<string>>([["", new Set(["SKILL.md"])]]);
  for (const file of incoming) {
    const parts = file.path.split("/");
    for (let depth = 0; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth).join("/");
      if (!directories.has(folder)) directories.set(folder, new Set());
      directories.get(folder)!.add(parts[depth]!);
    }
  }
  try {
    for (const [path, expected] of directories) {
      const full = join(dir, path);
      if (directoryEntryState(full) !== "directory") return false;
      const names = readdirSync(full);
      if (names.length !== expected.size || names.some(name => !expected.has(name))) return false;
    }
  } catch {
    return false;
  }
  for (const file of incoming) {
    const parts = file.path.split("/");
    const full = join(dir, ...parts);
    const storedBytes = readNoFollow(full);
    if (storedBytes === null || !storedBytes.equals(file.content)) return false;
    if (process.platform !== "win32") {
      try {
        const execBit = (lstatSync(full).mode & 0o100) !== 0;
        if (execBit !== file.executable) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

export function mergeSkillScopes(existing: SkillScope, incoming?: Partial<SkillScope>): SkillScope {
  const a = normalizeSkillScope(existing);
  if (!incoming) return a;
  const b = normalizeSkillScope(incoming);
  if (a.allBots || b.allBots) return { ...ALL_BOTS_SCOPE };
  return normalizeSkillScope({
    allBots: false,
    departments: [...a.departments, ...b.departments],
    bots: [...a.bots, ...b.bots],
    devices: [...(a.devices ?? []), ...(b.devices ?? [])],
  });
}

function nextBotOffAfterMerge(existingBotOff: readonly string[], incoming?: Partial<SkillScope>): string[] {
  if (!incoming?.bots?.length) return [...existingBotOff];
  const explicitlyAdded = new Set(incoming.bots.map((id) => id.trim()).filter(Boolean));
  return existingBotOff.filter((id) => !explicitlyAdded.has(id));
}

export function detectWorkspaceSkillConflicts(
  preparedBundles: readonly PreparedSkillFolder[],
  dataDir: string = DATA_DIR,
): SkillImportConflict[] {
  const index = readWorkspaceIndex(dataDir);
  const seen = new Set<string>();
  const conflicts: SkillImportConflict[] = [];
  for (const prepared of preparedBundles) {
    const name = prepared.parsed.name;
    if (seen.has(name)) continue;
    const existing = Object.hasOwn(index, name) ? index[name] : undefined;
    if (!existing) continue;
    seen.add(name);
    const incomingSha256 = sha256Hex(prepared.skillMd);
    const incomingFilesSha256 = memorySideFilesDigest(prepared.files);
    const dir = workspaceSkillDir(name, dataDir);
    const storedSkillMd = directoryEntryState(dir) === "directory" ? readNoFollow(join(dir, "SKILL.md")) : null;
    const storedSha256 = storedSkillMd === null ? undefined : sha256Hex(storedSkillMd);
    const identical = storedSha256 === incomingSha256 && sideFilesMatchStored(dir, prepared.files);
    conflicts.push({
      name,
      existingSha256: storedSha256 ?? existing.sha256,
      ...(existing.filesSha256 ? { existingFilesSha256: existing.filesSha256 } : {}),
      ...(existing.version ? { existingVersion: existing.version } : {}),
      incomingSha256,
      ...(incomingFilesSha256 ? { incomingFilesSha256 } : {}),
      ...(prepared.parsed.version ? { incomingVersion: prepared.parsed.version } : {}),
      identical,
      existingScope: normalizeSkillScope(existing.scope),
    });
  }
  return conflicts;
}

export function mergeWorkspaceSkillScope(
  name: string,
  extraScope: Partial<SkillScope>,
  dataDir: string = DATA_DIR,
): WorkspaceSkillItem | { error: string } {
  const index = readWorkspaceIndex(dataDir);
  const entry = Object.hasOwn(index, name) ? index[name] : undefined;
  if (!entry) return { error: `No workspace skill named "${name}".` };
  entry.scope = mergeSkillScopes(normalizeSkillScope(entry.scope), extraScope);
  entry.botOff = nextBotOffAfterMerge(entry.botOff, extraScope);
  index[name] = entry;
  writeWorkspaceIndex(index, dataDir);
  return workspaceItemFromEntry(entry, dataDir);
}

export function updateWorkspaceSkillFolder(
  name: string,
  input: {
    prepared: PreparedSkillFolder;
    source: string;
    sourceKind: SkillSourceKind;
    mergeScope?: Partial<SkillScope>;
    plugin?: { name: string; version?: string };
    dataDir?: string;
  },
): WorkspaceSkillItem | { error: string } {
  const dataDir = input.dataDir ?? DATA_DIR;
  const index = readWorkspaceIndex(dataDir);
  const existing = Object.hasOwn(index, name) ? index[name] : undefined;
  if (!existing) return { error: `No workspace skill named "${name}".` };

  const { prepared } = input;
  const dir = workspaceSkillDir(name, dataDir);
  const skillsDir = join(workspaceSkillsRoot(dataDir), "skills");
  const staged = join(skillsDir, `.stage-${name}-${randomUUID()}`);
  const backup = join(skillsDir, `.replace-${name}-${randomUUID()}`);
  let backedUp = false;
  let installed = false;

  try {
    mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
    writeSkillFolder(staged, prepared.skillMd, prepared.files);
    const filesSha256 = prepared.files.length
      ? skillFolderDigest(staged, prepared.files.map((f) => f.path), { remember: false }) ?? undefined
      : undefined;

    if (entryExistsWithoutFollowing(dir)) {
      renameSync(dir, backup);
      backedUp = true;
    }
    renameSync(staged, dir);
    installed = true;

    const nextEntry: WorkspaceEntry = {
      name,
      description: prepared.parsed.description,
      ...(prepared.parsed.version ? { version: prepared.parsed.version } : {}),
      source: input.source,
      sourceKind: input.sourceKind,
      sha256: sha256Hex(prepared.skillMd),
      files: prepared.files.map((f) => f.path),
      ...(filesSha256 ? { filesSha256 } : {}),
      importedAt: new Date().toISOString(),
      // Never auto-enable a skill that introduces scan warnings, and keep a manually disabled skill off.
      enabled: existing.enabled && prepared.warnings.length === 0,
      scope: mergeSkillScopes(normalizeSkillScope(existing.scope), input.mergeScope),
      botOff: nextBotOffAfterMerge(existing.botOff, input.mergeScope),
      ...(input.plugin ? { plugin: input.plugin } : {}),
      warnings: prepared.warnings,
    };
    const item = workspaceItemFromEntry(nextEntry, dataDir);
    index[name] = nextEntry;
    writeWorkspaceIndex(index, dataDir);
    if (backedUp) {
      try { rmSync(backup, { recursive: true, force: true }); }
      catch { console.warn("Could not remove the previous skill folder after updating", name); }
    }
    return item;
  } catch (error) {
    try {
      if (installed) renameSync(dir, staged);
      if (backedUp) renameSync(backup, dir);
      rmSync(staged, { recursive: true, force: true });
    } catch {
      return { error: "Could not finish restoring the previous skill folder. Check the workspace before retrying." };
    }
    return { error: `Could not update skill: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function importWorkspaceSkillBundles(input: {
  bundles: readonly IncomingWorkspaceSkillBundle[];
  scope?: Partial<SkillScope>;
  onCollision?: SkillCollisionPolicy;
  noneMessage: string;
  dataDir?: string;
}): ImportWorkspaceSkillBundlesResult {
  const dataDir = input.dataDir ?? DATA_DIR;
  const policy: SkillCollisionPolicy = input.onCollision ?? "rename";
  const preparedItems: Array<{ bundle: IncomingWorkspaceSkillBundle; prepared: PreparedSkillFolder }> = [];
  const errors: string[] = [];

  for (const bundle of input.bundles) {
    const prepared = prepareSkillFolder(bundle.files);
    if ("error" in prepared) errors.push(bundle.label ? `${bundle.label}: ${prepared.error}` : prepared.error);
    else preparedItems.push({ bundle, prepared });
  }
  if (!preparedItems.length) {
    return { ok: false, status: 422, error: errors.join("; ") || input.noneMessage };
  }

  if (policy === "update" || policy === "merge-scope" || policy === "ask") {
    const names = preparedItems.map(({ prepared }) => prepared.parsed.name.toLowerCase());
    if (new Set(names).size !== names.length) return { ok: false, status: 422, error: "Import one version of each skill at a time." };
  }
  if (policy === "ask") {
    const conflicts = detectWorkspaceSkillConflicts(preparedItems.map((item) => item.prepared), dataDir);
    if (conflicts.length > 0) {
      return { ok: false, status: 409, error: "A skill with this name already exists.", conflicts };
    }
  }

  const installed: WorkspaceSkillItem[] = [];
  for (const { bundle, prepared } of preparedItems) {
    const name = prepared.parsed.name;
    const exists = Object.hasOwn(readWorkspaceIndex(dataDir), name);
    let result: WorkspaceSkillItem | { error: string };
    if (exists && policy === "merge-scope") {
      result = mergeWorkspaceSkillScope(name, input.scope ?? ALL_BOTS_SCOPE, dataDir);
    } else if (exists && policy === "update") {
      result = updateWorkspaceSkillFolder(name, {
        prepared,
        source: bundle.source,
        sourceKind: bundle.sourceKind,
        mergeScope: input.scope,
        plugin: bundle.plugin,
        dataDir,
      });
    } else {
      result = installWorkspaceSkillFolder({
        source: bundle.source,
        sourceKind: bundle.sourceKind,
        files: bundle.files,
        scope: input.scope,
        autoEnableClean: true,
        renameOnCollision: policy === "rename",
        plugin: bundle.plugin,
        dataDir,
      });
    }
    if ("error" in result) errors.push(bundle.label ? `${bundle.label}: ${result.error}` : result.error);
    else installed.push(result);
  }

  if (!installed.length) {
    return { ok: false, status: 422, error: errors.join("; ") || input.noneMessage };
  }
  return { ok: true, skills: installed, errors };
}
