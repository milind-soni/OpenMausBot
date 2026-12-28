import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";

import { isSkillName, parseSkillMd } from "../shared/skill-md.ts";
import { SKILL_FOLDER_LIMITS, type SkillFolderFile } from "./skill-folder.ts";
import { listZipSync, readZipMemberSync, safeArchivePath } from "./zip-archive.ts";

export interface ExtractedSkillBundle {
  files: SkillFolderFile[];
  label?: string;
}

const ARCHIVE_MAX_BYTES = SKILL_FOLDER_LIMITS.bytes * 2;
const ARCHIVE_MAX_ENTRIES = SKILL_FOLDER_LIMITS.files * 4;

export const PLUGIN_MANIFEST = ".claude-plugin/plugin.json";
export const isPluginManifest = (path: string) => path === PLUGIN_MANIFEST || path.endsWith(`/${PLUGIN_MANIFEST}`);
export const SCRIPT_FILE_RE = /\.(?:mjs|js|cjs|ts|mts|cts|py|sh|bash|zsh|fish|ps1|rb|pl|php|lua)$/i;
export const DOC_FILE_RE = /\.(?:md|markdown|txt|yaml|yml|json)$/i;

export function slugifySkillName(raw: string): string {
  const cleaned = raw
    .replace(/\.(?:md|markdown|txt|skill|zip|mjs|js|cjs|ts|mts|cts|py|sh|bash|zsh|fish|ps1|rb|pl|php|lua|yaml|yml|json)$/i, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return isSkillName(cleaned) ? cleaned : "new-skill";
}

function yamlValue(text: string): string {
  return /[:#[\]{}&*!|>'"%@`]/.test(text) ? JSON.stringify(text) : text;
}

export function extractScriptDescription(content: string, filename: string): string {
  const lines = content.split(/\r?\n/).slice(0, 20);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#!") || line === "/**" || line === "/*" || line === "*/") continue;
    const comment = line
      .replace(/^\/\/+\s*/, "")
      .replace(/^\/\*\*?\s*/, "")
      .replace(/^\*+\s*/, "")
      .replace(/^#+\s*/, "")
      .replace(/\*\/$/, "")
      .trim();
    if (comment !== line && comment.length >= 6 && !comment.startsWith("@")) {
      return comment.replace(/[\r\n]+/g, " ").slice(0, 220);
    }
    if (!line.startsWith("//") && !line.startsWith("*") && !line.startsWith("#")) break;
  }
  return `Run the ${filename} script.`;
}

function runCommandForScript(relPath: string): string {
  const ext = extname(relPath).toLowerCase();
  if (ext === ".mjs" || ext === ".js" || ext === ".cjs") return `node ${relPath}`;
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return `node --experimental-strip-types ${relPath}`;
  if (ext === ".py") return `python3 ${relPath}`;
  if (ext === ".sh" || ext === ".bash") return `bash ${relPath}`;
  if (ext === ".zsh") return `zsh ${relPath}`;
  if (ext === ".rb") return `ruby ${relPath}`;
  if (ext === ".php") return `php ${relPath}`;
  if (ext === ".lua") return `lua ${relPath}`;
  if (ext === ".pl") return `perl ${relPath}`;
  if (ext === ".ps1") return `pwsh ${relPath}`;
  return `./${relPath}`;
}

export function buildScriptSkillMd(
  skillName: string,
  scripts: ReadonlyArray<{ path: string; text: string }>,
): string {
  const primary = scripts[0]!;
  const description = extractScriptDescription(primary.text, basename(primary.path));
  const commands = scripts.map((s) => `- \`${runCommandForScript(s.path)}\``).join("\n");
  return [
    "---",
    `name: ${skillName}`,
    `description: ${yamlValue(description)}`,
    "---",
    "",
    `# ${skillName}`,
    "",
    description,
    "",
    "## Scripts",
    "",
    "Run from this skill's folder when needed:",
    "",
    commands,
    "",
  ].join("\n");
}

export function ensureSkillFrontmatter(text: string, fallbackName = "new-skill"): string {
  const trimmed = text.trim();
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(trimmed)) return `${trimmed}\n`;
  const heading = trimmed.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const firstLine = trimmed
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean) ?? "Custom skill";
  const name = slugifySkillName(fallbackName === "SKILL.md" || fallbackName === "skill.md" ? (heading ?? "new-skill") : fallbackName);
  const description = firstLine.replace(/[\r\n]+/g, " ").slice(0, 240);
  return `---\nname: ${name}\ndescription: ${yamlValue(description)}\n---\n\n${trimmed}\n`;
}

function asUtf8(content: string | Uint8Array): string {
  return typeof content === "string" ? content : Buffer.from(content).toString("utf8");
}

function wrapStandaloneScriptsAsBundles(entries: readonly SkillFolderFile[]): ExtractedSkillBundle[] {
  const firstSegments = new Set(entries.map((e) => (e.path.includes("/") ? e.path.split("/")[0]! : "")));
  if (firstSegments.size === 1) {
    const rootFolder = [...firstSegments][0]!;
    if (rootFolder) {
      const skillName = slugifySkillName(rootFolder);
      const placed: SkillFolderFile[] = entries.map((entry) => {
        const inner = entry.path.slice(rootFolder.length + 1);
        const targetPath = inner.startsWith("scripts/") || inner.includes("/") ? inner : `scripts/${inner}`;
        return { ...entry, path: targetPath, executable: entry.executable ?? SCRIPT_FILE_RE.test(targetPath) };
      });
      const scriptDocs = placed
        .filter((f) => SCRIPT_FILE_RE.test(f.path))
        .map((f) => ({ path: f.path, text: asUtf8(f.content) }));
      const md = scriptDocs.length > 0
        ? buildScriptSkillMd(skillName, scriptDocs)
        : ensureSkillFrontmatter(asUtf8(placed[0]!.content), skillName);
      return [{
        files: [{ path: "SKILL.md", content: md, executable: false }, ...placed],
        label: rootFolder,
      }];
    }
  }

  const bundles: ExtractedSkillBundle[] = [];
  for (const entry of entries) {
    const file = basename(entry.path);
    const text = asUtf8(entry.content);
    if (SCRIPT_FILE_RE.test(file)) {
      const skillName = slugifySkillName(file);
      const scriptPath = `scripts/${file}`;
      const md = buildScriptSkillMd(skillName, [{ path: scriptPath, text }]);
      bundles.push({
        files: [
          { path: "SKILL.md", content: md, executable: false },
          { path: scriptPath, content: entry.content, executable: true },
        ],
        label: file,
      });
    } else if (DOC_FILE_RE.test(file)) {
      const md = ensureSkillFrontmatter(text, file);
      bundles.push({
        files: [{ path: "SKILL.md", content: md, executable: false }],
        label: file,
      });
    }
  }
  return bundles;
}

/** Splits an uploaded file tree into one or more skill folders by locating every SKILL.md,
 * or auto-wrapping standalone scripts (.mjs, .js, .ts, .py, .sh) and markdown/text files. */
export function splitUploadedSkillFiles(entries: readonly SkillFolderFile[]): ExtractedSkillBundle[] | { error: string } {
  const normalized = entries.map((entry) => ({
    ...entry,
    path: entry.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
  })).filter((entry) => entry.path.length > 0 && !entry.path.startsWith("__MACOSX/") && !entry.path.split("/").some((p) => p === ".DS_Store"));

  if (normalized.length === 0) return { error: "No files were found to import." };

  const skillRoots = normalized
    .filter((entry) => /(?:^|\/)SKILL\.md$/i.test(entry.path))
    .map((entry) => {
      const idx = entry.path.lastIndexOf("/");
      return idx < 0 ? "" : entry.path.slice(0, idx);
    });

  if (skillRoots.length === 0) {
    const wrapped = wrapStandaloneScriptsAsBundles(normalized);
    return wrapped.length > 0
      ? wrapped
      : { error: "No SKILL.md, markdown, or supported script file (.mjs, .js, .ts, .py, .sh) was found." };
  }

  const uniqueRoots = [...new Set(skillRoots)].sort((a, b) => a.length - b.length);
  const topRoots: string[] = [];
  for (const root of uniqueRoots) {
    if (topRoots.some((parent) => parent === "" || root.startsWith(`${parent}/`))) continue;
    topRoots.push(root);
  }

  const bundles: ExtractedSkillBundle[] = [];
  for (const root of topRoots) {
    const prefix = root ? `${root}/` : "";
    const files: SkillFolderFile[] = [];
    for (const entry of normalized) {
      if (prefix && !entry.path.startsWith(prefix)) continue;
      const rel = prefix ? entry.path.slice(prefix.length) : entry.path;
      if (!rel || rel.startsWith("__MACOSX/")) continue;
      const canonical = /^skill\.md$/i.test(rel) ? "SKILL.md" : rel;
      files.push({ ...entry, path: canonical });
    }
    if (files.some((file) => file.path === "SKILL.md")) {
      bundles.push({ files, label: root ? basename(root) : undefined });
    }
  }
  return bundles.length ? bundles : { error: "No valid SKILL.md folder was found." };
}

/** Every file of an uploaded archive, within the limits and before any of them is taken as a skill. */
export function readSkillArchive(archiveBytes: Buffer, filename = "skill.zip"): SkillFolderFile[] | { error: string } {
  if (archiveBytes.length === 0 || archiveBytes.length > ARCHIVE_MAX_BYTES) {
    return { error: "The skill archive is empty or too large to import." };
  }
  const tempPath = join(tmpdir(), `omb-skill-${randomUUID()}.zip`);
  try {
    writeFileSync(tempPath, archiveBytes, { mode: 0o600 });
    const { total, records } = listZipSync(tempPath, { maxEntries: ARCHIVE_MAX_ENTRIES, maxDirectoryBytes: 2 * 1024 * 1024 });
    if (total > records.length) return { error: `The skill archive has too many files to import (more than ${ARCHIVE_MAX_ENTRIES}).` };
    const entries: SkillFolderFile[] = [];
    let totalBytes = 0;
    let isPlugin = false;
    let unread = "";
    for (const record of records) {
      const clean = record.name;
      if (clean.endsWith("/") || clean.startsWith("__MACOSX/") || clean.split("/").some((part) => part === ".DS_Store")) continue;
      isPlugin ||= isPluginManifest(clean);
      if (!record.member || !safeArchivePath(clean) || record.uncompressedBytes > SKILL_FOLDER_LIMITS.fileBytes) {
        unread ||= clean;
        continue;
      }
      const content = readZipMemberSync(tempPath, record.member);
      if (!content) continue;
      totalBytes += content.length;
      if (totalBytes > ARCHIVE_MAX_BYTES) return { error: "The extracted skill archive exceeds the size limit." };
      const executable = (((record.member.externalAttributes >>> 16) & 0o111) !== 0) || SCRIPT_FILE_RE.test(clean);
      entries.push({ path: clean, content, executable });
    }
    // A plugin is reviewed as a whole, so a file left out here would be missing from what the person accepts.
    if (isPlugin && unread) return { error: `This plugin can't be reviewed: ${unread} is too large or can't be read.` };
    return entries;
  } catch (error) {
    return { error: `Could not read ${basename(filename)}: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    rmSync(tempPath, { force: true });
  }
}

export function splitSkillArchive(entries: readonly SkillFolderFile[], filename = "skill.zip"): ExtractedSkillBundle[] | { error: string } {
  const split = splitUploadedSkillFiles(entries);
  if ("error" in split) return split;
  return split.map((bundle) => ({
    ...bundle,
    files: bundle.files.map((file) => {
      if (file.path !== "SKILL.md") return file;
      const text = asUtf8(file.content);
      if (!("error" in parseSkillMd(text))) return file;
      const wrapped = ensureSkillFrontmatter(text, bundle.label || filename);
      return { ...file, content: wrapped };
    }),
  }));
}

export function extractSkillArchive(archiveBytes: Buffer, filename = "skill.zip"): ExtractedSkillBundle[] | { error: string } {
  const entries = readSkillArchive(archiveBytes, filename);
  return "error" in entries ? entries : splitSkillArchive(entries, filename);
}
