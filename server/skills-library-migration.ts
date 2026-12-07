// Per-bot skill copies move into the shared library; originals are archived write-once, and a manifest entry is dropped only after its archive and assignment are durable.
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { readDepartmentSkills } from "./department-skills.ts";
import { skillFolderDigest } from "./skill-folder.ts";
import {
  installLibrarySkill,
  libraryArchiveDirectory,
  libraryGrantFor,
  librarySkillDirectory,
  listLibrarySkills,
  readSkillLibraryIndex,
  skillsLibraryRoot,
  type LibraryBot,
  type SkillLibraryEntry,
} from "./skill-library.ts";
import {
  listMigratableSkills,
  readManifest,
  removeManifestEntry,
  skillManifestEntrySchema,
  syncSkillLinks,
  writeManifest,
  type SkillManifestEntry,
} from "./skills.ts";
import { skillRenameRecoveryPending } from "./skill-rename-recovery.ts";
import { directoryEntryState, entryExistsWithoutFollowing } from "./skill-storage.ts";
import { workspaceDir } from "./workspace.ts";
import { isSkillName } from "../shared/skill-md.ts";

/** Re-creates a private entry for a copy the library archived; an existing entry with other content wins. */
export function restoreManifestEntry(botId: string, name: string, entry: SkillManifestEntry): { restored: true } | { error: string } {
  if (!isSkillName(name)) return { error: "invalid skill name" };
  const parsed = skillManifestEntrySchema.safeParse(entry);
  if (!parsed.success) return { error: "the restored skill entry is invalid" };
  const manifest = readManifest(botId);
  const existing = manifest[name];
  if (existing) {
    if (existing.sha256 !== parsed.data.sha256) return { error: `skill "${name}" already exists with different content` };
    if (!existing.storageRevision) return { restored: true };
    // The restored directory replaces the revision the interrupted migration archived.
    const { storageRevision: _storageRevision, ...withoutRevision } = existing;
    manifest[name] = withoutRevision;
    writeManifest(botId, manifest);
    return { restored: true };
  }
  manifest[name] = parsed.data;
  writeManifest(botId, manifest);
  return { restored: true };
}

export interface SkillMigrationOutcome {
  botId: string;
  name: string;
  outcome: "migrated" | "deduplicated" | "skipped";
  detail?: string;
}

export interface SkillsMigrationReport {
  ranAt: string;
  outcomes: SkillMigrationOutcome[];
  assignments: Record<string, string[]>;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function archiveSkillDirectory(source: string, archive: string, expectSha256: string): void {
  mkdirSync(dirname(archive), { recursive: true, mode: 0o700 });
  let destination = archive;
  if (existsSync(destination)) {
    const stem = `${archive}.${expectSha256}`;
    destination = stem;
    let suffix = 1;
    while (existsSync(destination)) destination = `${stem}.${suffix++}`;
  }
  try {
    renameSync(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(source, destination, { recursive: true, force: false, errorOnExist: true });
  }
  const archived = readFileSync(join(destination, "SKILL.md"), "utf8");
  if (sha256Hex(archived) !== expectSha256) {
    throw new Error("the archived copy does not match the reviewed sha256");
  }
}

export function migrateBotSkillsToLibrary(botId: string, root: string = skillsLibraryRoot()): SkillsMigrationReport {
  if (skillRenameRecoveryPending(root)) throw new Error("skill rename recovery is unresolved");
  const outcomes: SkillMigrationOutcome[] = [];
  const assigned: string[] = [];
  for (const copy of listMigratableSkills(botId)) {
    if (!copy.intact || !copy.directory) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "stored SKILL.md is missing or changed after review" });
      continue;
    }
    try {
      if (readdirSync(copy.directory).some((name) => name !== "SKILL.md")) {
        outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "skill has auxiliary files — keeping its complete private directory" });
        continue;
      }
    } catch {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "could not inspect the private skill directory" });
      continue;
    }
    let instructions: string;
    try {
      instructions = readFileSync(join(copy.directory, "SKILL.md"), "utf8");
    } catch (error) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `could not read the stored SKILL.md: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (sha256Hex(instructions) !== copy.sha256) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: "stored SKILL.md changed after review" });
      continue;
    }
    const existing = readSkillLibraryIndex(root)[copy.name];
    if (existing?.reviewState === "approved" && !listLibrarySkills(root).find((skill) => skill.name === copy.name)?.enabled) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `the library copy of "${copy.name}" changed after review — repair or retire it before migrating` });
      continue;
    }
    if (existing && existing.sha256 !== copy.sha256) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `the library already has a different "${copy.name}" — rename one of them` });
      continue;
    }
    // The entry's review state is shared: deduplicating a copy whose on/off differs would flip that bot's switch.
    if (existing && (existing.reviewState === "approved") !== copy.enabled) {
      outcomes.push({
        botId,
        name: copy.name,
        outcome: "skipped",
        detail: `the library "${copy.name}" is ${existing.reviewState === "approved" ? "enabled" : "disabled"} while this bot had it ${copy.enabled ? "enabled" : "disabled"} — align them before migrating`,
      });
      continue;
    }
    if (!existing) {
      const installed = installLibrarySkill({
        name: copy.name,
        description: copy.description,
        instructions,
        source: copy.source,
        license: copy.license,
        compatibility: copy.compatibility,
        reviewState: copy.enabled ? "approved" : "disabled",
        package: copy.package,
        root,
      });
      if ("error" in installed) {
        outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: installed.error });
        continue;
      }
      outcomes.push({ botId, name: copy.name, outcome: "migrated" });
    } else {
      outcomes.push({ botId, name: copy.name, outcome: "deduplicated", detail: "identical sha256 already in the library" });
    }
    // The manifest entry is the only re-readable record: the assignment must be durable (pending file) before it goes.
    try {
      const pendingAssignments = readPendingAssignments(root);
      if (copy.enabled) writePendingAssignments({
        ...pendingAssignments,
        [botId]: [...new Set([...(pendingAssignments[botId] ?? []), ...assigned, copy.name])].sort(),
      }, root);
    } catch (error) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `could not record the assignment durably: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    try {
      archiveSkillDirectory(copy.directory, libraryArchiveDirectory(root, botId, copy.name), copy.sha256);
    } catch (error) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: `archiving failed: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const removed = removeManifestEntry(botId, copy.name, copy.sha256);
    if ("error" in removed) {
      outcomes.push({ botId, name: copy.name, outcome: "skipped", detail: removed.error });
      continue;
    }
    // A disabled copy assigns nothing: nobody gains a skill they never turned on.
    if (copy.enabled) assigned.push(copy.name);
  }
  return { ranAt: new Date().toISOString(), outcomes, assignments: assigned.length ? { [botId]: assigned } : {} };
}

export function pendingAssignmentsPath(root: string = skillsLibraryRoot()): string {
  return join(root, "pending-assignments.json");
}

export function readPendingAssignments(root: string = skillsLibraryRoot()): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pendingAssignmentsPath(root), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string[]> = {};
    for (const [botId, names] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(names) && names.every((name) => typeof name === "string")) result[botId] = [...names];
    }
    return result;
  } catch {
    return {};
  }
}

export function writePendingAssignments(assignments: Record<string, string[]>, root: string = skillsLibraryRoot()): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(pendingAssignmentsPath(root), `${JSON.stringify(assignments, null, 2)}\n`, { mode: 0o600 });
}

export function runSkillsLibraryBootSweep(options: {
  bots: readonly { id: string; assignedSkills?: string[] }[];
  patch?: (botId: string, assignedSkills: string[]) => void;
  root?: string;
}): SkillsMigrationReport {
  const root = options.root ?? skillsLibraryRoot();
  if (skillRenameRecoveryPending(root)) throw new Error("skill rename recovery is unresolved");
  const outcomes: SkillMigrationOutcome[] = [];
  const assignments: Record<string, string[]> = {};
  const pending = options.patch ? readPendingAssignments(root) : {};
  for (const bot of options.bots) {
    const report = migrateBotSkillsToLibrary(bot.id, root);
    outcomes.push(...report.outcomes);
    const current = bot.assignedSkills ?? [];
    const merged = [...new Set([...(pending[bot.id] ?? []), ...(report.assignments[bot.id] ?? []), ...current])].sort();
    const changed = merged.length !== current.length || merged.some((name, index) => name !== current[index]);
    if (!changed) continue;
    if (options.patch) options.patch(bot.id, merged);
    assignments[bot.id] = merged;
  }
  if (options.patch && (Object.keys(pending).length || Object.keys(readPendingAssignments(root)).length)) {
    writePendingAssignments({}, root);
  }
  return { ranAt: new Date().toISOString(), outcomes, assignments };
}

export interface SkillRestoreOutcome {
  botId: string;
  name: string;
  outcome: "restored" | "skipped";
  detail?: string;
}

export interface SkillsRollbackReport {
  ranAt: string;
  outcomes: SkillRestoreOutcome[];
}

/** The extra slots archiveSkillDirectory makes when a bot archives the same name twice. */
const ARCHIVE_SLOT_SUFFIX = /\.[a-f0-9]{64}(?:\.\d+)?$/;

/** Archive slots a rollback already put back, by bot. The slots stay where they are (write-once); a skill the person
 * deletes after it was put back must not come back at the next boot. A later migration archives into a new slot. */
const RESTORED_SLOTS_FILE = "restored-archive-slots.json";

function restoredSlots(root: string): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, RESTORED_SLOTS_FILE), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string[]] =>
      Array.isArray(entry[1]) && entry[1].every((slot) => typeof slot === "string")));
  } catch {
    return {};
  }
}

function markSlotsRestored(root: string, botId: string, slots: readonly string[]): void {
  const all = restoredSlots(root);
  const done = new Set(all[botId] ?? []);
  if (slots.every((slot) => done.has(basename(slot)))) return;
  for (const slot of slots) done.add(basename(slot));
  try {
    writeFileAtomic(join(root, RESTORED_SLOTS_FILE), `${JSON.stringify({ ...all, [botId]: [...done].sort() }, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    console.error(`[skills-library] could not record restored archive slots: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function archivedCopies(root: string, botId: string): Map<string, string[]> {
  const copies = new Map<string, string[]>();
  const restored = new Set(restoredSlots(root)[botId] ?? []);
  let slots: string[];
  try {
    slots = readdirSync(join(root, "archive", botId), { withFileTypes: true })
      .filter((slot) => slot.isDirectory())
      .map((slot) => slot.name);
  } catch {
    return copies;
  }
  for (const slot of slots.sort()) {
    if (restored.has(slot)) continue;
    const name = slot.replace(ARCHIVE_SLOT_SUFFIX, "");
    if (!isSkillName(name)) continue;
    copies.set(name, [...(copies.get(name) ?? []), join(root, "archive", botId, slot)]);
  }
  return copies;
}

function copyMatches(directory: string, entry: Pick<SkillLibraryEntry, "sha256" | "files" | "filesSha256">): boolean {
  try {
    if (sha256Hex(readFileSync(join(directory, "SKILL.md"), "utf8")) !== entry.sha256) return false;
  } catch {
    return false;
  }
  return !entry.filesSha256 || skillFolderDigest(directory, entry.files ?? []) === entry.filesSha256;
}

/** The shared entry supplies everything the private entry carried except the bot's own switch. */
function libraryManifestEntry(entry: SkillLibraryEntry): SkillManifestEntry {
  return {
    description: entry.description,
    enabled: entry.reviewState === "approved",
    source: entry.source,
    sha256: entry.sha256,
    importedAt: entry.importedAt,
    warnings: [...entry.warnings],
    skippedFiles: [...entry.skippedFiles],
    ...(entry.license ? { license: entry.license } : {}),
    ...(entry.compatibility ? { compatibility: entry.compatibility } : {}),
    ...(entry.files?.length ? { files: [...entry.files] } : {}),
    ...(entry.filesSha256 ? { filesSha256: entry.filesSha256 } : {}),
    ...(entry.github ? { github: { ...entry.github } } : {}),
    ...(entry.package ? { package: { ...entry.package } } : {}),
  };
}

function adoptSkillDirectory(source: string, skillsRoot: string, name: string): string {
  if (directoryEntryState(skillsRoot) === "missing") mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  if (directoryEntryState(skillsRoot) !== "directory") throw new Error("the workspace skills path is not a directory");
  const target = join(skillsRoot, name);
  const staged = join(skillsRoot, `.restore-${name}-${randomUUID()}`);
  try {
    cpSync(source, staged, { recursive: true, force: false, errorOnExist: true });
    if (entryExistsWithoutFollowing(target)) throw new Error("the skill path appeared during the restore");
    renameSync(staged, target);
    return target;
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

/** Puts back the copies a switched-off library would otherwise hide: archived ones, then approved ones the bot has. */
export function restoreBotSkillsFromLibrary(
  bot: LibraryBot & { assignedSkills?: readonly string[] },
  root: string = skillsLibraryRoot(),
  archivedOnly = false,
): SkillsRollbackReport {
  const outcomes: SkillRestoreOutcome[] = [];
  const index = readSkillLibraryIndex(root);
  const grant = libraryGrantFor(bot, bot.assignedSkills ?? [], { departments: readDepartmentSkills(root) });
  const skillsRoot = join(workspaceDir(bot.id), "skills");
  const pending = new Set(readPendingAssignments(root)[bot.id] ?? []);
  const wanted = (name: string) => pending.has(name) || grant({ name, everyBot: index[name]?.everyBot }) !== null;
  const skip = (name: string, detail: string) => outcomes.push({ botId: bot.id, name, outcome: "skipped", detail });
  const restore = (name: string, source: string, entry: SkillManifestEntry) => {
    const target = adoptSkillDirectory(source, skillsRoot, name);
    let written: ReturnType<typeof restoreManifestEntry>;
    try {
      written = restoreManifestEntry(bot.id, name, entry);
    } catch (error) {
      rmSync(target, { recursive: true, force: true });
      throw error;
    }
    if ("error" in written) {
      rmSync(target, { recursive: true, force: true });
      throw new Error(written.error);
    }
    let detail: string | undefined;
    try {
      syncSkillLinks(bot.id);
    } catch (error) {
      detail = `The private copy was restored, but native links could not be synchronized: ${error instanceof Error ? error.message : String(error)}`;
    }
    outcomes.push({ botId: bot.id, name, outcome: "restored", ...(detail ? { detail } : {}) });
  };

  const copies = archivedCopies(root, bot.id);
  for (const [name, slots] of copies) {
    try {
      const skillState = readManifest(bot.id)[name];
      if (skillState) {
        // A crash between archiving and dropping the manifest entry: the directory is the only thing missing.
        if (entryExistsWithoutFollowing(join(skillsRoot, name))) { markSlotsRestored(root, bot.id, slots); continue; }
        const slot = slots.find((candidate) => copyMatches(candidate, skillState));
        if (!slot) {
          skip(name, "the archived copy no longer matches this bot's entry");
          continue;
        }
        restore(name, slot, skillState);
        markSlotsRestored(root, bot.id, slots);
        continue;
      }
      const library = index[name];
      if (!library) {
        skip(name, "the library no longer has this skill");
        continue;
      }
      if (!wanted(name)) {
        skip(name, "the skill is not assigned to this bot");
        continue;
      }
      if (entryExistsWithoutFollowing(join(skillsRoot, name))) {
        skip(name, "a private skill with this name is already in place");
        continue;
      }
      const slot = slots.find((candidate) => copyMatches(candidate, library));
      if (slot) {
        restore(name, slot, libraryManifestEntry(library));
        markSlotsRestored(root, bot.id, slots);
        continue;
      }
      if (library.reviewState !== "approved") {
        skip(name, "the library copy is switched off");
        continue;
      }
      if (!copyMatches(librarySkillDirectory(root, name), library)) {
        skip(name, "the library copy changed after review");
        continue;
      }
      restore(name, librarySkillDirectory(root, name), libraryManifestEntry(library));
      markSlotsRestored(root, bot.id, slots);
    } catch (error) {
      skip(name, error instanceof Error ? error.message : String(error));
    }
  }

  // A boot sweep only undoes a migration. A skill assigned while the library was off has no copy to put back, and the
  // library's off state must leave it unserved.
  if (!archivedOnly) {
    for (const [name, library] of Object.entries(index)) {
      if (copies.has(name) || library.reviewState !== "approved" || !wanted(name)) continue;
      if (readManifest(bot.id)[name] || entryExistsWithoutFollowing(join(skillsRoot, name))) continue;
      try {
        if (!copyMatches(librarySkillDirectory(root, name), library)) {
          skip(name, "the library copy changed after review");
          continue;
        }
        restore(name, librarySkillDirectory(root, name), libraryManifestEntry(library));
      } catch (error) {
        skip(name, error instanceof Error ? error.message : String(error));
      }
    }
  }
  return { ranAt: new Date().toISOString(), outcomes };
}

export function runSkillsLibraryRollbackSweep(options: {
  bots: readonly { id: string; assignedSkills?: readonly string[] }[];
  root?: string;
}): SkillsRollbackReport {
  const outcomes: SkillRestoreOutcome[] = [];
  for (const bot of options.bots) outcomes.push(...restoreBotSkillsFromLibrary(bot, options.root, true).outcomes);
  return { ranAt: new Date().toISOString(), outcomes };
}

export function botIdsWithSkillState(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, "skill-state"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
