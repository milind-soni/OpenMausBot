import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import { DESCRIPTION_MAX, isSkillName, readSkillFrontmatter, SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import type { ComputerSkillLocation, SkillSourceKind, WorkspaceSkillItem } from "../shared/workspace-skills.ts";
import { readFileNoFollow } from "./imported-skills.ts";
import { setupPaths, secretName } from "./setup-import.ts";
import { SKILL_FOLDER_LIMITS, type SkillFolderFile } from "./skill-folder.ts";
import { scanSkillText } from "./skills.ts";
import { directoryEntryState } from "./skill-storage.ts";
import { extractScriptDescription, SCRIPT_FILE_RE, slugifySkillName } from "./workspace-skills-archive.ts";

/** Reads a file of a scanned folder (a linked or computer skill) without following a link on the way: every folder
 * between the folder and the file must be a real folder, the file a regular file, and its real path inside the folder. */
export function readScannedSkillFile(folder: string, rel: string, maxBytes: number): string | null {
  let realRoot: string;
  try { realRoot = realpathSync(folder); } catch { return null; }
  const parts = rel.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    if (directoryEntryState(join(folder, ...parts.slice(0, depth))) !== "directory") return null;
  }
  const full = join(folder, ...parts);
  try {
    const info = lstatSync(full);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) return null;
  } catch {
    return null;
  }
  let real: string;
  try { real = realpathSync(full); } catch { return null; }
  const inside = relative(realRoot, real);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return null;
  return readFileNoFollow(full, maxBytes)?.toString("utf8") ?? null;
}

export interface ScannedDiskSkill {
  name: string;
  description: string;
  folder: string;
  file: string;
  files: string[];
  warnings: string[];
  importedAt: string;
}

export function listRelativeFiles(folder: string, maxFiles = SKILL_FOLDER_LIMITS.files): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 4 || out.length >= maxFiles) return;
    let entries: string[];
    try { entries = readdirSync(dir).sort(); } catch { return; }
    for (const entry of entries) {
      if (entry.startsWith(".") || entry === "node_modules" || entry === "__pycache__" || secretName(entry)) continue;
      const full = join(dir, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      let info;
      try { info = lstatSync(full); } catch { continue; }
      if (info.isDirectory()) walk(full, rel, depth + 1);
      else if (info.isFile()) out.push(rel);
      if (out.length >= maxFiles) return;
    }
  };
  walk(folder, "", 0);
  const side = out.filter((p) => p !== "SKILL.md").sort();
  return out.includes("SKILL.md") ? ["SKILL.md", ...side] : side;
}

export function readFolderFilesFromDisk(folder: string): SkillFolderFile[] {
  const rels = listRelativeFiles(folder);
  const out: SkillFolderFile[] = [];
  for (const rel of rels) {
    const full = join(folder, rel);
    const bytes = readFileNoFollow(full, SKILL_FOLDER_LIMITS.fileBytes);
    if (!bytes) continue;
    let executable = false;
    try { executable = (lstatSync(full).mode & 0o100) !== 0; } catch {}
    out.push({ path: rel, content: bytes, executable });
  }
  return out;
}

function readBundledExclusions(manifestPath?: string): Set<string> {
  if (!manifestPath) return new Set();
  try {
    const raw = readFileSync(manifestPath, "utf8");
    const out = new Set<string>();
    for (const line of raw.split(/\r?\n/)) {
      const name = line.trim().split(":")[0]?.trim();
      if (name) out.add(name);
    }
    return out;
  } catch {
    return new Set();
  }
}

export function scanSkillDirectory(
  root: string,
  options: { nested?: boolean; bundled?: string; maxDepth?: number; allowBareScripts?: boolean } = {},
): ScannedDiskSkill[] {
  if (!existsSync(root)) return [];
  try {
    if (!statSync(root).isDirectory()) return [];
  } catch {
    return [];
  }
  const bundled = readBundledExclusions(options.bundled);
  const found: ScannedDiskSkill[] = [];
  const seen = new Set<string>();
  const maxDepth = options.maxDepth ?? (options.nested ? 2 : 1);

  const inspectSkillFolder = (folder: string, fallbackName: string) => {
    const file = join(folder, "SKILL.md");
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink()) return false;
    } catch {
      return false;
    }
    const bytes = readFileNoFollow(file, SKILL_FILE_MAX_BYTES);
    if (!bytes) return false;
    const text = bytes.toString("utf8");
    const fm = readSkillFrontmatter(text);
    const rawName = fm?.fields.name?.trim() || fallbackName;
    const name = slugifySkillName(rawName);
    if (!isSkillName(name) || seen.has(name) || bundled.has(name) || bundled.has(fallbackName)) return true;
    const firstParagraph = (fm?.body ?? text).trim().split(/\r?\n\s*\r?\n/)[0]?.replace(/\s+/g, " ") ?? "";
    const description = (fm?.fields.description || firstParagraph).slice(0, DESCRIPTION_MAX);
    let mtime = new Date().toISOString();
    try { mtime = statSync(file).mtime.toISOString(); } catch {}
    seen.add(name);
    found.push({
      name,
      description,
      folder,
      file,
      files: listRelativeFiles(folder),
      warnings: scanSkillText(text),
      importedAt: mtime,
    });
    return true;
  };

  if (inspectSkillFolder(root, basename(root))) return found;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || found.length >= 250) return;
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const entry of names) {
      if (entry.startsWith(".") || entry === "node_modules" || entry === "__pycache__") continue;
      const full = join(dir, entry);
      let info;
      try { info = lstatSync(full); } catch { continue; }
      // A linked folder or file named inside the skills folder could point anywhere on the computer: never a skill.
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (!inspectSkillFolder(full, entry) && depth < maxDepth) walk(full, depth + 1);
      } else if (options.allowBareScripts && depth === 1 && info.isFile() && SCRIPT_FILE_RE.test(entry)) {
        const bytes = readFileNoFollow(full, SKILL_FILE_MAX_BYTES);
        if (!bytes) continue;
        const name = slugifySkillName(entry);
        if (!isSkillName(name) || seen.has(name)) continue;
        const text = bytes.toString("utf8");
        seen.add(name);
        found.push({
          name,
          description: extractScriptDescription(text, entry),
          folder: dir,
          file: full,
          files: [entry],
          warnings: scanSkillText(text),
          importedAt: info.mtime.toISOString(),
        });
      }
    }
  };
  walk(root, 1);
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

interface ComputerLocationSpec {
  id: string;
  source: SkillSourceKind;
  label: string;
  root: string;
  nested?: boolean;
  bundled?: string;
}

export function computerLocationSpecs(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): ComputerLocationSpec[] {
  const paths = setupPaths({ home, platform, env });
  const specs: ComputerLocationSpec[] = [];
  const seenRoots = new Set<string>();
  const push = (spec: ComputerLocationSpec) => {
    const key = resolve(spec.root);
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    specs.push(spec);
  };
  for (const item of paths.skills) {
    const id = item.source === "openclaw" && item.root.includes("workspace") ? "openclaw-workspace" : item.source;
    const label = item.source === "claudeCode" ? "Claude Code"
      : item.source === "codex" ? "Codex"
      : item.source === "hermes" ? "Hermes"
      : id === "openclaw-workspace" ? "OpenClaw workspace"
      : "OpenClaw";
    push({ id, source: item.source, label, root: item.root, nested: item.nested, bundled: item.bundled });
  }
  push({ id: "agents", source: "agents", label: "Agents (~/.agents)", root: join(home, ".agents", "skills"), nested: true });
  push({ id: "cursor", source: "cursor", label: "Cursor", root: join(home, ".cursor", "skills"), nested: true });
  return specs;
}

export function scanComputerLocations(
  options: { home?: string; platform?: NodeJS.Platform; env?: Record<string, string | undefined> } = {},
): { locations: ComputerSkillLocation[]; skills: WorkspaceSkillItem[] } {
  const specs = computerLocationSpecs(options.home, options.platform, options.env);
  const locations: ComputerSkillLocation[] = [];
  const skills: WorkspaceSkillItem[] = [];
  for (const spec of specs) {
    const exists = existsSync(spec.root);
    const scanned = exists ? scanSkillDirectory(spec.root, { nested: spec.nested, bundled: spec.bundled }) : [];
    locations.push({
      id: spec.id,
      source: spec.source,
      label: spec.label,
      path: spec.root,
      count: scanned.length,
      exists,
    });
    for (const item of scanned) {
      skills.push({
        id: `computer:${spec.id}:${item.name}`,
        name: item.name,
        description: item.description,
        origin: "computer",
        source: spec.label,
        sourceKind: spec.source,
        enabled: true,
        scope: { allBots: false, departments: [], bots: [] },
        botOff: [],
        editable: false,
        readOnly: true,
        warnings: item.warnings,
        files: item.files,
        diskPath: item.folder,
        containerId: spec.id,
        importedAt: item.importedAt,
      });
    }
  }
  return { locations, skills };
}
