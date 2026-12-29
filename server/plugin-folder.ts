// A Claude Code-style plugin folder brought in from outside: what it holds, for a person to review before any of it is
// added. Nothing here writes a file or runs anything.
import { createHash } from "node:crypto";
import { z } from "zod";

import { BUILT_IN_SLASH_COMMANDS } from "../shared/skill-command.ts";
import { DESCRIPTION_MAX, isSkillName, readSkillFrontmatter, yamlFrontmatterValue } from "../shared/skill-md.ts";
import type { PluginNotAdded, PluginReview, PluginReviewedSkill } from "../shared/workspace-skills.ts";
import { readableText } from "../shared/skill-files.ts";
import { isSkillScript, prepareSkillFolder, skillFileText, type SkillFolderFile } from "./skill-folder.ts";
import { isPluginManifest, PLUGIN_MANIFEST as MANIFEST, splitSkillArchive } from "./workspace-skills-archive.ts";

/** Read for the review only: a skill never takes them in. */
const PLUGIN_ONLY = /(?:^|\/)(?:\.claude-plugin\/|\.mcp\.json$)/;
const strictJson = new TextDecoder("utf-8", { fatal: true });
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

export function readPluginUpload(entries: readonly SkillFolderFile[]): PluginUpload | { error: string } | null {
  const clean = entries
    .map((entry) => ({ ...entry, path: entry.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") }))
    .filter((entry) => !entry.path.startsWith("__MACOSX/") && !entry.path.endsWith(".DS_Store"));
  const manifests = clean.filter((entry) => isPluginManifest(entry.path));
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

/** A manifest is JSON this app parses and whose paths must match files byte for byte, so it decodes strictly:
 * an invalid byte makes the manifest unreadable rather than turning a path into mojibake that matches nothing. */
function readJson(files: readonly SkillFolderFile[], path: string): unknown {
  const file = files.find((entry) => entry.path === path);
  if (!file) return undefined;
  let text: string;
  try {
    text = typeof file.content === "string" ? file.content : strictJson.decode(file.content);
  } catch {
    return undefined;
  }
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

/** Markdown parts (commands, agents): the files in the default folder and whatever the manifest names. */
function markdownFiles(files: readonly SkillFolderFile[], folder: string, declared: unknown): SkillFolderFile[] {
  const places = [folder, ...stringsIn(declared)];
  return files.filter((file) => /\.md$/i.test(file.path) && places.some((place) => under(file.path, place)));
}
const baseName = (path: string): string => path.split("/").at(-1)!.replace(/\.md$/i, "");
/** Parts the manifest holds inline, by name. */
const inlineNames = (declared: unknown): string[] => (isRecord(declared) ? Object.keys(declared) : []);
const markdownNames = (files: readonly SkillFolderFile[], folder: string, declared: unknown): string[] =>
  [...markdownFiles(files, folder, declared).map((file) => baseName(file.path)), ...inlineNames(declared)];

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

export interface PluginCommand extends PluginSkill {
  name: string;
  /** Why it is left out. */
  error?: string;
}

const commandName = (path: string): string =>
  baseName(path).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-|-$/g, "");

/** A plugin's commands, each as a skill only a person runs, as `/name`: the model never picks one on its own. One that
 * would not run as its `/name` is left out, with the reason: `taken` holds the names other skills already have. */
export function pluginCommands(upload: PluginUpload, taken: ReadonlySet<string> = new Set()): PluginCommand[] {
  const skillNames = new Set(pluginSkills(upload).flatMap(({ files }) => {
    const prepared = prepareSkillFolder(files);
    return "error" in prepared ? [] : [prepared.parsed.name];
  }));
  const seen = new Set<string>();
  const files = markdownFiles(withoutPluginFiles(upload.files), "commands", upload.manifest.commands)
    .sort((a, b) => a.path.localeCompare(b.path));
  return files.map((file): PluginCommand => {
    const name = commandName(file.path);
    const read = skillFileText(file.content);
    const text = read ?? "";
    const { fields, body } = readSkillFrontmatter(text) ?? { fields: {}, body: text };
    const firstLine = body.split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").trim();
    const description = (fields.description || firstLine || `Runs /${name}.`).slice(0, DESCRIPTION_MAX);
    const error = !isSkillName(name) ? `${file.path} has no name that can be a /command.`
      : BUILT_IN_SLASH_COMMANDS.includes(name) ? `/${name} is already a command of the app.`
      : read === null ? `${file.path} can't be read as text.`
      : skillNames.has(name) ? `/${name} is also the name of a skill in this plugin.`
      : seen.has(name) ? `/${name} is also the name of another command in this plugin.`
      : taken.has(name) ? `A skill called ${name} is already added.`
      : undefined;
    seen.add(name);
    const skillMd = `---\nname: ${name}\ndescription: ${yamlFrontmatterValue(description)}\ndisable-model-invocation: true\n---\n${body.replace(/^\s*\n/, "").trimEnd()}\n`;
    return { name, label: `/${name}`, files: [{ path: "SKILL.md", content: skillMd }], ...(error ? { error } : {}) };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function reviewSkill(files: readonly SkillFolderFile[], label: string): PluginReviewedSkill {
  const prepared = prepareSkillFolder(files);
  if ("error" in prepared) return { name: label, description: "", scripts: 0, warnings: [], error: prepared.error };
  return {
    name: prepared.parsed.name,
    description: prepared.parsed.description,
    scripts: prepared.files.filter(isSkillScript).length,
    warnings: prepared.warnings,
    ...(files.some((file) => readableText(file.content)?.includes("CLAUDE_PLUGIN_ROOT")) ? { needsPluginFiles: true as const } : {}),
  };
}

/** What the person sees before adding: every skill and command, and every part that is not added yet. */
export function reviewPlugin(upload: PluginUpload, installed: boolean, taken: ReadonlySet<string> = new Set()): PluginReview {
  const { manifest, files, digest } = upload;
  const parts: PluginNotAdded[] = [
    { kind: "commands", names: inlineNames(manifest.commands) },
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
    skills: pluginSkills(upload).map(({ files: own, label }) => reviewSkill(own, label)),
    commands: pluginCommands(upload, taken).map(({ files: own, name, error }) => ({ ...reviewSkill(own, name), ...(error ? { error } : {}) })),
    notAdded: parts
      .map((part) => ({ ...part, names: [...new Set(part.names)].sort().slice(0, NAMES_SHOWN) }))
      .filter((part) => part.names.length > 0),
  };
}
