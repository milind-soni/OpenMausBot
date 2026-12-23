// Immutable snapshots and full-folder application for user, workspace and shared-library skills.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { folderFiles, stagedSkillFileBytes, type StagedSkillFile } from "./skill-folder-files.ts";
import {
  installLibrarySkill, readSkillLibraryIndex, retireLibrarySkill, setLibrarySkillDepartments,
  setLibrarySkillEveryBot, setLibrarySkillReviewState, skillsLibraryRoot, type SkillLibraryEntry,
} from "./skill-library.ts";
import { readDepartmentSkills } from "./department-skills.ts";
import { applyStagedSkillWrite, readManifest, readSkillFile, readSkillReferences, removeSkill, setSkillEnabled, stageSkillWrite } from "./skills.ts";
import {
  deleteWorkspaceSkill, installWorkspaceSkillFolder, readWorkspaceIndex, updateWorkspaceSkill, workspaceSkillDir,
} from "./workspace-skills.ts";
import { normalizeSkillScope, type SkillScope, type SkillSourceKind, type WorkspaceSkillItem } from "../shared/workspace-skills.ts";
import { listSkillFolderFiles, readSkillFolderFiles } from "./skill-folder-files.ts";
export { catalogSnapshotDigest, catalogTargetKey, listCatalogRevisions, previousCatalogSnapshot, readCatalogRevision, recordCatalogRevision, type CatalogRevision } from "./skill-revision-store.ts";

export type CatalogKind = "bot" | "library" | "workspace";

export interface CatalogLibraryState {
  everyBot: boolean;
  departments: string[];
  assignments: string[];
  reviewState: SkillLibraryEntry["reviewState"];
  tags?: string[];
  license?: string;
  compatibility?: string;
  skippedFiles: string[];
  package?: SkillLibraryEntry["package"];
  github?: SkillLibraryEntry["github"];
}

export interface CatalogWorkspaceState {
  sourceKind: SkillSourceKind;
  botOff: string[];
  plugin?: WorkspaceSkillItem["plugin"];
}

export interface CatalogSnapshot {
  files: StagedSkillFile[];
  source: string;
  description: string;
  warnings: string[];
  enabled: boolean;
  scope?: SkillScope;
  library?: CatalogLibraryState;
  workspace?: CatalogWorkspaceState;
}

export interface CatalogTarget {
  kind: CatalogKind;
  name: string;
  dataDir: string;
  botId?: string;
}

export interface CatalogBots {
  ids(): string[];
  assigned(botId: string): string[];
  patchAssigned(botId: string, assigned: string[]): void;
}

function hashFor(files: readonly StagedSkillFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${createHash("sha256").update(stagedSkillFileBytes(file)).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

function libraryRoot(target: CatalogTarget): string {
  return skillsLibraryRoot(target.dataDir);
}

function workspaceSidePaths(directory: string, listed: readonly string[] | undefined): string[] | null {
  if (listed?.length) return listed.filter((path) => path !== "SKILL.md");
  return listSkillFolderFiles(directory)?.filter((path) => path !== "SKILL.md") ?? null;
}

export function readBotCatalogSnapshot(botId: string, name: string): CatalogSnapshot | null {
  const entry = readManifest(botId)[name];
  if (!entry) return null;
  const skillMd = readSkillFile(botId, name);
  const side = readSkillReferences(botId, name);
  if (skillMd === null || side === null) return null;
  return {
    files: [{ path: "SKILL.md", content: skillMd }, ...side],
    source: entry.source,
    description: entry.description,
    warnings: entry.warnings,
    enabled: entry.enabled,
  };
}

export function readWorkspaceCatalogSnapshot(name: string, dataDir: string): CatalogSnapshot | null {
  const entry = readWorkspaceIndex(dataDir)[name];
  if (!entry) return null;
  const directory = workspaceSkillDir(name, dataDir);
  const side = workspaceSidePaths(directory, entry.files);
  if (!side) return null;
  const files = readSkillFolderFiles(directory, side);
  if (!files) return null;
  return {
    files,
    source: entry.source,
    description: entry.description,
    warnings: entry.warnings,
    enabled: entry.enabled,
    scope: normalizeSkillScope(entry.scope),
    workspace: {
      sourceKind: entry.sourceKind,
      botOff: [...entry.botOff],
      ...(entry.plugin ? { plugin: { ...entry.plugin } } : {}),
    },
  };
}

export function readLibraryCatalogSnapshot(name: string, dataDir: string, bots: CatalogBots): CatalogSnapshot | null {
  const root = skillsLibraryRoot(dataDir);
  const entry = readSkillLibraryIndex(root)[name];
  if (!entry) return null;
  const directory = join(root, "skills", name);
  const side = workspaceSidePaths(directory, entry.files);
  if (!side) return null;
  const files = readSkillFolderFiles(directory, side);
  if (!files) return null;
  const departments = readDepartmentSkills(root).withSkill(name);
  const assignments = bots.ids().filter((botId) => bots.assigned(botId).includes(name));
  return {
    files,
    source: entry.source,
    description: entry.description,
    warnings: entry.warnings,
    enabled: entry.reviewState === "approved",
    scope: normalizeSkillScope({ allBots: entry.everyBot === true, departments, bots: assignments }),
    library: {
      everyBot: entry.everyBot === true,
      departments,
      assignments,
      reviewState: entry.reviewState,
      ...(entry.tags ? { tags: [...entry.tags] } : {}),
      ...(entry.license ? { license: entry.license } : {}),
      ...(entry.compatibility ? { compatibility: entry.compatibility } : {}),
      skippedFiles: [...entry.skippedFiles],
      ...(entry.package ? { package: { ...entry.package } } : {}),
      ...(entry.github ? { github: { ...entry.github } } : {}),
    },
  };
}

export function readCatalogSnapshotFor(target: CatalogTarget, bots: CatalogBots): CatalogSnapshot | null {
  if (target.kind === "bot") return readBotCatalogSnapshot(target.botId ?? "", target.name);
  if (target.kind === "workspace") return readWorkspaceCatalogSnapshot(target.name, target.dataDir);
  return readLibraryCatalogSnapshot(target.name, target.dataDir, bots);
}

export function catalogSnapshotFiles(snapshot: CatalogSnapshot): StagedSkillFile[] {
  return snapshot.files;
}

export function changeWorkspaceFolder(
  target: CatalogTarget,
  snapshot: CatalogSnapshot,
): { snapshot: CatalogSnapshot } | { error: string } {
  const existing = readWorkspaceCatalogSnapshot(target.name, target.dataDir);
  const currentEntry = readWorkspaceIndex(target.dataDir)[target.name];
  if (!existing || !currentEntry) {
    const files = folderFiles(snapshot.files);
    const skillMd = snapshot.files.find((file) => file.path === "SKILL.md");
    if (!skillMd || skillMd.encoding === "base64") return { error: "SKILL.md must be UTF-8 text" };
    const installed = installWorkspaceSkillFolder({
      source: snapshot.source,
      sourceKind: snapshot.workspace?.sourceKind ?? "local",
      files,
      scope: snapshot.scope ?? normalizeSkillScope(undefined),
      autoEnableClean: false,
      dataDir: target.dataDir,
      ...(snapshot.workspace?.plugin ? { plugin: snapshot.workspace.plugin } : {}),
    });
    if ("error" in installed) return installed;
    const updated = updateWorkspaceSkill(target.name, {
      ...(snapshot.scope ? { scope: snapshot.scope } : {}),
      enabled: snapshot.enabled,
    }, target.dataDir);
    if ("error" in updated) return updated;
    for (const botId of snapshot.workspace?.botOff ?? []) {
      updateWorkspaceSkill(target.name, { botToggle: { botId, enabled: false } }, target.dataDir);
    }
    return { snapshot };
  }
  if (hashFor(existing.files) === hashFor(snapshot.files)) {
    const updated = updateWorkspaceSkill(target.name, {
      ...(snapshot.scope ? { scope: snapshot.scope } : {}),
      enabled: snapshot.enabled,
    }, target.dataDir);
    if ("error" in updated) return updated;
    for (const botId of snapshot.workspace?.botOff ?? []) {
      updateWorkspaceSkill(target.name, { botToggle: { botId, enabled: false } }, target.dataDir);
    }
    return { snapshot };
  }
  deleteWorkspaceSkill(target.name, target.dataDir);
  const files = folderFiles(snapshot.files);
  const installed = installWorkspaceSkillFolder({
    source: snapshot.source,
    sourceKind: snapshot.workspace?.sourceKind ?? currentEntry.sourceKind,
    files,
    scope: snapshot.scope ?? normalizeSkillScope(currentEntry.scope),
    autoEnableClean: false,
    dataDir: target.dataDir,
    ...(snapshot.workspace?.plugin ? { plugin: snapshot.workspace.plugin } : {}),
  });
  if ("error" in installed) {
    changeWorkspaceFolder(target, existing);
    return installed;
  }
  const updated = updateWorkspaceSkill(target.name, {
    ...(snapshot.scope ? { scope: snapshot.scope } : {}),
    enabled: snapshot.enabled,
  }, target.dataDir);
  if ("error" in updated) return updated;
  for (const botId of snapshot.workspace?.botOff ?? []) {
    updateWorkspaceSkill(target.name, { botToggle: { botId, enabled: false } }, target.dataDir);
  }
  return { snapshot: snapshot };
}

export function changeLibraryFolder(
  target: CatalogTarget,
  snapshot: CatalogSnapshot,
  bots: CatalogBots,
): { snapshot: CatalogSnapshot } | { error: string } {
  const root = libraryRoot(target);
  const index = readSkillLibraryIndex(root);
  const existing = index[target.name];
  const current = readLibraryCatalogSnapshot(target.name, target.dataDir, bots);
  if (existing && current && hashFor(current.files) === hashFor(snapshot.files)) {
    const state = snapshot.library;
    if (state) {
      const reviewed = setLibrarySkillReviewState(target.name, state.reviewState, root);
      if ("error" in reviewed) return reviewed;
      setLibrarySkillEveryBot(target.name, state.everyBot, root);
      setLibrarySkillDepartments(target.name, state.departments, root);
      const assignments = new Set(state.assignments);
      for (const botId of bots.ids()) {
        const assigned = bots.assigned(botId);
        const should = assignments.has(botId);
        if (assigned.includes(target.name) === should) continue;
        bots.patchAssigned(botId, should ? [...assigned, target.name].sort() : assigned.filter((name) => name !== target.name));
      }
    }
    return { snapshot };
  }
  if (existing) {
    const retired = retireLibrarySkill(target.name, existing.sha256, root);
    if ("error" in retired) return retired;
    if ("stale" in retired) return { error: `library skill "${target.name}" changed while it was being updated; try again` };
  }
  const files = folderFiles(snapshot.files);
  const skillMd = snapshot.files.find((file) => file.path === "SKILL.md");
  if (!skillMd || skillMd.encoding === "base64") return { error: "SKILL.md must be UTF-8 text" };
  const side = files.filter((file) => file.path !== "SKILL.md");
  const state = snapshot.library;
  const installed = installLibrarySkill({
    name: target.name,
    description: snapshot.description,
    instructions: skillMd.content,
    source: snapshot.source,
    reviewState: state?.reviewState ?? (snapshot.enabled ? "approved" : "disabled"),
    ...(state?.tags ? { tags: state.tags } : {}),
    ...(state?.license ? { license: state.license } : {}),
    ...(state?.compatibility ? { compatibility: state.compatibility } : {}),
    warnings: snapshot.warnings,
    ...(state?.skippedFiles ? { skippedFiles: state.skippedFiles } : {}),
    ...(state?.package ? { package: state.package } : {}),
    ...(state?.github ? { github: state.github } : {}),
    ...(side.length ? { files: side } : {}),
    root,
  });
  if ("error" in installed) {
    if (current) changeLibraryFolder(target, current, bots);
    return installed;
  }
  if (state) setLibrarySkillEveryBot(target.name, state.everyBot, root);
  setLibrarySkillDepartments(target.name, state?.departments ?? [], root);
  const assignments = new Set(state?.assignments ?? []);
  for (const botId of bots.ids()) {
    const current = bots.assigned(botId);
    const should = assignments.has(botId);
    if (current.includes(target.name) === should) continue;
    bots.patchAssigned(botId, should ? [...current, target.name].sort() : current.filter((name) => name !== target.name));
  }
  return { snapshot };
}

export function applyCatalogSnapshot(
  target: CatalogTarget,
  snapshot: CatalogSnapshot | null,
  bots: CatalogBots,
): { ok: true } | { error: string } {
  if (target.kind === "bot") {
    const botId = target.botId ?? "";
    const current = readBotCatalogSnapshot(botId, target.name);
    if (!snapshot) {
      if (!current) return { ok: true };
      const removed = removeSkill(botId, target.name);
      return "error" in removed ? removed : { ok: true };
    }
    if (!current) {
      const staged = stageSkillWrite(botId, { action: "create", files: snapshot.files, source: snapshot.source });
      if ("error" in staged) return staged;
      const applied = applyStagedSkillWrite(botId, staged.id, {
        expectedSha256: staged.sha256,
        expectedReferencesSha256: staged.referencesSha256 ?? null,
        expectedFilesSha256: staged.filesSha256 ?? null,
      });
      if ("error" in applied) return applied;
      if (!snapshot.enabled) {
        const off = setSkillEnabled(botId, staged.name, false);
        if ("error" in off) return off;
      }
      return { ok: true };
    }
    const staged = stageSkillWrite(botId, {
      action: "update",
      targetName: target.name,
      files: snapshot.files,
      source: snapshot.source,
      keepReferences: false,
    });
    if ("error" in staged) return staged;
    const applied = applyStagedSkillWrite(botId, staged.id, {
      expectedSha256: staged.sha256,
      expectedReferencesSha256: staged.referencesSha256 ?? null,
      expectedFilesSha256: staged.filesSha256 ?? null,
    });
    if ("error" in applied) return applied;
    const enabled = setSkillEnabled(botId, staged.name, snapshot.enabled);
    return "error" in enabled ? enabled : { ok: true };
  }
  if (target.kind === "workspace") {
    if (!snapshot) {
      const removed = deleteWorkspaceSkill(target.name, target.dataDir);
      return "error" in removed && removed.error !== `No workspace skill named "${target.name}".` ? removed : { ok: true };
    }
    const changed = changeWorkspaceFolder(target, snapshot);
    return "error" in changed ? changed : { ok: true };
  }
  if (!snapshot) {
    const root = libraryRoot(target);
    const entry = readSkillLibraryIndex(root)[target.name];
    if (!entry) return { ok: true };
    const retired = retireLibrarySkill(target.name, entry.sha256, root);
    return "error" in retired ? retired : "stale" in retired ? { error: `library skill "${target.name}" changed; try again` } : { ok: true };
  }
  const changed = changeLibraryFolder(target, snapshot, bots);
  return "error" in changed ? changed : { ok: true };
}

