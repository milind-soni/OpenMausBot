import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import type { SendTurnInput } from "../contracts.ts";
import { reportableServerVersion } from "../environment.ts";
import { SKILL_FOLDER_LIMITS, storedSkillFilePathProblem, unsafeStoredFileNameProblem } from "../skill-folder.ts";
import type { DirectoryEntryState } from "../skill-storage.ts";
import { ensureAntigravitySkillsDirectory } from "./antigravity-profile-paths.ts";

const PROMPT_FIELDS = ["text", "system", "systemStable", "systemVolatile", "recoveryText"] as const;
const STAGED_SOURCES_MAX = 500;
const READ_CHUNK_BYTES = 64 * 1024;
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

async function directoryEntryStateAsync(path: string): Promise<DirectoryEntryState> {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink() ? "directory" : "unsafe";
  } catch {
    return "missing";
  }
}

async function readFileNoFollowAsync(path: string, maxBytes: number): Promise<Buffer | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const remaining = info.size - total;
      const want = remaining > 0
        ? Math.min(remaining, READ_CHUNK_BYTES, maxBytes + 1 - total)
        : Math.min(total === info.size ? 1 : READ_CHUNK_BYTES, maxBytes + 1 - total);
      const chunk = Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(chunk, 0, want, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(bytesRead === want ? chunk : Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      try { await handle.close(); } catch {}
    }
  }
}

async function writeSkillFolderAsync(
  folder: string,
  skillMd: string | Uint8Array,
  files: ReadonlyArray<{ path: string; content: string | Uint8Array; executable?: boolean }>,
): Promise<void> {
  await mkdir(folder, { mode: 0o700 });
  // A directory default ACL can ignore the mode passed to writeFile and leave the owner-execute bit set.
  const skillMdPath = join(folder, "SKILL.md");
  await writeFile(skillMdPath, skillMd, { mode: 0o600, flag: "wx" });
  await chmod(skillMdPath, 0o600);
  for (const file of files) {
    const target = resolve(folder, file.path);
    // Security: refused here too, whatever the caller checked, so no path can leave the folder.
    if (storedSkillFilePathProblem(file.path) || relative(folder, target).split(/[\\/]/)[0] === "..") {
      throw new Error(`refusing to write ${JSON.stringify(file.path)} outside the skill folder`);
    }
    const parts = file.path.split("/");
    let at = folder;
    for (const part of parts.slice(0, -1)) {
      at = join(at, part);
      const state = await directoryEntryStateAsync(at);
      if (state === "missing") {
        await mkdir(at, { mode: 0o700 });
        if ((await directoryEntryStateAsync(at)) !== "directory") throw new Error(`${file.path} has no real folder to go in`);
      } else if (state !== "directory") {
        throw new Error(`${file.path} has no real folder to go in`);
      }
    }
    const mode = file.executable ? 0o700 : 0o600;
    await writeFile(target, file.content, { mode, flag: "wx" });
    await chmod(target, mode);
  }
}

async function stagedSkillDigestAsync(dir: string, paths: readonly string[]): Promise<string | null> {
  if ((await directoryEntryStateAsync(dir)) !== "directory") return null;
  const folders = new Set<string>();
  const files: Array<{ path: string; full: string; executable: boolean }> = [];
  for (const path of [...paths].sort()) {
    if (path.split("/").some((part) => unsafeStoredFileNameProblem(part) !== null) || path.startsWith("/") || path.includes("\\")) return null;
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = join(dir, ...parts.slice(0, depth));
      if (folders.has(folder)) continue;
      if ((await directoryEntryStateAsync(folder)) !== "directory") return null;
      folders.add(folder);
    }
    const full = join(dir, ...parts);
    let info;
    try {
      info = await lstat(full);
    } catch {
      return null;
    }
    if (!info.isFile()) return null;
    files.push({ path, full, executable: (info.mode & 0o100) !== 0 });
  }
  const hash = createHash("sha256");
  for (const file of files) {
    const bytes = await readFileNoFollowAsync(file.full, SKILL_FOLDER_LIMITS.fileBytes);
    if (bytes === null) return null;
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

async function stagedMismatch(target: string, files: readonly { path: string; executable: boolean }[], hash: string): Promise<StagingMismatch | null> {
  const paths = files.map(file => file.path);
  const expected = new Map(files.map(file => [file.path, file.executable]));
  const folders = new Set(paths.flatMap((path) => path.split("/").slice(0, -1).map((_, index) => path.split("/").slice(0, index + 1).join("/"))));
  let modeChanged = false;
  const visit = async (folder: string, prefix = ""): Promise<StagingMismatch | null> => {
    if ((await directoryEntryStateAsync(folder)) !== "directory") return "other or unreadable";
    for (const name of await readdir(folder)) {
      const path = prefix + name;
      const full = join(folder, name);
      const info = await lstat(full);
      if (name.startsWith(".")) continue;
      const problem = storedSkillFilePathProblem(path, info.isDirectory());
      if (problem === "hidden" || problem === "generated") continue;
      if (problem) return "extra entry";
      if (info.isDirectory()) {
        if (!folders.has(path)) return "extra entry";
        const mismatch = await visit(full, path + "/");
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
    const mismatch = await visit(target);
    if (mismatch) return mismatch;
    if (expected.size) return "missing entry";
    const actual = await stagedSkillDigestAsync(target, paths);
    if (actual === null) return "other or unreadable";
    if (actual === hash) return null;
    return modeChanged ? "owner execute bit" : "content";
  } catch {
    return "other or unreadable";
  }
}

/** A linked skill folder presents each skill through a junction or symlink; resolve only that root so links inside a skill still fail below. */
async function skillFolderRoot(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** Antigravity c57db0a9 permits GEMINI_HOME. Stage in its server-owned profile, never in a replaceable task directory,
 * in the folder the turn's runtime lets the agent read. */
export async function stageAntigravitySkills(turn: SendTurnInput, profile: string, nativeCli: boolean): Promise<SendTurnInput> {
  const result: SendTurnInput = { ...turn, skillFiles: [] };
  const stagedFiles: string[] = [];
  for (const file of new Set(turn.skillFiles ?? [])) {
    const quoted = JSON.stringify(file);
    if (!PROMPT_FIELDS.some((field) => result[field]?.includes(quoted))) continue;
    const source = dirname(file);
    const files: Array<{ path: string; content: Buffer; executable: boolean }> = [];
    let bytes = 0;
    const visit = async (folder: string, prefix = "") => {
      if ((await directoryEntryStateAsync(folder)) !== "directory") throw new Error("Antigravity skill folders must be real directories.");
      for (const name of (await readdir(folder)).sort()) {
        const path = prefix + name;
        const full = join(folder, name);
        const info = await lstat(full);
        if (storedSkillFilePathProblem(path, info.isDirectory())) continue;
        if (info.isDirectory()) { await visit(full, path + "/"); continue; }
        if (!info.isFile() || info.size > SKILL_FOLDER_LIMITS.fileBytes) throw new Error("Antigravity skill contains an unsafe file.");
        const content = await readFileNoFollowAsync(full, SKILL_FOLDER_LIMITS.fileBytes);
        if (!content) throw new Error("Antigravity skill file could not be read.");
        bytes += content.length;
        if (files.length >= SKILL_FOLDER_LIMITS.files || bytes > SKILL_FOLDER_LIMITS.bytes) throw new Error("Antigravity skill exceeds folder limits.");
        files.push({ path, content, executable: (info.mode & 0o100) !== 0 });
      }
    };
    await visit(await skillFolderRoot(source));
    const skillMd = files.find((entry) => entry.path === "SKILL.md");
    if (!skillMd) throw new Error("Antigravity skill has no SKILL.md.");
    skillMd.executable = false;
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const digest = createHash("sha256");
    for (const entry of files) digest.update(entry.path + "\0" + (entry.executable ? "x" : "-") + "\0" + createHash("sha256").update(entry.content).digest("hex") + "\n");
    const hash = digest.digest("hex");
    if ((await directoryEntryStateAsync(profile)) === "missing") await mkdir(profile, { recursive: true, mode: 0o700 });
    if ((await directoryEntryStateAsync(profile)) !== "directory") throw new Error("Antigravity profile must be a real directory.");
    // fs/promises realpath uses the native OS resolver (expanding Windows 8.3 names), matching resolveAcpClientPath.
    const root = await ensureAntigravitySkillsDirectory(await realpath(profile), nativeCli);
    const target = join(root, hash);
    const fresh = (await directoryEntryStateAsync(target)) === "missing";
    const verify = async () => {
      const mismatch = await stagedMismatch(target, files, hash);
      if (!mismatch) return;
      const version = reportableServerVersion()?.split(/[-+]/)[0] ?? "unknown";
      throw new Error(`Antigravity staged skill files changed. (${mismatch}, ${nativeCli ? "native" : "ACP"}, ${fresh ? "initial" : "reused"}, version ${version})`);
    };
    if (fresh) {
      const temporary = await mkdtemp(join(root, ".stage-"));
      try {
        const prepared = join(temporary, "skill");
        await writeSkillFolderAsync(prepared, skillMd.content, files.filter((entry) => entry !== skillMd));
        try { await rename(prepared, target); }
        catch {
          if ((await directoryEntryStateAsync(target)) !== "directory") throw new Error("Antigravity skill could not be staged.");
        }
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }
    await verify();
    stagedFiles.push(join(target, "SKILL.md"));
    rememberStagedSource(join(target, "SKILL.md"), file);
    for (const field of PROMPT_FIELDS) {
      if (result[field] !== undefined) result[field] = result[field]!.replaceAll(quoted, JSON.stringify(join(target, "SKILL.md")));
    }
  }
  result.skillFiles = stagedFiles;
  return result;
}
