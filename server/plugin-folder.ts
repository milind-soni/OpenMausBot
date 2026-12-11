// A Claude Code-style plugin folder brought in from outside: what it holds, for a person to review before any of it is
// added. Nothing here writes a file or runs anything.
import { createHash } from "node:crypto";
import { z } from "zod";

import type { PluginNotAdded, PluginReview } from "../shared/workspace-skills.ts";
import { isSkillScript, prepareSkillFolder, skillFileText, type SkillFolderFile } from "./skill-folder.ts";
import { splitSkillArchive } from "./workspace-skills-archive.ts";

const MANIFEST = ".claude-plugin/plugin.json";
/** Read for the review only: a skill never takes them in. */
const PLUGIN_ONLY = /(?:^|\/)(?:\.claude-plugin\/|\.mcp\.json$)/;
const NAMES_SHOWN = 50;

const pathsSchema = z.union([z.string(), z.array(z.string())]).optional().catch(undefined);
const manifestSchema = z.object({
  // Shown, and used in an address: never as a path.
  name: z.string().trim().max(100).regex(/^[\p{L}\p{N}]/u),
  version: z.string().trim().min(1).max(40).optional().catch(undefined),
  description: z.string().trim().max(2000).optional().catch(undefined),
  skills: pathsSchema,
  commands: z.unknown().optional(),
  agents: z.unknown().optional(),
  hooks: z.unknown().optional(),
  mcpServers: z.unknown().optional(),
});
type PluginManifest = z.infer<typeof manifestSchema>;

export interface PluginUpload {
  manifest: PluginManifest;
  files: SkillFolderFile[];
  digest: string;
}

/** The uploaded files without the ones only a plugin has, for an upload that is not one. */
export const withoutPluginFiles = (entries: readonly SkillFolderFile[]): SkillFolderFile[] =>
  entries.filter((entry) => !PLUGIN_ONLY.test(entry.path.replace(/\\/g, "/")));

function digestOf(files: readonly SkillFolderFile[]): string {
  const hash = createHash("sha256");
  const lines = files.map((file) =>
    `${JSON.stringify(file.path)} ${file.executable ? "x" : "-"} ${createHash("sha256").update(file.content).digest("hex")}\n`);
  for (const line of lines.sort()) hash.update(line);
  return hash.digest("hex");
}

/** The plugin an upload is: one manifest, at the top or in a folder that holds everything. Null for an upload without a
 * manifest, which is imported as loose skills. */
export function readPluginUpload(entries: readonly SkillFolderFile[]): PluginUpload | { error: string } | null {
  const clean = entries
    .map((entry) => ({ ...entry, path: entry.path.replace(/\\/g, "/").replace(/^\/+/, "") }))
    .filter((entry) => !entry.path.startsWith("__MACOSX/") && !entry.path.endsWith(".DS_Store"));
  const manifests = clean.filter((entry) => entry.path === MANIFEST || entry.path.endsWith(`/${MANIFEST}`));
  if (!manifests.length) return null;
  const seen = new Set<string>();
  for (const { path } of clean) {
    const key = path.toLowerCase();
    if (seen.has(key)) return { error: `This plugin has the file ${path} more than once.` };
    seen.add(key);
  }
  const root = manifests[0]!.path.slice(0, -MANIFEST.length);
  if (manifests.length > 1 || clean.some((entry) => !entry.path.startsWith(root))) {
    return { error: "This holds a plugin and something else. Add one plugin at a time, without other files." };
  }
  const files = clean.map((entry) => ({ ...entry, path: entry.path.slice(root.length) }));
  const parsed = manifestSchema.safeParse(readJson(files, MANIFEST));
  if (!parsed.success) return { error: "This plugin's .claude-plugin/plugin.json cannot be read, or has no name." };
  return { manifest: parsed.data, files, digest: digestOf(files) };
}

function readJson(files: readonly SkillFolderFile[], path: string): unknown {
  const file = files.find((entry) => entry.path === path);
  const text = file ? skillFileText(file.content) : null;
  if (text === null) return undefined;
  try {
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
}

const relativePath = (path: string): string =>
  path.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".").join("/");
const stringsIn = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string").map(relativePath);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const under = (path: string, folder: string): boolean => folder === "" || path === folder || path.startsWith(`${folder}/`);

/** Markdown parts (commands, agents): the default folder and whatever the manifest names. */
function markdownNames(files: readonly SkillFolderFile[], folder: string, declared: unknown): string[] {
  const places = [folder, ...stringsIn(declared)];
  const found = files
    .filter((file) => /\.md$/i.test(file.path) && places.some((place) => under(file.path, place)))
    .map((file) => file.path.split("/").at(-1)!.replace(/\.md$/i, ""));
  return isRecord(declared) ? [...found, ...Object.keys(declared)] : found;
}

/** JSON parts (hooks, MCP servers): the default file, files the manifest names, and what it holds inline. A part that is
 * there but cannot be read is named by its file, so the review never leaves it out. */
function jsonNames(files: readonly SkillFolderFile[], file: string, declared: unknown, wrapper: string): string[] {
  const keys = (value: unknown, fallback: string): string[] => {
    const inner = isRecord(value) && isRecord(value[wrapper]) ? value[wrapper] : value;
    return isRecord(inner) ? Object.keys(inner) : [fallback];
  };
  const inline = (Array.isArray(declared) ? declared : [declared]).filter(isRecord);
  const paths = new Set([...(files.some((entry) => entry.path === file) ? [file] : []), ...stringsIn(declared)]);
  return [
    ...[...paths].flatMap((path) => keys(readJson(files, path), path)),
    ...inline.flatMap((value) => keys(value, "plugin.json")),
  ];
}

/** The files a plugin that is itself one skill keeps: all but its commands, agents, hooks and MCP servers. */
function withoutOtherParts(files: readonly SkillFolderFile[], { commands, agents, hooks, mcpServers }: PluginUpload["manifest"]): SkillFolderFile[] {
  const places = ["commands", "agents", "hooks", ...[commands, agents, hooks, mcpServers].flatMap(stringsIn)].filter((place) => place !== "");
  return files.filter((file) => !places.some((place) => under(file.path, place)));
}

export interface PluginSkill {
  files: SkillFolderFile[];
  label: string;
}

/** The skill folders of a plugin: under skills/ and the folders its manifest names, or the plugin itself when it is one. */
export function pluginSkills(upload: PluginUpload): PluginSkill[] {
  const isSkillMd = (file: SkillFolderFile) => /(?:^|\/)SKILL\.md$/i.test(file.path);
  const usable = withoutPluginFiles(upload.files);
  const whole = withoutOtherParts(usable, upload.manifest);
  const places = ["skills", ...stringsIn(upload.manifest.skills)];
  const inPlace = places.includes("") ? whole : usable.filter((file) => places.some((place) => under(file.path, place)));
  const chosen = inPlace.some(isSkillMd) ? inPlace : whole.some((file) => /^SKILL\.md$/i.test(file.path)) ? whole : [];
  if (!chosen.length) return [];
  const split = splitSkillArchive(chosen, upload.manifest.name);
  if ("error" in split) return [];
  return split.map((bundle) => ({ files: bundle.files, label: bundle.label ?? upload.manifest.name }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** What the person sees before adding: every skill, and every part that is not added yet. */
export function reviewPlugin(upload: PluginUpload, installed: boolean): PluginReview {
  const { manifest, files, digest } = upload;
  const parts: PluginNotAdded[] = [
    { kind: "commands", names: markdownNames(files, "commands", manifest.commands) },
    { kind: "agents", names: markdownNames(files, "agents", manifest.agents) },
    { kind: "hooks", names: jsonNames(files, "hooks/hooks.json", manifest.hooks, "hooks") },
    { kind: "mcpServers", names: jsonNames(files, ".mcp.json", manifest.mcpServers, "mcpServers") },
  ];
  return {
    name: manifest.name,
    ...(manifest.version ? { version: manifest.version } : {}),
    description: manifest.description ?? "",
    digest,
    installed,
    skills: pluginSkills(upload).map(({ files: own, label }) => {
      const prepared = prepareSkillFolder(own);
      if ("error" in prepared) return { name: label, description: "", scripts: 0, warnings: [], error: prepared.error };
      return {
        name: prepared.parsed.name,
        description: prepared.parsed.description,
        scripts: prepared.files.filter(isSkillScript).length,
        warnings: prepared.warnings,
        ...(own.some((file) => skillFileText(file.content)?.includes("CLAUDE_PLUGIN_ROOT")) ? { needsPluginFiles: true as const } : {}),
      };
    }),
    notAdded: parts
      .map((part) => ({ ...part, names: [...new Set(part.names)].sort().slice(0, NAMES_SHOWN) }))
      .filter((part) => part.names.length > 0),
  };
}
