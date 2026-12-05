// Skill usage counts and the curator's stale / archive lifecycle. Adapted from Hermes Agent
// (tools/skill_usage.py, agent/curator.py apply_automatic_transitions, agent/curator_backup.py;
// https://github.com/NousResearch/hermes-agent), MIT License, Copyright (c) 2025 Nous Research.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import type { AppConfig } from "./config.ts";
import { readSkillLibraryIndex, skillsLibraryRoot } from "./skill-library.ts";
import { skillCalls } from "../shared/skill-command.ts";
import { isSkillName } from "../shared/skill-md.ts";
import type { SkillCurationState, SkillCuratorStatusWire, SkillUsageWire } from "../shared/skill-curator.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const STALE_AFTER_DAYS = 14;
export const ARCHIVE_AFTER_DAYS = 30;
export const IDLE_BEFORE_PASS_MS = 2 * 60 * 60 * 1000;
const BACKUPS_KEPT = 5;
export const SKILL_CURATOR_EVERY_DAYS = 7;

export function skillCuratorEnabled(cfg: AppConfig): boolean {
  return cfg.features?.skillsLibrary === true && cfg.features?.skillCurator === true;
}

const recordSchema = z.object({
  uses: z.number().int().nonnegative(),
  lastUsedAt: z.number().optional(),
  lastBotId: z.string().max(200).optional(),
  seenAt: z.number(),
  installedAt: z.string().optional(),
  pinned: z.literal(true).optional(),
  state: z.enum(["active", "stale", "archived"]),
  archivedAt: z.number().optional(),
});
const usageSchema = z.object({
  version: z.literal(1),
  skills: z.record(z.string(), recordSchema),
  lastPassAt: z.number().optional(),
});
const passSchema = z.object({
  at: z.number(),
  changes: z.array(z.object({ name: z.string(), from: z.enum(["active", "stale", "archived"]), to: z.enum(["active", "stale", "archived"]) })),
  rolledBackAt: z.number().optional(),
});

type UsageRecord = z.infer<typeof recordSchema>;
type UsageFile = z.infer<typeof usageSchema>;
type Pass = z.infer<typeof passSchema>;

function usagePath(root: string): string {
  return join(root, "usage.json");
}

function backupsDir(root: string): string {
  return join(root, "curator-backups");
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

function freshRecord(now: number): UsageRecord {
  return { uses: 0, seenAt: now, state: "active" };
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
    const record = usage.skills[name] ?? freshRecord(now);
    record.uses += 1;
    record.lastUsedAt = now;
    record.lastBotId = botId;
    if (record.state === "stale") record.state = "active";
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
  if (!record || record.state === "archived" || usage.skills[to]?.state === "archived") return;
  usage.skills[to] = record;
  delete usage.skills[from];
  writeUsage(root, usage);
}

export function setSkillPinned(name: string, pinned: boolean, now = Date.now(), root: string = skillsLibraryRoot()): { ok: true } | { error: string } {
  if (!isSkillName(name)) return { error: "invalid skill name" };
  const usage = readUsageState(root);
  if ("error" in usage) return usage;
  const record = usage.skills[name] ?? freshRecord(now);
  if (!readSkillLibraryIndex(root)[name] && record.state !== "archived") return { error: `no library skill named "${name}"` };
  if (pinned) record.pinned = true;
  else delete record.pinned;
  if (pinned && record.state === "stale") record.state = "active";
  usage.skills[name] = record;
  writeUsage(root, usage);
  return { ok: true };
}

export function restoreSkill(name: string, now = Date.now(), root: string = skillsLibraryRoot()): { ok: true } | { error: string } {
  if (!isSkillName(name)) return { error: "invalid skill name" };
  const usage = readUsageState(root);
  if ("error" in usage) return usage;
  const record = usage.skills[name];
  if (!record || record.state !== "archived") return { error: `"${name}" is not archived` };
  if (!readSkillLibraryIndex(root)[name]) return { error: `"${name}" is no longer in the library` };
  delete record.archivedAt;
  record.state = "active";
  record.seenAt = now;
  writeUsage(root, usage);
  return { ok: true };
}

function stamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, "-");
}

function takeSnapshot(root: string, now: number): string {
  const dir = join(backupsDir(root), stamp(now));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const file of ["index.json", "usage.json"]) {
    if (existsSync(join(root, file))) copyFileSync(join(root, file), join(dir, file));
  }
  return dir;
}

function pruneSnapshots(root: string): void {
  const dirs = listSnapshots(root);
  for (const dir of dirs.slice(0, Math.max(0, dirs.length - BACKUPS_KEPT))) {
    rmSync(join(backupsDir(root), dir), { recursive: true, force: true });
  }
}

function listSnapshots(root: string): string[] {
  try {
    return readdirSync(backupsDir(root)).filter((dir) => existsSync(join(backupsDir(root), dir, "pass.json"))).sort();
  } catch {
    return [];
  }
}

function readPass(root: string, dir: string): Pass | null {
  try {
    const parsed = passSchema.safeParse(JSON.parse(readFileSync(join(backupsDir(root), dir, "pass.json"), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface CuratorPassResult {
  checked: number;
  seeded: number;
  markedStale: number;
  archived: number;
  reactivated: number;
  errors: string[];
}

export function skillsCalledBy(prompts: Iterable<string>): Set<string> {
  return new Set([...prompts].flatMap((prompt) => skillCalls(prompt, "", true)));
}

export function runCuratorPass(now = Date.now(), root: string = skillsLibraryRoot(), inUse: ReadonlySet<string> = new Set()): CuratorPassResult | { error: string } {
  const usage = readUsageState(root);
  if ("error" in usage) return usage;
  const index = readSkillLibraryIndex(root);
  const snapshot = takeSnapshot(root, now);
  const result: CuratorPassResult = { checked: 0, seeded: 0, markedStale: 0, archived: 0, reactivated: 0, errors: [] };
  const changes: Pass["changes"] = [];
  const set = (name: string, record: UsageRecord, to: SkillCurationState) => {
    changes.push({ name, from: record.state, to });
    record.state = to;
  };
  for (const [name, entry] of Object.entries(index).sort(([a], [b]) => a.localeCompare(b))) {
    result.checked += 1;
    const record = usage.skills[name];
    if (!record || (record.installedAt !== undefined && record.installedAt !== entry.importedAt)) {
      usage.skills[name] = { ...freshRecord(now), installedAt: entry.importedAt };
      result.seeded += 1;
      continue;
    }
    record.installedAt ??= entry.importedAt;
    if (record.pinned || record.state === "archived" || inUse.has(name)) continue;
    const installedAt = Date.parse(entry.importedAt);
    const idle = now - Math.max(record.lastUsedAt ?? 0, record.seenAt, Number.isFinite(installedAt) ? installedAt : 0);
    if (idle >= ARCHIVE_AFTER_DAYS * DAY_MS) {
      record.archivedAt = now;
      set(name, record, "archived");
      result.archived += 1;
    } else if (idle >= STALE_AFTER_DAYS * DAY_MS) {
      if (record.state === "active") {
        set(name, record, "stale");
        result.markedStale += 1;
      }
    } else if (record.state === "stale") {
      set(name, record, "active");
      result.reactivated += 1;
    }
  }
  usage.lastPassAt = now;
  writeUsage(root, usage);
  writeFileAtomic(join(snapshot, "pass.json"), `${JSON.stringify({ at: now, changes } satisfies Pass, null, 2)}\n`, { mode: 0o600 });
  pruneSnapshots(root);
  return result;
}

export function rollbackLastPass(now = Date.now(), root: string = skillsLibraryRoot()): { restored: number; reset: number; errors: string[] } | { error: string } {
  const dir = listSnapshots(root).reverse().find((candidate) => {
    const pass = readPass(root, candidate);
    return pass && pass.rolledBackAt === undefined;
  });
  if (!dir) return { error: "there is no curator pass to roll back" };
  const pass = readPass(root, dir)!;
  const usage = readUsageState(root);
  if ("error" in usage) return usage;
  const errors: string[] = [];
  let restored = 0;
  let reset = 0;
  for (const change of [...pass.changes].reverse()) {
    const record = usage.skills[change.name];
    if (!record || record.state !== change.to) continue;
    if (change.to === "archived") {
      delete record.archivedAt;
      restored += 1;
    }
    record.state = change.from;
    reset += 1;
  }
  writeUsage(root, usage);
  writeFileAtomic(join(backupsDir(root), dir, "pass.json"), `${JSON.stringify({ ...pass, rolledBackAt: now } satisfies Pass, null, 2)}\n`, { mode: 0o600 });
  return { restored, reset, errors };
}

export function skillUsageFor(root: string = skillsLibraryRoot()): Record<string, SkillUsageWire> {
  const usage = readUsageState(root);
  if ("error" in usage) return {};
  return Object.fromEntries(Object.entries(usage.skills).map(([name, record]) => [name, usageWire(record)]));
}

function usageWire(record: UsageRecord): SkillUsageWire {
  return {
    uses: record.uses,
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
    ...(record.lastBotId ? { lastBotId: record.lastBotId } : {}),
    state: record.state,
    pinned: record.pinned === true,
  };
}

export function curatorStatus(root: string = skillsLibraryRoot()): SkillCuratorStatusWire {
  const usage = readUsageState(root);
  const skills = "error" in usage ? {} : usage.skills;
  const index = readSkillLibraryIndex(root);
  const lastPass = listSnapshots(root).reverse().map((dir) => readPass(root, dir)).find(Boolean) ?? null;
  return {
    ...("error" in usage || !usage.lastPassAt ? {} : { lastPassAt: usage.lastPassAt }),
    canRollBack: Boolean(lastPass && lastPass.rolledBackAt === undefined && lastPass.changes.length),
    archived: Object.entries(skills)
      .filter(([name, record]) => record.state === "archived" && index[name])
      .map(([name, record]) => ({ name, description: index[name]!.description ?? "", archivedAt: record.archivedAt ?? 0, ...usageWire(record) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export interface SkillCuratorScheduleDeps {
  enabled(): boolean;
  everyDays(): number;
  lastActivityAt(): number;
  busy(): boolean;
  inUse?(): ReadonlySet<string>;
  root?: string;
  now?: () => number;
  log(line: string): void;
}

export function curatorPassDue(deps: SkillCuratorScheduleDeps): boolean {
  if (!deps.enabled() || deps.busy()) return false;
  const now = deps.now?.() ?? Date.now();
  if (now - deps.lastActivityAt() < IDLE_BEFORE_PASS_MS) return false;
  const usage = readUsageState(deps.root ?? skillsLibraryRoot());
  if ("error" in usage) return false;
  return !usage.lastPassAt || now - usage.lastPassAt >= deps.everyDays() * DAY_MS;
}

export function tickSkillCurator(deps: SkillCuratorScheduleDeps): void {
  if (!curatorPassDue(deps)) return;
  const result = runCuratorPass(deps.now?.() ?? Date.now(), deps.root ?? skillsLibraryRoot(), deps.inUse?.());
  if ("error" in result) deps.log(`[skill-curator] pass skipped: ${result.error}`);
  else deps.log(`[skill-curator] pass: ${result.checked} checked, ${result.markedStale} stale, ${result.archived} archived, ${result.reactivated} active again${result.errors.length ? `, errors: ${result.errors.join("; ")}` : ""}`);
}
