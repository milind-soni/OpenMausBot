// Stage (a) pure projection and per-bot effective execution parity verifier for skills.db.
// Reads the three existing JSON stores (per-bot private manifests, skills-library, workspace-skills) without mutating
// any JSON file on disk, projects them into disposable skills.db rows, and verifies per-bot effective resolution
// parity across (skill_name, winning_source, revision_id, skill_md_sha256, files_sha256, effective_enabled,
// review_state, resolved_file_path).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { normalizeSkillScope, skillInScopeForBot } from "../shared/workspace-skills.ts";
import { readDepartmentSkills } from "./department-skills.ts";
import { skillFolderDigest } from "./skill-folder.ts";
import { directoryEntryState, readReferenceFiles, skillReferencesSha256 } from "./skill-storage.ts";
import {
  libraryChiefChoices,
  libraryGrantFor,
  librarySkillDirectory,
  librarySkillFilePath,
  librarySkillOptOuts,
  readSkillLibraryIndex,
  skillsLibraryRoot,
  type SkillLibraryEntry,
} from "./skill-library.ts";
import { manifestFromFile, skillTarget, type SkillManifestEntry } from "./skills.ts";
import {
  makeSkillDbId,
  makeSkillRevisionId,
  openSkillsDb,
  skillsDbReason,
  type SkillDbAssignmentSource,
  type SkillDbOriginKind,
  type SkillDbReviewState,
  type SkillDbTargetKind,
} from "./skills-db.ts";
import { readWorkspaceIndex, workspaceSkillDir } from "./workspace-skills.ts";

export interface SkillsDbBotInput {
  id: string;
  section?: string | null;
  assignedSkills?: readonly string[];
  deviceIds?: readonly string[];
}

export interface SkillsDbProjectionOptions {
  /** Whether the shared skills-library feature is enabled for resolution (default true). */
  skillsLibraryEnabled?: boolean;
  now?: () => number;
}

/** What one bot would actually resolve and execute for a given skill name under either reader. */
export interface EffectiveBotSkillResolution {
  skillName: string;
  winningSource: SkillDbOriginKind;
  revisionId: string;
  skillMdSha256: string;
  filesSha256: string | null;
  effectiveEnabled: boolean;
  reviewState: SkillDbReviewState;
  resolvedFilePath: string;
}

export interface SkillsDbSyncCounts {
  skills: number;
  revisions: number;
  assignments: number;
  privateSkills: number;
  librarySkills: number;
  workspaceSkills: number;
}

export interface SkillsDbParityMismatch {
  botId: string;
  skillName: string;
  reason: "missing-in-db" | "extra-in-db" | "field-mismatch";
  json: EffectiveBotSkillResolution | null;
  db: EffectiveBotSkillResolution | null;
  differingFields: string[];
}

export interface SkillsDbParityReport {
  ok: boolean;
  botsChecked: number;
  skillsCompared: number;
  mismatches: SkillsDbParityMismatch[];
}

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readPrivateManifestForDir(botId: string, dataDir: string): Record<string, SkillManifestEntry> {
  const securePath = join(dataDir, "skill-state", botId, "skills.json");
  if (existsSync(securePath)) return manifestFromFile(securePath) ?? Object.create(null);

  // Read-only fallback matching server/skills.ts legacy manifest precedence without migrating or deleting files.
  const skillsRoot = join(dataDir, "workspaces", botId, "skills");
  if (directoryEntryState(skillsRoot) !== "directory") return Object.create(null);
  const legacyPath = join(skillsRoot, "skills.json");
  if (!existsSync(legacyPath) || !lstatSync(legacyPath).isFile()) return Object.create(null);
  const legacy = manifestFromFile(legacyPath);
  if (!legacy) return Object.create(null);
  const coerced: Record<string, SkillManifestEntry> = Object.create(null);
  for (const [name, entry] of Object.entries(legacy)) {
    const { appliedStageId: _appliedStageId, storageRevision: _storageRevision, ...visible } = entry;
    coerced[name] = { ...visible, enabled: false };
  }
  return coerced;
}

function privateSkillTargetForDir(botId: string, name: string, entry: SkillManifestEntry, dataDir: string): string {
  return skillTarget(join(dataDir, "workspaces", botId), name, entry);
}

function verifiedPrivateDirectory(botId: string, name: string, entry: SkillManifestEntry, dataDir: string): string | null {
  const skillsRoot = join(dataDir, "workspaces", botId, "skills");
  if (directoryEntryState(skillsRoot) !== "directory") return null;
  if (entry.storageRevision) {
    const revisions = join(skillsRoot, ".revisions");
    if (directoryEntryState(revisions) !== "directory") return null;
    const directory = join(revisions, entry.storageRevision);
    return directoryEntryState(directory) === "directory" ? directory : null;
  }
  const directory = join(skillsRoot, name);
  return directoryEntryState(directory) === "directory" ? directory : null;
}

function privateEntryIntact(botId: string, name: string, entry: SkillManifestEntry, dataDir: string): boolean {
  try {
    const directory = verifiedPrivateDirectory(botId, name, entry, dataDir);
    if (!directory) return false;
    const file = join(directory, "SKILL.md");
    if (!lstatSync(file).isFile()) return false;
    if (sha256Buffer(readFileSync(file)) !== entry.sha256) return false;
    if (entry.filesSha256 && skillFolderDigest(directory, entry.files ?? []) !== entry.filesSha256) return false;
    if (entry.referencesSha256) {
      const references = readReferenceFiles(directory);
      if (references === null || skillReferencesSha256(references) !== entry.referencesSha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function libraryEntryIntact(libraryRoot: string, entry: SkillLibraryEntry): boolean {
  try {
    const directory = librarySkillDirectory(libraryRoot, entry.name);
    const file = join(directory, "SKILL.md");
    if (!existsSync(file) || !lstatSync(file).isFile()) return false;
    if (sha256Buffer(readFileSync(file)) !== entry.sha256) return false;
    if (entry.filesSha256 && skillFolderDigest(directory, entry.files ?? []) !== entry.filesSha256) return false;
    return true;
  } catch {
    return false;
  }
}

function privateReviewState(entry: SkillManifestEntry, intact: boolean): SkillDbReviewState {
  if (!intact) return "tampered";
  return entry.enabled ? "private-enabled" : "private-disabled";
}

function libraryReviewState(entry: SkillLibraryEntry, intact: boolean): SkillDbReviewState {
  if (!intact) return "tampered";
  return entry.reviewState;
}

/** Projects all three JSON skill stores into `skills.db` inside one transaction without touching any JSON file. */
export function syncSkillsDbFromJsonStores(
  dataDir: string,
  bots: readonly SkillsDbBotInput[],
  options: SkillsDbProjectionOptions = {},
): SkillsDbSyncCounts {
  const now = (options.now ?? Date.now)();
  const db = openSkillsDb(dataDir);
  try {
    const libraryRoot = skillsLibraryRoot(dataDir);
    const libraryIndex = readSkillLibraryIndex(libraryRoot);
    const deptSkills = readDepartmentSkills(libraryRoot);
    const workspaceIndex = readWorkspaceIndex(dataDir);

    const counts: SkillsDbSyncCounts = {
      skills: 0,
      revisions: 0,
      assignments: 0,
      privateSkills: 0,
      librarySkills: 0,
      workspaceSkills: 0,
    };

    const insertSkill = db.prepare(`
      INSERT INTO skills (
        skill_id, name, origin_kind, owner_bot_id, current_revision_id,
        source, source_kind, enabled, every_bot, scope_json, bot_off_json,
        warnings_json, imported_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRevision = db.prepare(`
      INSERT OR REPLACE INTO skill_revisions (
        revision_id, skill_id, origin_kind, skill_md_sha256, files_sha256,
        version, description, review_state, intact, resolved_file_path, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFile = db.prepare(`
      INSERT OR REPLACE INTO skill_revision_files (revision_id, rel_path, executable)
      VALUES (?, ?, 0)
    `);
    const insertAssignment = db.prepare(`
      INSERT OR REPLACE INTO skill_assignments (
        skill_id, target_kind, target_id, assignment_source, source_department, enabled, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL)
    `);
    const upsertMeta = db.prepare(`
      INSERT OR REPLACE INTO skills_meta (key, value) VALUES (?, ?)
    `);

    const putAssignment = (
      skillId: string,
      targetKind: SkillDbTargetKind,
      targetId: string,
      assignmentSource: SkillDbAssignmentSource,
      sourceDepartment: string | null,
      enabled: boolean,
    ) => {
      insertAssignment.run(skillId, targetKind, targetId, assignmentSource, sourceDepartment, enabled ? 1 : 0);
      counts.assignments++;
    };

    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM skill_assignments");
      db.exec("DELETE FROM skill_revision_files");
      db.exec("DELETE FROM skill_revisions");
      db.exec("DELETE FROM skills");

      // 1. Per-bot private manifests (highest precedence)
      for (const bot of [...bots].sort((a, b) => a.id.localeCompare(b.id))) {
        const manifest = readPrivateManifestForDir(bot.id, dataDir);
        for (const name of Object.keys(manifest).sort()) {
          const entry = manifest[name]!;
          const directory = privateSkillTargetForDir(bot.id, name, entry, dataDir);
          const resolvedFilePath = join(directory, "SKILL.md");
          const intact = privateEntryIntact(bot.id, name, entry, dataDir);
          const filesSha256 = entry.filesSha256 ?? entry.referencesSha256 ?? null;
          const skillId = makeSkillDbId("private", name, bot.id);
          const revisionId = makeSkillRevisionId("private", entry.sha256, filesSha256, bot.id);
          const reviewState = privateReviewState(entry, intact);
          const effectiveEnabled = entry.enabled && intact;

          insertSkill.run(
            skillId, name, "private", bot.id, revisionId,
            entry.source, "bot", effectiveEnabled ? 1 : 0, 0,
            JSON.stringify({ allBots: false, departments: [], bots: [bot.id] }),
            "[]", JSON.stringify(entry.warnings), entry.importedAt, now,
          );
          insertRevision.run(
            revisionId, skillId, "private", entry.sha256, filesSha256,
            entry.package?.release ?? null, entry.description, reviewState, intact ? 1 : 0, resolvedFilePath, now,
          );
          insertFile.run(revisionId, "SKILL.md");
          for (const rel of entry.files ?? []) insertFile.run(revisionId, rel);
          putAssignment(skillId, "bot", bot.id, "private_owner", null, effectiveEnabled);

          counts.skills++;
          counts.revisions++;
          counts.privateSkills++;
        }
      }

      // 2. Shared skills-library (second precedence)
      for (const name of Object.keys(libraryIndex).sort()) {
        const entry = libraryIndex[name]!;
        const intact = libraryEntryIntact(libraryRoot, entry);
        const filesSha256 = entry.filesSha256 ?? null;
        const resolvedFilePath = librarySkillFilePath(name, libraryRoot);
        const skillId = makeSkillDbId("library", name);
        const revisionId = makeSkillRevisionId("library", entry.sha256, filesSha256);
        const reviewState = libraryReviewState(entry, intact);
        const enabled = entry.reviewState === "approved" && intact;

        insertSkill.run(
          skillId, name, "library", "", revisionId,
          entry.source, "local", enabled ? 1 : 0, entry.everyBot === true ? 1 : 0,
          JSON.stringify({ allBots: entry.everyBot === true, departments: deptSkills.withSkill(name), bots: [] }),
          "[]", JSON.stringify(entry.warnings), entry.importedAt, now,
        );
        insertRevision.run(
          revisionId, skillId, "library", entry.sha256, filesSha256,
          entry.package?.release ?? entry.version ?? null, entry.description, reviewState, intact ? 1 : 0, resolvedFilePath, now,
        );
        insertFile.run(revisionId, "SKILL.md");
        for (const rel of entry.files ?? []) insertFile.run(revisionId, rel);

        if (entry.everyBot === true) {
          putAssignment(skillId, "all_bots", "*", "every_bot", null, true);
        }
        for (const dept of deptSkills.withSkill(name)) {
          putAssignment(skillId, "department", dept, "department", dept, true);
        }

        counts.skills++;
        counts.revisions++;
        counts.librarySkills++;
      }

      // Per-bot library grants, opt-outs, and chief overrides
      for (const bot of [...bots].sort((a, b) => a.id.localeCompare(b.id))) {
        const assigned = new Set(bot.assignedSkills ?? []);
        const optOuts = librarySkillOptOuts(bot.id, dataDir);
        const chief = libraryChiefChoices(bot.id, dataDir);
        for (const name of Object.keys(libraryIndex).sort()) {
          const skillId = makeSkillDbId("library", name);
          if (assigned.has(name)) putAssignment(skillId, "bot", bot.id, "explicit", null, true);
          if (optOuts.has(name)) putAssignment(skillId, "bot", bot.id, "opt_out", null, false);
          const choice = chief.get(name);
          if (choice !== undefined) {
            putAssignment(skillId, "bot", bot.id, choice ? "chief_on" : "chief_off", null, choice);
          }
        }
      }

      // 3. Workspace skills (third precedence)
      for (const name of Object.keys(workspaceIndex).sort()) {
        const entry = workspaceIndex[name]!;
        const scope = normalizeSkillScope(entry.scope);
        const resolvedFilePath = join(workspaceSkillDir(name, dataDir), "SKILL.md");
        const intact = existsSync(resolvedFilePath);
        const filesSha256 = entry.filesSha256 ?? null;
        const skillId = makeSkillDbId("workspace", name);
        const revisionId = makeSkillRevisionId("workspace", entry.sha256, filesSha256);
        const reviewState: SkillDbReviewState = entry.enabled ? "workspace-enabled" : "workspace-disabled";

        insertSkill.run(
          skillId, name, "workspace", "", revisionId,
          entry.source, entry.sourceKind, entry.enabled ? 1 : 0, scope.allBots ? 1 : 0,
          JSON.stringify(scope), JSON.stringify(entry.botOff),
          JSON.stringify(entry.warnings), entry.importedAt, now,
        );
        insertRevision.run(
          revisionId, skillId, "workspace", entry.sha256, filesSha256,
          entry.version ?? null, entry.description, reviewState, intact ? 1 : 0, resolvedFilePath, now,
        );
        insertFile.run(revisionId, "SKILL.md");
        for (const rel of entry.files) insertFile.run(revisionId, rel);

        if (scope.allBots) putAssignment(skillId, "all_bots", "*", "workspace_scope", null, true);
        for (const dept of scope.departments) putAssignment(skillId, "department", dept, "workspace_scope", dept, true);
        for (const botId of scope.bots) putAssignment(skillId, "bot", botId, "workspace_scope", null, true);
        for (const devId of scope.devices ?? []) putAssignment(skillId, "device", devId, "workspace_scope", null, true);
        for (const botId of entry.botOff) putAssignment(skillId, "bot", botId, "workspace_bot_off", null, false);

        counts.skills++;
        counts.revisions++;
        counts.workspaceSkills++;
      }

      upsertMeta.run("last_sync_at", String(now));
      upsertMeta.run("last_sync_counts", JSON.stringify(counts));
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }

    return counts;
  } finally {
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {}
    try { db.close(); } catch {}
  }
}

/** Non-throwing shadow projection wrapper: stage (a) never disrupts live user paths if SQLite fails or is newer. */
export function trySyncSkillsDbFromJsonStores(
  dataDir: string,
  bots: readonly SkillsDbBotInput[],
  options: SkillsDbProjectionOptions = {},
): { ok: true; counts: SkillsDbSyncCounts } | { ok: false; reason: string } {
  try {
    return { ok: true, counts: syncSkillsDbFromJsonStores(dataDir, bots, options) };
  } catch (error) {
    return { ok: false, reason: skillsDbReason(error) };
  }
}

/** Resolves what one bot would actually execute directly from the three JSON stores (production precedence). */
export function resolveEffectiveBotSkillsFromJson(
  dataDir: string,
  bot: SkillsDbBotInput,
  options: SkillsDbProjectionOptions = {},
): EffectiveBotSkillResolution[] {
  const out: EffectiveBotSkillResolution[] = [];
  const seen = new Set<string>();

  // Tier 1: private manifest (even disabled entries claim the name and shadow lower tiers)
  const manifest = readPrivateManifestForDir(bot.id, dataDir);
  for (const name of Object.keys(manifest).sort()) {
    const entry = manifest[name]!;
    const directory = privateSkillTargetForDir(bot.id, name, entry, dataDir);
    const intact = privateEntryIntact(bot.id, name, entry, dataDir);
    const filesSha256 = entry.filesSha256 ?? entry.referencesSha256 ?? null;
    seen.add(name);
    out.push({
      skillName: name,
      winningSource: "private",
      revisionId: makeSkillRevisionId("private", entry.sha256, filesSha256, bot.id),
      skillMdSha256: entry.sha256,
      filesSha256,
      effectiveEnabled: entry.enabled && intact,
      reviewState: privateReviewState(entry, intact),
      resolvedFilePath: join(directory, "SKILL.md"),
    });
  }

  // Tier 2: skills-library (when feature is enabled; disabled/tampered granted entries still shadow workspace)
  if (options.skillsLibraryEnabled !== false) {
    const libraryRoot = skillsLibraryRoot(dataDir);
    const libraryIndex = readSkillLibraryIndex(libraryRoot);
    const grant = libraryGrantFor({ id: bot.id, section: bot.section ?? undefined }, bot.assignedSkills ?? [], { dataDir });
    for (const name of Object.keys(libraryIndex).sort()) {
      if (seen.has(name)) continue;
      const entry = libraryIndex[name]!;
      if (grant(entry) === null) continue;
      const intact = libraryEntryIntact(libraryRoot, entry);
      const filesSha256 = entry.filesSha256 ?? null;
      seen.add(name);
      out.push({
        skillName: name,
        winningSource: "library",
        revisionId: makeSkillRevisionId("library", entry.sha256, filesSha256),
        skillMdSha256: entry.sha256,
        filesSha256,
        effectiveEnabled: entry.reviewState === "approved" && intact,
        reviewState: libraryReviewState(entry, intact),
        resolvedFilePath: librarySkillFilePath(name, libraryRoot),
      });
    }
  }

  // Tier 3: workspace-skills (applies to in-scope skills not shadowed by private or library)
  const workspaceIndex = readWorkspaceIndex(dataDir);
  for (const name of Object.keys(workspaceIndex).sort()) {
    if (seen.has(name)) continue;
    const entry = workspaceIndex[name]!;
    const scope = normalizeSkillScope(entry.scope);
    if (!skillInScopeForBot(scope, bot, bot.deviceIds ?? [])) continue;
    const resolvedFilePath = join(workspaceSkillDir(name, dataDir), "SKILL.md");
    const intact = existsSync(resolvedFilePath);
    const filesSha256 = entry.filesSha256 ?? null;
    seen.add(name);
    out.push({
      skillName: name,
      winningSource: "workspace",
      revisionId: makeSkillRevisionId("workspace", entry.sha256, filesSha256),
      skillMdSha256: entry.sha256,
      filesSha256,
      effectiveEnabled: entry.enabled && intact && !entry.botOff.includes(bot.id),
      reviewState: entry.enabled ? "workspace-enabled" : "workspace-disabled",
      resolvedFilePath,
    });
  }

  return out.sort((a, b) => a.skillName.localeCompare(b.skillName));
}

interface SkillDbJoinRow {
  skill_id: string;
  name: string;
  origin_kind: SkillDbOriginKind;
  enabled: number;
  every_bot: number;
  revision_id: string;
  skill_md_sha256: string;
  files_sha256: string | null;
  review_state: SkillDbReviewState;
  intact: number;
  resolved_file_path: string;
}

interface AssignmentRow {
  skill_id: string;
  target_kind: SkillDbTargetKind;
  target_id: string;
  assignment_source: SkillDbAssignmentSource;
}

/** Resolves what one bot would actually execute purely from skills.db SQL tables (same production precedence). */
export function resolveEffectiveBotSkillsFromDb(
  db: DatabaseSync,
  bot: SkillsDbBotInput,
  options: SkillsDbProjectionOptions = {},
): EffectiveBotSkillResolution[] {
  const out: EffectiveBotSkillResolution[] = [];
  const seen = new Set<string>();
  const section = bot.section?.trim() ?? "";
  const deviceSet = new Set(bot.deviceIds ?? []);

  const fetchPrivateForBot = db.prepare(`
    SELECT
      s.skill_id, s.name, s.origin_kind, s.enabled, s.every_bot,
      r.revision_id, r.skill_md_sha256, r.files_sha256,
      r.review_state, r.intact, r.resolved_file_path
    FROM skills s
    JOIN skill_revisions r ON r.revision_id = s.current_revision_id
    WHERE s.origin_kind = 'private' AND s.owner_bot_id = ?
    ORDER BY s.name ASC
  `);

  const fetchSharedByOrigin = db.prepare(`
    SELECT
      s.skill_id, s.name, s.origin_kind, s.enabled, s.every_bot,
      r.revision_id, r.skill_md_sha256, r.files_sha256,
      r.review_state, r.intact, r.resolved_file_path
    FROM skills s
    JOIN skill_revisions r ON r.revision_id = s.current_revision_id
    WHERE s.origin_kind = ?
    ORDER BY s.name ASC
  `);

  const fetchAssignments = db.prepare(`
    SELECT skill_id, target_kind, target_id, assignment_source
    FROM skill_assignments
    WHERE revoked_at IS NULL
  `);

  const assignmentsBySkill = new Map<string, AssignmentRow[]>();
  for (const row of fetchAssignments.all() as unknown as AssignmentRow[]) {
    const list = assignmentsBySkill.get(row.skill_id);
    if (list) list.push(row);
    else assignmentsBySkill.set(row.skill_id, [row]);
  }

  // Tier 1: private
  for (const row of fetchPrivateForBot.all(bot.id) as unknown as SkillDbJoinRow[]) {
    seen.add(row.name);
    out.push({
      skillName: row.name,
      winningSource: "private",
      revisionId: row.revision_id,
      skillMdSha256: row.skill_md_sha256,
      filesSha256: row.files_sha256,
      effectiveEnabled: row.enabled === 1 && row.intact === 1,
      reviewState: row.review_state,
      resolvedFilePath: row.resolved_file_path,
    });
  }

  // Tier 2: library
  if (options.skillsLibraryEnabled !== false) {
    for (const row of fetchSharedByOrigin.all("library") as unknown as SkillDbJoinRow[]) {
      if (seen.has(row.name)) continue;
      const rows = assignmentsBySkill.get(row.skill_id) ?? [];
      const hasExplicit = rows.some((a) => a.assignment_source === "explicit" && a.target_kind === "bot" && a.target_id === bot.id);
      const hasOptOut = rows.some((a) => a.assignment_source === "opt_out" && a.target_kind === "bot" && a.target_id === bot.id);
      const chiefOn = rows.some((a) => a.assignment_source === "chief_on" && a.target_kind === "bot" && a.target_id === bot.id);
      const chiefOff = rows.some((a) => a.assignment_source === "chief_off" && a.target_kind === "bot" && a.target_id === bot.id);
      const hasEveryBot = rows.some((a) => a.assignment_source === "every_bot");
      const hasDept = Boolean(section) && rows.some((a) => a.assignment_source === "department" && a.target_kind === "department" && a.target_id === section);

      const granted = hasExplicit
        ? true
        : hasOptOut
          ? false
          : chiefOn
            ? true
            : chiefOff
              ? false
              : hasEveryBot || hasDept;
      if (!granted) continue;

      seen.add(row.name);
      out.push({
        skillName: row.name,
        winningSource: "library",
        revisionId: row.revision_id,
        skillMdSha256: row.skill_md_sha256,
        filesSha256: row.files_sha256,
        effectiveEnabled: row.review_state === "approved" && row.intact === 1,
        reviewState: row.review_state,
        resolvedFilePath: row.resolved_file_path,
      });
    }
  }

  // Tier 3: workspace
  for (const row of fetchSharedByOrigin.all("workspace") as unknown as SkillDbJoinRow[]) {
    if (seen.has(row.name)) continue;
    const rows = assignmentsBySkill.get(row.skill_id) ?? [];
    const inScope = rows.some((a) =>
      a.assignment_source === "workspace_scope" && (
        a.target_kind === "all_bots"
        || (a.target_kind === "bot" && a.target_id === bot.id)
        || (a.target_kind === "department" && Boolean(section) && a.target_id === section)
        || (a.target_kind === "device" && deviceSet.has(a.target_id))
      ),
    );
    if (!inScope) continue;
    const botOff = rows.some((a) => a.assignment_source === "workspace_bot_off" && a.target_kind === "bot" && a.target_id === bot.id);

    seen.add(row.name);
    out.push({
      skillName: row.name,
      winningSource: "workspace",
      revisionId: row.revision_id,
      skillMdSha256: row.skill_md_sha256,
      filesSha256: row.files_sha256,
      effectiveEnabled: row.enabled === 1 && row.intact === 1 && !botOff,
      reviewState: row.review_state,
      resolvedFilePath: row.resolved_file_path,
    });
  }

  return out.sort((a, b) => a.skillName.localeCompare(b.skillName));
}

const COMPARED_FIELDS: ReadonlyArray<keyof EffectiveBotSkillResolution> = [
  "winningSource",
  "revisionId",
  "skillMdSha256",
  "filesSha256",
  "effectiveEnabled",
  "reviewState",
  "resolvedFilePath",
];

/** Compares what every bot would actually execute under the JSON stores vs skills.db. Never mutates JSON files. */
export function verifySkillsDbParity(
  dataDir: string,
  bots: readonly SkillsDbBotInput[],
  options: SkillsDbProjectionOptions = {},
): SkillsDbParityReport {
  const db = openSkillsDb(dataDir);
  try {
    const mismatches: SkillsDbParityMismatch[] = [];
    let skillsCompared = 0;

    for (const bot of bots) {
      const jsonList = resolveEffectiveBotSkillsFromJson(dataDir, bot, options);
      const dbList = resolveEffectiveBotSkillsFromDb(db, bot, options);
      const jsonByName = new Map(jsonList.map((item) => [item.skillName, item]));
      const dbByName = new Map(dbList.map((item) => [item.skillName, item]));
      const allNames = [...new Set([...jsonByName.keys(), ...dbByName.keys()])].sort();

      for (const skillName of allNames) {
        skillsCompared++;
        const j = jsonByName.get(skillName) ?? null;
        const d = dbByName.get(skillName) ?? null;
        if (!j && d) {
          mismatches.push({ botId: bot.id, skillName, reason: "extra-in-db", json: null, db: d, differingFields: [] });
          continue;
        }
        if (j && !d) {
          mismatches.push({ botId: bot.id, skillName, reason: "missing-in-db", json: j, db: null, differingFields: [] });
          continue;
        }
        if (j && d) {
          const differingFields = COMPARED_FIELDS.filter((field) => j[field] !== d[field]);
          if (differingFields.length) {
            mismatches.push({ botId: bot.id, skillName, reason: "field-mismatch", json: j, db: d, differingFields });
          }
        }
      }
    }

    return {
      ok: mismatches.length === 0,
      botsChecked: bots.length,
      skillsCompared,
      mismatches,
    };
  } finally {
    try { db.close(); } catch {}
  }
}
