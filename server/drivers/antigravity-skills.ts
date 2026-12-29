import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import type { SendTurnInput } from "../contracts.ts";
import { reportableServerVersion } from "../environment.ts";
import { readFileNoFollow } from "../imported-skills.ts";
import { SKILL_FOLDER_LIMITS, skillFolderDigest, storedSkillFilePathProblem, writeSkillFolder } from "../skill-folder.ts";
import { directoryEntryState } from "../skill-storage.ts";
import { ensureAntigravitySkillsDirectory } from "./antigravity-profile-paths.ts";

const PROMPT_FIELDS = ["text", "system", "systemStable", "systemVolatile", "recoveryText"] as const;
const STAGED_SOURCES_MAX = 500;
const stagedSources = new Map<string, string>();

export function stagedSkillSources(): ReadonlyMap<string, string> {
  return stagedSources;
}

function rememberStagedSource(staged: string, source: string): void {
  stagedSources.delete(staged);
  stagedSources.set(staged, source);
  if (stagedSources.size > STAGED_SOURCES_MAX) stagedSources.delete(stagedSources.keys().next().value!);
}

type StagingMismatch = "missing entry" | "extra entry" | "content" | "owner execute bit" | "other or unreadable";

function stagedMismatch(target: string, files: readonly { path: string; executable: boolean }[], hash: string): StagingMismatch | null {
  const paths = files.map(file => file.path);
  const expected = new Map(files.map(file => [file.path, file.executable]));
  const folders = new Set(paths.flatMap((path) => path.split("/").slice(0, -1).map((_, index) => path.split("/").slice(0, index + 1).join("/"))));
  let modeChanged = false;
  const visit = (folder: string, prefix = ""): StagingMismatch | null => {
    if (directoryEntryState(folder) !== "directory") return "other or unreadable";
    for (const name of readdirSync(folder)) {
      const path = prefix + name;
      const full = join(folder, name);
      const info = lstatSync(full);
      if (name.startsWith(".")) continue;
      const problem = storedSkillFilePathProblem(path, info.isDirectory());
      if (problem === "hidden" || problem === "generated") continue;
      if (problem) return "extra entry";
      if (info.isDirectory()) {
        if (!folders.has(path)) return "extra entry";
        const mismatch = visit(full, path + "/");
        if (mismatch) return mismatch;
      } else {
        if (!info.isFile()) return "other or unreadable";
        if (!expected.has(path)) return "extra entry";
        if (expected.get(path) !== Boolean(info.mode & 0o100)) modeChanged = true;
        expected.delete(path);
      }
    }
    return null;
  };
  try {
    const mismatch = visit(target);
    if (mismatch) return mismatch;
    if (expected.size) return "missing entry";
    const actual = skillFolderDigest(target, paths, { remember: false });
    if (actual === null) return "other or unreadable";
    if (actual === hash) return null;
    return modeChanged ? "owner execute bit" : "content";
  } catch {
    return "other or unreadable";
  }
}

/** A linked skill folder presents each skill through a junction or symlink; resolve only that root so links inside a skill still fail below. */
function skillFolderRoot(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Antigravity c57db0a9 permits GEMINI_HOME. Stage in its server-owned profile, never in a replaceable task directory,
 * in the folder the turn's runtime lets the agent read. */
export function stageAntigravitySkills(turn: SendTurnInput, profile: string, nativeCli: boolean): SendTurnInput {
  const result: SendTurnInput = { ...turn, skillFiles: [] };
  const stagedFiles: string[] = [];
  for (const file of new Set(turn.skillFiles ?? [])) {
    const quoted = JSON.stringify(file);
    if (!PROMPT_FIELDS.some((field) => result[field]?.includes(quoted))) continue;
    const source = dirname(file);
    const files: Array<{ path: string; content: Buffer; executable: boolean }> = [];
    let bytes = 0;
    const visit = (folder: string, prefix = "") => {
      if (directoryEntryState(folder) !== "directory") throw new Error("Antigravity skill folders must be real directories.");
      for (const name of readdirSync(folder).sort()) {
        const path = prefix + name;
        const full = join(folder, name);
        const info = lstatSync(full);
        if (storedSkillFilePathProblem(path, info.isDirectory())) continue;
        if (info.isDirectory()) { visit(full, path + "/"); continue; }
        if (!info.isFile() || info.size > SKILL_FOLDER_LIMITS.fileBytes) throw new Error("Antigravity skill contains an unsafe file.");
        const content = readFileNoFollow(full, SKILL_FOLDER_LIMITS.fileBytes);
        if (!content) throw new Error("Antigravity skill file could not be read.");
        bytes += content.length;
        if (files.length >= SKILL_FOLDER_LIMITS.files || bytes > SKILL_FOLDER_LIMITS.bytes) throw new Error("Antigravity skill exceeds folder limits.");
        files.push({ path, content, executable: (info.mode & 0o100) !== 0 });
      }
    };
    visit(skillFolderRoot(source));
    const skillMd = files.find((entry) => entry.path === "SKILL.md");
    if (!skillMd) throw new Error("Antigravity skill has no SKILL.md.");
    skillMd.executable = false;
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const digest = createHash("sha256");
    for (const entry of files) digest.update(entry.path + "\0" + (entry.executable ? "x" : "-") + "\0" + createHash("sha256").update(entry.content).digest("hex") + "\n");
    const hash = digest.digest("hex");
    if (directoryEntryState(profile) === "missing") mkdirSync(profile, { recursive: true, mode: 0o700 });
    if (directoryEntryState(profile) !== "directory") throw new Error("Antigravity profile must be a real directory.");
    // The native form, as resolveAcpClientPath reads it: on Windows the JS form keeps 8.3 names (C:\Users\RUNNER~1).
    const root = ensureAntigravitySkillsDirectory(realpathSync.native(profile), nativeCli);
    const target = join(root, hash);
    const fresh = directoryEntryState(target) === "missing";
    const verify = () => {
      const mismatch = stagedMismatch(target, files, hash);
      if (!mismatch) return;
      const version = reportableServerVersion()?.split(/[-+]/)[0] ?? "unknown";
      throw new Error(`Antigravity staged skill files changed. (${mismatch}, ${nativeCli ? "native" : "ACP"}, ${fresh ? "initial" : "reused"}, version ${version})`);
    };
    if (fresh) {
      const temporary = mkdtempSync(join(root, ".stage-"));
      try {
        const prepared = join(temporary, "skill");
        writeSkillFolder(prepared, skillMd.content, files.filter((entry) => entry !== skillMd));
        try { renameSync(prepared, target); }
        catch {
          if (directoryEntryState(target) !== "directory") throw new Error("Antigravity skill could not be staged.");
          verify();
        }
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
    }
    verify();
    stagedFiles.push(join(target, "SKILL.md"));
    rememberStagedSource(join(target, "SKILL.md"), file);
    for (const field of PROMPT_FIELDS) {
      if (result[field] !== undefined) result[field] = result[field]!.replaceAll(quoted, JSON.stringify(join(target, "SKILL.md")));
    }
  }
  result.skillFiles = stagedFiles;
  return result;
}
