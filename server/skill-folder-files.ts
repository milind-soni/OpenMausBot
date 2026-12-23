// Full skill-folder payloads crossing the staged-write boundary. Text stays readable; arbitrary bytes use base64.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  planSkillFolder,
  prepareSkillFolder,
  readNoFollow,
  SKILL_FOLDER_LIMITS,
  skillFilePathProblem,
  type PreparedSkillFolder,
  type SkillFolderFile,
} from "./skill-folder.ts";
import { SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import { skillReferencesSha256 } from "./skill-storage.ts";

export interface StagedSkillFile {
  path: string;
  content: string;
  encoding?: "base64";
  executable?: boolean;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function stagedSkillFileBytes(file: Pick<StagedSkillFile, "content" | "encoding">): Buffer {
  return file.encoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content, "utf8");
}

export function folderFiles(files: readonly StagedSkillFile[]): SkillFolderFile[] {
  return files.map((file) => ({
    path: file.path,
    content: stagedSkillFileBytes(file),
    executable: file.executable === true,
  }));
}

export function encodeSkillFile(file: { path: string; content: string | Uint8Array; executable?: boolean }): StagedSkillFile {
  const bytes = Buffer.from(file.content);
  let text: string | null = null;
  try {
    const decoded = utf8.decode(bytes);
    if (!decoded.includes("\u0000")) text = decoded;
  } catch {}
  return text === null
    ? { path: file.path, content: bytes.toString("base64"), encoding: "base64", ...(file.executable ? { executable: true } : {}) }
    : { path: file.path, content: text, ...(file.executable ? { executable: true } : {}) };
}

export function encodePreparedSkillFolder(prepared: PreparedSkillFolder): StagedSkillFile[] {
  return [
    { path: "SKILL.md", content: prepared.skillMd },
    ...prepared.files.map(encodeSkillFile),
  ];
}

/** One digest over the files beside SKILL.md, matching skillFolderDigest on disk. */
export function skillFolderSideSha256(files: readonly Pick<StagedSkillFile, "path" | "content" | "encoding" | "executable">[]): string | undefined {
  const side = files.filter((file) => file.path !== "SKILL.md")
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!side.length) return undefined;
  const hash = createHash("sha256");
  for (const file of side) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${createHash("sha256").update(stagedSkillFileBytes(file)).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

export function stagedSkillReferencesSha256(files: readonly StagedSkillFile[]): string | undefined {
  return skillReferencesSha256(files.map((file) => ({ path: file.path, content: stagedSkillFileBytes(file) })));
}

function skippedMessage(path: string, reason: string): string {
  if (reason === "large") return `${path} is larger than ${SKILL_FOLDER_LIMITS.fileBytes / 1024 / 1024}MiB`;
  if (reason === "full") return `a skill folder may have at most ${SKILL_FOLDER_LIMITS.files} files and ${SKILL_FOLDER_LIMITS.bytes / 1024 / 1024}MiB`;
  if (reason === "deep") return `${path} is deeper than ${SKILL_FOLDER_LIMITS.depth} path levels`;
  if (reason === "duplicate") return `${path} collides with another file path in the skill folder`;
  if (reason === "hidden") return `${path} may not be a hidden file or folder`;
  if (reason === "generated") return `${path} is inside a generated folder (__pycache__, node_modules, or venv)`;
  return `${path} has an invalid path inside a skill folder`;
}

export function stagedSkillFolderProblem(files: readonly StagedSkillFile[]): string | null {
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) return `${file.path} appears more than once in the skill folder`;
    seen.add(file.path);
    if (file.path !== "SKILL.md") {
      const problem = skillFilePathProblem(file.path);
      if (problem) return skippedMessage(file.path, problem);
    }
    const bytes = stagedSkillFileBytes(file).byteLength;
    if (file.path === "SKILL.md") {
      if (bytes > SKILL_FILE_MAX_BYTES) return `SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024}KB`;
    } else if (bytes > SKILL_FOLDER_LIMITS.fileBytes) {
      return skippedMessage(file.path, "large");
    }
  }
  const decoded = folderFiles(files);
  const plan = planSkillFolder(decoded.map((file) => ({
    ...file,
    kind: "file" as const,
    size: Buffer.byteLength(file.content),
  })));
  const skipped = plan.skipped[0];
  return skipped ? skippedMessage(skipped.path, skipped.reason) : null;
}

export interface PreparedSkillWrite {
  skillMd: string;
  parsed: PreparedSkillFolder["parsed"];
  files: StagedSkillFile[];
  warnings: string[];
  skippedFiles: string[];
}

export function prepareSkillWrite(files: readonly StagedSkillFile[]): PreparedSkillWrite | { error: string } {
  const skillMds = files.filter((file) => file.path === "SKILL.md");
  if (skillMds.length !== 1) return { error: "a skill folder must contain exactly one SKILL.md at its root" };
  if (files.some((file) => file.path !== "SKILL.md" && file.path.endsWith("SKILL.md"))) {
    return { error: "a skill folder may have SKILL.md only at its root" };
  }
  const problem = stagedSkillFolderProblem(files);
  if (problem) return { error: problem };
  const prepared = prepareSkillFolder(folderFiles(files));
  if ("error" in prepared) return prepared;
  if (prepared.skipped.length) {
    const first = prepared.skipped[0]!;
    return { error: skippedMessage(first.path, first.reason) };
  }
  const encoded = encodePreparedSkillFolder(prepared);
  const byPath = new Map(files.map((file) => [file.path, file] as const));
  return {
    skillMd: prepared.skillMd,
    parsed: prepared.parsed,
    files: encoded.map((file) => {
      const original = byPath.get(file.path);
      return original?.encoding === "base64" ? file : { ...file, ...(original?.executable ? { executable: true } : {}) };
    }),
    warnings: prepared.warnings,
    skippedFiles: prepared.skipped.map((file) => file.path),
  };
}

/** Every regular file under a skill folder, refusing links. `null` when anything non-regular or unsafe is present. */
export function listSkillFolderFiles(directory: string): string[] | null {
  const found: string[] = [];
  let bytes = 0;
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
        if (!walk(full, path, depth + 1)) return false;
        continue;
      }
      if (!stat.isFile()) return false;
      if (path === "SKILL.md") continue;
      if (skillFilePathProblem(path) || found.length >= SKILL_FOLDER_LIMITS.files - 1) return false;
      bytes += stat.size;
      if (stat.size > SKILL_FOLDER_LIMITS.fileBytes || bytes > SKILL_FOLDER_LIMITS.bytes) return false;
      found.push(path);
    }
    return true;
  };
  return walk(directory, "", 1) ? found.sort() : null;
}

export function readSkillFolderFiles(directory: string, paths: readonly string[]): StagedSkillFile[] | null {
  const all = ["SKILL.md", ...paths.filter((path) => path !== "SKILL.md").sort()];
  try {
    return all.map((path) => {
      if (skillFilePathProblem(path)) throw new Error("unsafe path");
      const full = join(directory, ...path.split("/"));
      let at = directory;
      for (const part of path.split("/").slice(0, -1)) {
        at = join(at, part);
        const parent = lstatSync(at);
        if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("unsafe parent");
      }
      const stat = lstatSync(full);
      if (!stat.isFile()) throw new Error("not a file");
      const content = readNoFollow(full);
      if (content === null) throw new Error("unsafe read");
      return encodeSkillFile({ path, content, executable: (stat.mode & 0o100) !== 0 });
    });
  } catch {
    return null;
  }
}
