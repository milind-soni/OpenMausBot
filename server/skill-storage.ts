// Skill folders on disk: SKILL.md plus the files beside it, published as one immutable reviewed revision and never
// read through a symlink.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import { writeFileAtomic } from "./atomic.ts";
import { directoryEntryState, entryExistsWithoutFollowing } from "./skill-path.ts";
import { readNoFollow, SKILL_FOLDER_LIMITS, skillFilePathProblem } from "./skill-folder.ts";

export { directoryEntryState, entryExistsWithoutFollowing, type DirectoryEntryState } from "./skill-path.ts";

/** A skill's SKILL.md. */
export const STAGED_SKILL_FILE_MAX_BYTES = SKILL_FILE_MAX_BYTES;

/** One hash over every file beside SKILL.md (paths and bytes), or undefined when there are none. */
export function skillReferencesSha256(files: ReadonlyArray<{ path: string; content: string | Uint8Array }>): string | undefined {
  const references = files
    .filter((file) => file.path !== "SKILL.md")
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!references.length) return undefined;
  const hash = createHash("sha256");
  for (const file of references) {
    hash.update(`${file.path}\0${createHash("sha256").update(file.content).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

export function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)}KB`;
}

export const REFERENCES_ADVICE =
  "Keep SKILL.md to the core steps and move detail (long rule lists, examples, lookup tables) into files beside it " +
  "inside the skill folder — pass them as skill_manage files — then link each one from SKILL.md.";

const legacyReferencePath = (path: string): boolean => /^references\/[a-z0-9][a-z0-9-]{0,63}\.md$/.test(path);

/** Null when the directory holds anything review could not have produced. Legacy flat references only. */
export function readReferenceFiles(directory: string): Array<{ path: string; content: string }> | null {
  const references = join(directory, "references");
  if (directoryEntryState(references) !== "directory") return null;
  const names = readdirSync(references).sort();
  if (!names.length) return null;
  const files: Array<{ path: string; content: string }> = [];
  for (const name of names) {
    const path = `references/${name}`;
    if (!legacyReferencePath(path)) return null;
    const stat = lstatSync(join(references, name));
    if (!stat.isFile() || stat.size > SKILL_FOLDER_LIMITS.fileBytes) return null;
    const content = readNoFollow(join(references, name));
    if (content === null) return null;
    files.push({ path, content: content.toString("utf8") });
  }
  return files;
}

function listedSkillFiles(directory: string, paths: readonly string[]): Array<{ path: string; content: Buffer; executable: boolean }> | null {
  const files: Array<{ path: string; content: Buffer; executable: boolean }> = [];
  for (const path of [...paths].sort()) {
    if (path === "SKILL.md" || skillFilePathProblem(path)) return null;
    const parts = path.split("/");
    let at = directory;
    for (const part of parts.slice(0, -1)) {
      at = join(at, part);
      if (directoryEntryState(at) !== "directory") return null;
    }
    try {
      const full = join(directory, ...parts);
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.size > SKILL_FOLDER_LIMITS.fileBytes) return null;
      const content = readNoFollow(full);
      if (content === null) return null;
      files.push({ path, content, executable: (stat.mode & 0o100) !== 0 });
    } catch {
      return null;
    }
  }
  return files;
}

function supportFilesSha256(files: ReadonlyArray<{ path: string; content: Uint8Array; executable: boolean }>): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${createHash("sha256").update(file.content).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

function onlyExpectedEntries(directory: string, paths: readonly string[]): boolean {
  const expected = new Set(["SKILL.md", ...paths]);
  const directories = new Set<string>();
  for (const path of expected) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) directories.add(parts.slice(0, i).join("/"));
  }
  const walk = (folder: string, prefix: string, depth: number): boolean => {
    if (depth > SKILL_FOLDER_LIMITS.depth) return false;
    let names: string[];
    try {
      names = readdirSync(folder).sort();
    } catch {
      return false;
    }
    for (const name of names) {
      const path = prefix ? `${prefix}/${name}` : name;
      const full = join(folder, name);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        return false;
      }
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) {
        if (!directories.has(path) || !walk(full, path, depth + 1)) return false;
      } else if (!stat.isFile() || !expected.has(path)) {
        return false;
      }
    }
    return true;
  };
  return walk(directory, "", 1);
}

export function learnedSkillDirectoryMatches(
  directory: string,
  sha256: string,
  referencesSha256?: string,
  files?: readonly string[],
  filesSha256?: string,
  options: { strict?: boolean } = {},
): boolean {
  if (directoryEntryState(directory) !== "directory") return false;
  try {
    const file = join(directory, "SKILL.md");
    if (!lstatSync(file).isFile()) return false;
    const skillMd = readNoFollow(file);
    if (skillMd === null || createHash("sha256").update(skillMd).digest("hex") !== sha256) return false;
    if (filesSha256) {
      if (!files || (options.strict && !onlyExpectedEntries(directory, files))) return false;
      const support = listedSkillFiles(directory, files);
      return support !== null && supportFilesSha256(support) === filesSha256;
    }
    const entries = readdirSync(directory).sort();
    const expected = referencesSha256 ? ["SKILL.md", "references"] : ["SKILL.md"];
    if (entries.length !== expected.length || entries.some((entry, index) => entry !== expected[index])) return false;
    if (!referencesSha256) return true;
    const references = readReferenceFiles(directory);
    return references !== null && skillReferencesSha256(references) === referencesSha256;
  } catch {
    return false;
  }
}

function directoryIdentity(path: string): { dev: number; ino: number } | null {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() ? { dev: stat.dev, ino: stat.ino } : null;
  } catch {
    return null;
  }
}

function sameDirectoryIdentity(path: string, expected: { dev: number; ino: number }): boolean {
  const current = directoryIdentity(path);
  return current?.dev === expected.dev && current.ino === expected.ino;
}

/** The manifest selects this revision in a separate atomic write, so a crash never half-replaces a skill. */
export function publishReviewedRevision(
  dirs: { state: string; ensureSkillsRoot: () => string | null },
  stageId: string,
  files: Array<{ path: string; content: string | Uint8Array; executable?: boolean }>,
  sha256: string,
  referencesSha256: string | undefined,
  filesSha256?: string,
): string {
  // No agent-writable path is opened until the complete directory is published as one rename.
  const state = dirs.state;
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (directoryEntryState(state) !== "directory") {
    throw new Error("the protected skill state path is not a real directory");
  }
  const preparedRoot = join(state, "reviewed-revisions");
  const preparedRootState = directoryEntryState(preparedRoot);
  if (preparedRootState === "unsafe") {
    throw new Error("the protected revision path is not a real directory");
  }
  if (preparedRootState === "missing") mkdirSync(preparedRoot, { mode: 0o700 });
  const revision = createHash("sha256").update(stageId).digest("hex");
  const prepared = join(preparedRoot, revision);
  const supportPaths = files.filter((file) => file.path !== "SKILL.md").map((file) => file.path);
  if (!learnedSkillDirectoryMatches(prepared, sha256, referencesSha256, supportPaths, filesSha256, { strict: true })) {
    if (entryExistsWithoutFollowing(prepared)) {
      if (directoryEntryState(prepared) !== "directory") {
        throw new Error("the protected reviewed revision is not a real directory");
      }
      rmSync(prepared, { recursive: true, force: true });
    }
    const temporary = join(preparedRoot, `.prepare-${revision}-${randomUUID()}`);
    try {
      mkdirSync(temporary, { mode: 0o700 });
      for (const file of files) {
        const path = join(temporary, file.path);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileAtomic(path, file.content, { mode: file.executable ? 0o700 : 0o600 });
      }
      if (!learnedSkillDirectoryMatches(temporary, sha256, referencesSha256, supportPaths, filesSha256, { strict: true })) {
        throw new Error("the protected reviewed bytes do not match the approval card");
      }
      renameSync(temporary, prepared);
    } catch (error) {
      rmSync(temporary, { recursive: true, force: true });
      throw error;
    }
  }

  const root = dirs.ensureSkillsRoot();
  if (!root) throw new Error("the workspace skills path must be a real directory, not a symlink or file");
  const rootIdentity = directoryIdentity(root);
  if (!rootIdentity) throw new Error("the workspace skills path changed during update");
  const revisions = join(root, ".revisions");
  const revisionsState = directoryEntryState(revisions);
  if (revisionsState === "unsafe") throw new Error("the skill revisions path is not a real directory");
  if (revisionsState === "missing") mkdirSync(revisions, { mode: 0o700 });
  const revisionsIdentity = directoryIdentity(revisions);
  if (!revisionsIdentity) throw new Error("the skill revisions path could not be created safely");

  const target = join(revisions, revision);
  if (learnedSkillDirectoryMatches(target, sha256, referencesSha256, supportPaths, filesSha256, { strict: true })) {
    try {
      rmSync(prepared, { recursive: true, force: true });
    } catch {}
    return revision;
  }
  if (entryExistsWithoutFollowing(target)) {
    throw new Error("the reviewed revision path already exists with different content");
  }
  if (!sameDirectoryIdentity(root, rootIdentity) || !sameDirectoryIdentity(revisions, revisionsIdentity)) {
    throw new Error("the workspace skills path changed during update");
  }

  renameSync(prepared, target);
  if (
    !sameDirectoryIdentity(root, rootIdentity) ||
    !sameDirectoryIdentity(revisions, revisionsIdentity) ||
    !learnedSkillDirectoryMatches(target, sha256, referencesSha256, supportPaths, filesSha256, { strict: true })
  ) {
    throw new Error("the reviewed revision changed while it was being published");
  }
  return revision;
}
