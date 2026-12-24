// Skill usage counts. Adapted from Hermes Agent (tools/skill_usage.py; https://github.com/NousResearch/hermes-agent),
// MIT License, Copyright (c) 2025 Nous Research.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { skillsLibraryRoot } from "./skill-library.ts";
import { isSkillName } from "../shared/skill-md.ts";
import type { SkillUsageWire } from "../shared/skill-usage.ts";

const recordSchema = z.object({
  uses: z.number().int().nonnegative(),
  lastUsedAt: z.number().optional(),
  lastBotId: z.string().max(200).optional(),
});
const usageSchema = z.object({
  version: z.literal(1),
  skills: z.record(z.string(), recordSchema),
});

type UsageFile = z.infer<typeof usageSchema>;

function usagePath(root: string): string {
  return join(root, "usage.json");
}

function readUsageState(root: string): UsageFile | { error: string } {
  try {
    const parsed = usageSchema.safeParse(JSON.parse(readFileSync(usagePath(root), "utf8")));
    return parsed.success ? parsed.data : { error: "the skill usage file is invalid" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, skills: {} };
    return { error: "the skill usage file could not be read" };
  }
}

function writeUsage(root: string, usage: UsageFile): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(usagePath(root), `${JSON.stringify(usage, null, 2)}\n`, { mode: 0o600 });
}

export function recordSkillUse(name: string, botId: string, now = Date.now(), root: string = skillsLibraryRoot()): void {
  recordSkillUses([{ name, botId }], now, root);
}

export function recordSkillUses(uses: ReadonlyArray<{ name: string; botId: string }>, now = Date.now(), root: string = skillsLibraryRoot()): void {
  const valid = uses.filter((use) => isSkillName(use.name));
  if (!valid.length) return;
  const usage = readUsageState(root);
  if ("error" in usage) return;
  for (const { name, botId } of valid) {
    const record = usage.skills[name] ?? { uses: 0 };
    record.uses += 1;
    record.lastUsedAt = now;
    record.lastBotId = botId;
    usage.skills[name] = record;
  }
  writeUsage(root, usage);
}

function decodedStrings(input: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return [input];
  }
  const found: string[] = [];
  const walk = (item: unknown): void => {
    if (typeof item === "string") found.push(item);
    else if (Array.isArray(item)) item.forEach(walk);
    else if (item && typeof item === "object") Object.values(item).forEach(walk);
  };
  walk(value);
  return found;
}

/** Windows paths may use either separator and any letter case. */
function comparablePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function skillsUsedByTools(tools: ReadonlyArray<{ name: string; input?: string }>, known: ReadonlySet<string>, root: string = skillsLibraryRoot(), staged: ReadonlyMap<string, string> = new Map()): string[] {
  const used = new Set<string>();
  const skillsFolder = comparablePath(join(root, "skills")).replace(/\/$/, "");
  const libraryFile = new RegExp(`${escapeRegExp(skillsFolder)}/([a-z0-9][a-z0-9-]*)/skill\\.md`, "g");
  const copies = [...staged].map(([copy, source]) => [comparablePath(copy), source] as const);
  for (const tool of tools) {
    const decoded = decodedStrings(tool.input ?? "");
    const strings = [...decoded, ...decoded.flatMap((text) => copies.filter(([copy]) => comparablePath(text).includes(copy)).map(([, source]) => source))];
    if (/^skill$/i.test(tool.name)) {
      for (const text of strings) {
        const name = text.trim().toLowerCase();
        if (known.has(name)) used.add(name);
      }
    }
    for (const text of strings) {
      for (const match of comparablePath(text).matchAll(libraryFile)) {
        if (known.has(match[1]!)) used.add(match[1]!);
      }
    }
  }
  return [...used];
}

export function renameSkillUsage(from: string, to: string, root: string = skillsLibraryRoot()): void {
  if (from === to || !isSkillName(to)) return;
  const usage = readUsageState(root);
  if ("error" in usage) return;
  const record = usage.skills[from];
  if (!record) return;
  usage.skills[to] = record;
  delete usage.skills[from];
  writeUsage(root, usage);
}

export function skillUsageFor(root: string = skillsLibraryRoot()): Record<string, SkillUsageWire> {
  const usage = readUsageState(root);
  if ("error" in usage) return {};
  return Object.fromEntries(Object.entries(usage.skills).map(([name, record]) => [name, {
    uses: record.uses,
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
    ...(record.lastBotId ? { lastBotId: record.lastBotId } : {}),
  }]));
}
