import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, renameSync } from "node:fs";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR, type AppConfig } from "./config.ts";
import { githubSkillOriginSchema, skillFolderDigest, skillFolderRecordSchema, writeSkillFolder } from "./skill-folder.ts";
import { entryExistsWithoutFollowing } from "./skill-storage.ts";
import type { GitHubSkillOrigin } from "../shared/skill-import.ts";
import { disableModelInvocationFromSkillMd, isSkillName, parseSkillMd, readSkillFrontmatter, replaceSkillFrontmatterName, SKILL_FILE_MAX_BYTES, SKILL_FRONTMATTER } from "../shared/skill-md.ts";
import type { SkillPackageStamp } from "./skills.ts";
import { replaySkillRenameRecovery, skillRenameRecoveryPending, writeSkillRenameRecovery, type RenameRecoveryBot, type SkillRenameRecovery } from "./skill-rename-recovery.ts";
import { DEPARTMENT_SKILLS_FILE, parseDepartmentAssignments, readDepartmentSkills, setSkillDepartments, type DepartmentSkills } from "./department-skills.ts";

export function skillsLibraryEnabled(cfg: AppConfig): boolean {
  return cfg.features?.skillsLibrary === true;
}

export interface SkillManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  defaultEnabled: boolean;
  triggerTerms: string[];
  requiredCapabilities: string[];
}

export interface BundledSkill {
  manifest: SkillManifest;
  instructions: string;
  directory: string;
}

const SAFE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function strings(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim())
    ? value.map((item) => item.trim())
    : null;
}

export function parseSkillManifest(value: unknown, directory: string): SkillManifest {
  if (!value || typeof value !== "object") throw new Error(`${directory}/manifest.json is invalid`);
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id : "";
  const triggerTerms = strings(raw.triggerTerms);
  const requiredCapabilities = strings(raw.requiredCapabilities);
  if (!SAFE_ID.test(id) || id !== basename(directory)) throw new Error(`${directory}/manifest.json has an invalid id`);
  if (typeof raw.name !== "string" || !raw.name.trim()) throw new Error(`${directory}/manifest.json has no name`);
  if (typeof raw.version !== "string" || !/^\d+\.\d+\.\d+$/.test(raw.version)) throw new Error(`${directory}/manifest.json has an invalid version`);
  if (typeof raw.description !== "string" || !raw.description.trim()) throw new Error(`${directory}/manifest.json has no description`);
  if (typeof raw.defaultEnabled !== "boolean") throw new Error(`${directory}/manifest.json has no defaultEnabled flag`);
  if (!triggerTerms?.length) throw new Error(`${directory}/manifest.json has no trigger terms`);
  if (!requiredCapabilities) throw new Error(`${directory}/manifest.json has invalid capabilities`);
  return {
    id,
    name: raw.name.trim(),
    version: raw.version,
    description: raw.description.trim(),
    defaultEnabled: raw.defaultEnabled,
    triggerTerms,
    requiredCapabilities,
  };
}

function loadSkillDirectory(directory: string): BundledSkill | null {
  const manifestPath = join(directory, "manifest.json");
  const skillPath = join(directory, "SKILL.md");
  if (!existsSync(manifestPath) || !existsSync(skillPath)) return null;
  const manifest = parseSkillManifest(JSON.parse(readFileSync(manifestPath, "utf8")), directory);
  const instructions = readFileSync(skillPath, "utf8").trim();
  if (!instructions.startsWith("---")) throw new Error(`${skillPath} has no skill frontmatter`);
  return { manifest, instructions, directory };
}

export function loadBundledSkills(root = process.env.OMB_SKILLS_DIR || join(process.cwd(), "skills")): BundledSkill[] {
  if (!existsSync(root)) return [];
  const skills: BundledSkill[] = [];
  for (const name of readdirSync(root).sort()) {
    const directory = join(root, name);
    const skill = loadSkillDirectory(directory);
    if (skill) skills.push(skill);
  }
  return skills;
}

export function loadUserSkills(root: string): BundledSkill[] {
  if (!existsSync(root)) return [];
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  const skills: BundledSkill[] = [];
  for (const name of names) {
    try {
      const skill = loadSkillDirectory(join(root, name));
      if (skill) skills.push(skill);
    } catch {
    }
  }
  return skills;
}

export function mergeSkills(bundled: readonly BundledSkill[], user: readonly BundledSkill[]): BundledSkill[] {
  const byId = new Map(bundled.map((skill) => [skill.manifest.id, skill]));
  for (const skill of user) {
    if (!byId.has(skill.manifest.id)) byId.set(skill.manifest.id, skill);
  }
  return [...byId.values()];
}

export function selectBundledSkills(
  text: string,
  capabilities: Iterable<string>,
  skills: readonly BundledSkill[],
): BundledSkill[] {
  const haystack = text.toLowerCase();
  const available = new Set(capabilities);
  return skills.filter(({ manifest }) =>
    manifest.defaultEnabled &&
    manifest.requiredCapabilities.every((capability) => available.has(capability)) &&
    manifest.triggerTerms.some((term) => haystack.includes(term.toLowerCase())),
  );
}

export function renderSkillInstructions(
  selected: readonly BundledSkill[],
  { includeRoot = false }: { includeRoot?: boolean } = {},
): string {
  if (!selected.length) return "";
  return selected.map(({ manifest, instructions, directory }) =>
    `\n\n<openmaus-skill id=${JSON.stringify(manifest.id)} version=${JSON.stringify(manifest.version)}${includeRoot ? ` root=${JSON.stringify(directory)}` : ""}>\n${instructions}\n</openmaus-skill>`,
  ).join("");
}

export type LibraryReviewState = "approved" | "disabled";

export interface SkillLibraryEntry {
  name: string;
  description: string;
  source: string;
  sha256: string;
  importedAt: string;
  reviewState: LibraryReviewState;
  /** Available to every existing and future bot, unless a private skill shadows it. */
  everyBot?: boolean;
  version?: string;
  license?: string;
  compatibility?: string;
  tags?: string[];
  warnings: string[];
  skippedFiles: string[];
  package?: SkillPackageStamp;
  /** The files beside SKILL.md and skillFolderDigest over them; absent for a skill that is SKILL.md alone. */
  files?: string[];
  filesSha256?: string;
  github?: GitHubSkillOrigin;
  /** Replaced descriptions, oldest first, with when each was replaced, so a running conversation keeps its prompt. */
  descriptionHistory?: Array<{ description: string; until: number }>;
}

/** Pruned by age, never by count: providers keep a prompt cache an hour at most. */
export const DESCRIPTION_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;

export function libraryDescriptionsAt(startedAt: number | undefined, root: string = skillsLibraryRoot()): (name: string, current: string) => string {
  if (startedAt === undefined) return (_name, current) => current;
  const index = readSkillLibraryIndex(root);
  return (name, current) => index[name]?.descriptionHistory?.find((change) => change.until > startedAt)?.description ?? current;
}

export interface LibrarySkillListing {
  name: string;
  description: string;
  enabled: boolean;
  everyBot: boolean;
  editable: false;
  source: string;
  sha256: string;
  importedAt: string;
  version?: string;
  license?: string;
  compatibility?: string;
  tags: string[];
  warnings: string[];
  skippedFiles: string[];
  files?: string[];
  github?: GitHubSkillOrigin;
  disableModelInvocation?: true;
}

const skillLibraryEntrySchema = z.object({
  name: z.string(),
  description: z.string(),
  source: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  importedAt: z.string(),
  reviewState: z.enum(["approved", "disabled"]),
  everyBot: z.boolean().optional(),
  version: z.string().min(1).max(64).optional(),
  license: z.string().optional(),
  compatibility: z.string().optional(),
  tags: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,23}$/)).max(8).optional(),
  warnings: z.array(z.string()),
  skippedFiles: z.array(z.string()),
  package: z.object({
    installId: z.string().regex(/^[a-f0-9]{32}$/),
    key: z.string().min(1).max(64),
    release: z.string().min(1).max(40),
    r: z.string().regex(/^[a-f0-9]{64}$/),
    w: z.string().regex(/^[a-f0-9]{64}$/),
    via: z.literal("preset").optional(),
  }).optional(),
  ...skillFolderRecordSchema,
  github: githubSkillOriginSchema.optional(),
  descriptionHistory: z.array(z.object({ description: z.string(), until: z.number() })).optional(),
});
const skillLibraryIndexSchema = z.record(z.string(), skillLibraryEntrySchema);

export const skillLibraryEvents = new EventEmitter();

export function skillsLibraryRoot(dataDir: string = DATA_DIR): string {
  return join(dataDir, "skills-library");
}

function libraryIndexPath(root: string): string {
  return join(root, "index.json");
}

export function librarySkillDirectory(root: string, name: string): string {
  return join(root, "skills", name);
}

export function librarySkillFilePath(name: string, root: string = skillsLibraryRoot()): string {
  return join(root, "skills", name, "SKILL.md");
}

export function libraryArchiveDirectory(root: string, botId: string, name: string): string {
  return join(root, "archive", botId, name);
}

/** Bytes no index entry names move here before the index changes; they are kept, never deleted. */
function moveToUnreferencedArchive(root: string, directory: string, name: string): void {
  mkdirSync(join(root, "archive", "unreferenced"), { recursive: true, mode: 0o700 });
  renameSync(directory, join(root, "archive", "unreferenced", `${name}.${randomUUID()}`));
}

type SkillLibraryIndexRead =
  | { index: Record<string, SkillLibraryEntry> }
  | { error: string };

/** A missing index is an empty library; an unreadable one is not, and writers must refuse rather than replace it. */
function readSkillLibraryIndexState(root: string, recovering = false): SkillLibraryIndexRead {
  if (!recovering && skillRenameRecoveryPending(root)) return { error: "skill rename recovery is unresolved" };
  try {
    const parsed: unknown = JSON.parse(readFileSync(libraryIndexPath(root), "utf8"));
    const result = skillLibraryIndexSchema.safeParse(parsed);
    return result.success
      ? { index: result.data }
      : { error: "the skills library index is invalid" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { index: {} };
    return { error: "the skills library index could not be read" };
  }
}

export function readSkillLibraryIndex(root: string = skillsLibraryRoot()): Record<string, SkillLibraryEntry> {
  const result = readSkillLibraryIndexState(root);
  return "error" in result ? {} : result.index;
}

/** null when the index can't be read (or a skill rename is still being recovered), so a missing entry proves nothing. */
export function readSkillLibraryIndexIfReadable(root: string = skillsLibraryRoot()): Record<string, SkillLibraryEntry> | null {
  const result = readSkillLibraryIndexState(root);
  return "error" in result ? null : result.index;
}

function writeSkillLibraryIndex(root: string, index: Record<string, SkillLibraryEntry>): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(libraryIndexPath(root), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function libraryContentMatches(root: string, entry: SkillLibraryEntry): boolean {
  try {
    const file = join(librarySkillDirectory(root, entry.name), "SKILL.md");
    if (!existsSync(file) || sha256Hex(readFileSync(file, "utf8")) !== entry.sha256) return false;
    return !entry.filesSha256 || skillFolderDigest(librarySkillDirectory(root, entry.name), entry.files ?? []) === entry.filesSha256;
  } catch {
    return false;
  }
}

function librarySkillListing(root: string, entry: SkillLibraryEntry): LibrarySkillListing {
  const intact = libraryContentMatches(root, entry);
  let skillMd: string | null = null;
  if (intact) {
    try { skillMd = readFileSync(join(librarySkillDirectory(root, entry.name), "SKILL.md"), "utf8"); } catch { skillMd = null; }
  }
  return {
    name: entry.name,
    description: entry.description,
    enabled: entry.reviewState === "approved" && intact,
    everyBot: entry.everyBot === true,
    editable: false,
    source: entry.source,
    sha256: entry.sha256,
    importedAt: entry.importedAt,
    ...(entry.package?.release || entry.version ? { version: entry.package?.release ?? entry.version } : {}),
    ...(entry.license ? { license: entry.license } : {}),
    ...(entry.compatibility ? { compatibility: entry.compatibility } : {}),
    tags: entry.tags ?? [],
    warnings: intact
      ? entry.warnings
      : [...entry.warnings, "stored skill files changed after review — enablement is blocked"],
    skippedFiles: entry.skippedFiles,
    ...(entry.files ? { files: entry.files } : {}),
    ...(entry.github ? { github: entry.github } : {}),
    ...(disableModelInvocationFromSkillMd(skillMd) ? { disableModelInvocation: true as const } : {}),
  };
}

const libraryOptOutSchema = z.array(z.string());

function libraryOptOutPath(botId: string, dataDir: string): string | null {
  if (!/^[\w-]+$/.test(botId)) return null;
  return join(dataDir, "skill-state", botId, "library-opt-out.json");
}

const unreadableOptOutsWarned = new Set<string>();

function noLibraryOptOuts(path: string, why: string): ReadonlySet<string> {
  if (!unreadableOptOutsWarned.has(path)) {
    unreadableOptOutsWarned.add(path);
    console.warn(`Library opt-outs at ${path} can't be read (${why}); every every-bot skill stays on for that bot until one is switched off again.`);
  }
  return new Set();
}

/** Names this bot has taken off its own list. An explicit assignment still wins; the shared copy stays. A list that is
 * there but cannot be read counts as none, so the bot keeps working with every every-bot skill; the server logs it once. */
export function librarySkillOptOuts(botId: string, dataDir: string = DATA_DIR): ReadonlySet<string> {
  const path = libraryOptOutPath(botId, dataDir);
  if (!path) return new Set();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return new Set();
    return noLibraryOptOuts(path, code ?? "read failed");
  }
  try {
    const parsed = libraryOptOutSchema.safeParse(JSON.parse(text));
    if (parsed.success) return new Set(parsed.data.filter(isSkillName));
  } catch {}
  return noLibraryOptOuts(path, "not a list of skill names");
}

export function setLibrarySkillOptOut(botId: string, name: string, optedOut: boolean, dataDir: string = DATA_DIR): void {
  if (!isSkillName(name)) return;
  const path = libraryOptOutPath(botId, dataDir);
  if (!path) return;
  clearLibraryChiefChoices(botId, [name], dataDir);
  const names = new Set(librarySkillOptOuts(botId, dataDir));
  if (names.has(name) === optedOut) return;
  if (optedOut) names.add(name);
  else names.delete(name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${JSON.stringify([...names].sort(), null, 2)}\n`, { mode: 0o600 });
}

const libraryChiefSchema = z.record(z.string(), z.boolean());
const libraryChiefPath = (botId: string, dataDir: string) => libraryOptOutPath(botId, dataDir)?.replace(/library-opt-out\.json$/, "library-chief.json") ?? null;
/** Library skills a Chief of Staff turned on (true) or off (false) for this bot, overriding the bot's own assignment or
 * opt-out and what it gets from every bot or its department. A later change by the person clears the Chief's choice. */
export function libraryChiefChoices(botId: string, dataDir: string = DATA_DIR): ReadonlyMap<string, boolean> {
  const path = libraryChiefPath(botId, dataDir);
  try { const parsed = path ? libraryChiefSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))) : null; return parsed?.success ? new Map(Object.entries(parsed.data).filter(([name]) => isSkillName(name))) : new Map(); } catch { return new Map(); }
}
function writeLibraryChiefChoices(botId: string, dataDir: string, choices: ReadonlyMap<string, boolean>): void {
  const path = libraryChiefPath(botId, dataDir); if (!path) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${JSON.stringify(Object.fromEntries([...choices].sort()), null, 2)}\n`, { mode: 0o600 });
}
/** A Chief's choice for one bot; a choice that matches the bot's own state without it is dropped, so turning it back undoes it. */
export function setLibraryChiefChoice(bot: LibraryBot, name: string, on: boolean, dataDir: string = DATA_DIR): void {
  if (!libraryChiefPath(bot.id, dataDir) || !isSkillName(name)) return;
  const root = skillsLibraryRoot(dataDir), inherited = readSkillLibraryIndex(root)[name]?.everyBot === true || readDepartmentSkills(root).forSection(bot.section).has(name);
  const baseline = (bot.assignedSkills ?? []).includes(name) || !librarySkillOptOuts(bot.id, dataDir).has(name) && inherited;
  const choices = new Map(libraryChiefChoices(bot.id, dataDir)); if (on === baseline) choices.delete(name); else choices.set(name, on);
  writeLibraryChiefChoices(bot.id, dataDir, choices);
}
/** Drops the Chief's choices for these skills, so a change the person makes takes effect over them. */
export function clearLibraryChiefChoices(botId: string, names: Iterable<string>, dataDir: string = DATA_DIR): void {
  const choices = new Map(libraryChiefChoices(botId, dataDir)); let changed = false;
  for (const name of names) if (choices.delete(name)) changed = true;
  if (changed) writeLibraryChiefChoices(botId, dataDir, choices);
}
export interface LibraryBot {
  id: string;
  section?: string;
  assignedSkills?: readonly string[];
}

export type LibraryGrant = "assigned" | "everyBot" | "department";

export interface LibraryGrantOptions {
  dataDir?: string;
  /** Read once by a caller resolving many bots, or one from a library outside `dataDir`. */
  departments?: DepartmentSkills;
}

/** Why `bot` has a library skill, or null. A Chief of Staff's choice wins; otherwise an explicit assignment wins over the
 * bot's own opt-out, and both over every bot and the bot's department. */
export function libraryGrantFor(
  bot: LibraryBot,
  assigned: Iterable<string>,
  { dataDir = DATA_DIR, departments = readDepartmentSkills(skillsLibraryRoot(dataDir)) }: LibraryGrantOptions = {},
): (skill: { name: string; everyBot?: boolean }) => LibraryGrant | null {
  const explicit = new Set(assigned);
  const optedOut = librarySkillOptOuts(bot.id, dataDir);
  const chief = libraryChiefChoices(bot.id, dataDir);
  const department = departments.forSection(bot.section);
  return (skill) => {
    const chosen = chief.get(skill.name);
    if (chosen !== undefined) return chosen ? "assigned" : null;
    if (explicit.has(skill.name)) return "assigned";
    if (optedOut.has(skill.name)) return null;
    if (skill.everyBot) return "everyBot";
    return department.has(skill.name) ? "department" : null;
  };
}

export function librarySkillsForBot(
  bot: LibraryBot,
  assigned: Iterable<string>,
  owned: ReadonlySet<string>,
  dataDir: string = DATA_DIR,
): Array<LibrarySkillListing & { via: LibraryGrant }> {
  const grant = libraryGrantFor(bot, assigned, { dataDir });
  const root = skillsLibraryRoot(dataDir);
  return Object.values(readSkillLibraryIndex(root)).flatMap((entry) => {
    const via = owned.has(entry.name) ? null : grant(entry);
    return via ? [{ ...librarySkillListing(root, entry), via }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Drops one bot's assignment. A skill it has from every bot or its department is opted out here so the others keep it. */
export function unassignLibrarySkill(
  bot: LibraryBot,
  name: string,
  assigned: readonly string[] | undefined,
): { unassigned: true; assignedSkills?: string[] } | { absent: true } {
  if (!isSkillName(name)) return { absent: true };
  const listing = listLibrarySkills().find((skill) => skill.name === name);
  if (!listing || libraryGrantFor(bot, assigned ?? [])(listing) === null) return { absent: true };
  const remaining = assigned?.filter((skill) => skill !== name) ?? [];
  // Only persist a per-bot opt-out when a wider grant (everyBot, department, or chief choice) would otherwise still apply.
  const persists = libraryGrantFor(bot, remaining)(listing) !== null;
  clearLibraryChiefChoices(bot.id, [name]);
  if (persists) setLibrarySkillOptOut(bot.id, name, true);
  return assigned?.includes(name)
    ? { unassigned: true, assignedSkills: remaining }
    : { unassigned: true };
}

export function setLibrarySkillDepartments(
  name: string,
  departments: readonly string[],
  root: string = skillsLibraryRoot(),
): { departments: string[] } | { absent: true } | { error: string } {
  if (!readSkillLibraryIndex(root)[name]) return { absent: true };
  const result = setSkillDepartments(name, departments, root);
  if (!("error" in result)) skillLibraryEvents.emit("invalidate", { kind: "departments", name });
  return result;
}

export function setLibrarySkillEveryBot(
  name: string,
  everyBot: boolean,
  root: string = skillsLibraryRoot(),
): LibrarySkillListing | { error: string } {
  if (!isSkillName(name)) return { error: "invalid skill name" };
  const indexRead = readSkillLibraryIndexState(root);
  if ("error" in indexRead) return indexRead;
  const entry = indexRead.index[name];
  if (!entry) return { error: `no library skill named "${name}"` };
  if (everyBot) entry.everyBot = true;
  else delete entry.everyBot;
  writeSkillLibraryIndex(root, indexRead.index);
  skillLibraryEvents.emit("invalidate", { kind: "every-bot", name });
  return librarySkillListing(root, entry);
}

export function listLibrarySkills(root: string = skillsLibraryRoot()): LibrarySkillListing[] {
  if (skillRenameRecoveryPending(root)) return [];
  return Object.values(readSkillLibraryIndex(root))
    .map((entry) => librarySkillListing(root, entry))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function installLibrarySkill(input: {
  name: string;
  description?: string;
  instructions: string;
  source: string;
  license?: string;
  compatibility?: string;
  tags?: string[];
  warnings?: string[];
  reviewState?: LibraryReviewState;
  package?: SkillPackageStamp;
  /** The files beside SKILL.md, from prepareSkillFolder; with them the skill is stored and checked as a whole folder. */
  files?: ReadonlyArray<{ path: string; content: string | Uint8Array; executable?: boolean }>;
  skippedFiles?: string[];
  github?: GitHubSkillOrigin;
  root?: string;
}): LibrarySkillListing | { error: string } {
  const root = input.root ?? skillsLibraryRoot();
  if (!isSkillName(input.name)) return { error: "invalid skill name" };
  if (Buffer.byteLength(input.instructions, "utf8") > SKILL_FILE_MAX_BYTES) {
    return { error: `SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024}KB` };
  }
  const parsed = parseSkillMd(input.instructions);
  if ("error" in parsed) return parsed;
  if (parsed.name !== input.name) return { error: `the skill is named "${parsed.name}", not "${input.name}"` };
  const sha256 = sha256Hex(input.instructions);
  const indexRead = readSkillLibraryIndexState(root);
  if ("error" in indexRead) return indexRead;
  const index = indexRead.index;
  const existing = index[input.name];
  if (existing) {
    if (existing.sha256 === sha256) return librarySkillListing(root, existing);
    return { error: `a skill named "${input.name}" is already in the library — choose a different name` };
  }
  const tags = input.tags?.length ? input.tags : parsed.tags;
  const entry: SkillLibraryEntry = {
    name: input.name,
    description: input.description?.trim() || parsed.description,
    source: input.source,
    sha256,
    importedAt: new Date().toISOString(),
    reviewState: input.reviewState ?? "disabled",
    ...(parsed.version ? { version: parsed.version } : {}),
    ...(input.license ? { license: input.license } : {}),
    ...(input.compatibility ? { compatibility: input.compatibility } : {}),
    ...(tags?.length ? { tags } : {}),
    warnings: input.warnings ?? [],
    skippedFiles: input.skippedFiles ?? [],
    ...(input.package ? { package: { ...input.package } } : {}),
    ...(input.github ? { github: input.github } : {}),
  };
  // Bytes first, index second: the index is the commit point, so a crash leaves unreferenced bytes, never a dangling entry.
  if (input.files?.length) {
    const stored = storeLibraryFolder(root, input.name, input.instructions, input.files);
    if ("error" in stored) return stored;
    entry.files = input.files.map((file) => file.path);
    entry.filesSha256 = stored.filesSha256;
  } else {
    mkdirSync(librarySkillDirectory(root, input.name), { recursive: true, mode: 0o700 });
    writeFileAtomic(join(librarySkillDirectory(root, input.name), "SKILL.md"), input.instructions, { mode: 0o600 });
  }
  index[input.name] = entry;
  writeSkillLibraryIndex(root, index);
  skillLibraryEvents.emit("invalidate", { kind: "install", name: input.name });
  return librarySkillListing(root, entry);
}

/** Written beside the library and renamed into place; bytes a crash left under the name, which no entry names, are set aside. */
function storeLibraryFolder(
  root: string,
  name: string,
  skillMd: string,
  files: NonNullable<Parameters<typeof installLibrarySkill>[0]["files"]>,
): { filesSha256: string } | { error: string } {
  const directory = librarySkillDirectory(root, name);
  const staged = join(root, "skills", `.install-${name}-${randomUUID()}`);
  try {
    mkdirSync(join(root, "skills"), { recursive: true, mode: 0o700 });
    writeSkillFolder(staged, skillMd, files);
    const filesSha256 = skillFolderDigest(staged, files.map((file) => file.path), { remember: false });
    if (!filesSha256) throw new Error("the stored skill folder could not be read back");
    if (entryExistsWithoutFollowing(directory)) moveToUnreferencedArchive(root, directory, name);
    renameSync(staged, directory);
    return { filesSha256 };
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    return { error: `the skill could not be stored: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function readLibrarySkillFile(name: string, root: string = skillsLibraryRoot()): string | null {
  if (skillRenameRecoveryPending(root)) return null;
  if (!isSkillName(name)) return null;
  const entry = readSkillLibraryIndex(root)[name];
  if (!entry) return null;
  try {
    const text = readFileSync(join(librarySkillDirectory(root, name), "SKILL.md"), "utf8");
    return sha256Hex(text) === entry.sha256 ? text : null;
  } catch {
    return null;
  }
}

function renamedSkillMd(raw: string, from: string, to: string): string {
  if (!SKILL_FRONTMATTER.test(raw)) throw new Error("the stored SKILL.md has no YAML frontmatter");
  const withFrontmatter = replaceSkillFrontmatterName(raw, to);
  if (!withFrontmatter) throw new Error("the stored SKILL.md has no top-level name line");
  const fm = SKILL_FRONTMATTER.exec(withFrontmatter)!;
  const bodyStart = fm[0].length;
  const normalized = (text: string) => text.trim().toLowerCase().replace(/[\s_-]+/g, "-").replace(/[^a-z0-9-]/g, "");
  const body = withFrontmatter.slice(bodyStart).replace(/^(#[ \t]+)([^\r\n]+?)[ \t]*$/m, (line, marks: string, title: string) =>
    normalized(title) === normalized(from) ? `${marks}${to}` : line);
  const rewritten = withFrontmatter.slice(0, bodyStart) + body;
  if (readSkillFrontmatter(rewritten)?.fields.name !== to) throw new Error("the rewritten SKILL.md did not declare the new name");
  return rewritten;
}

/** Stable identity string for rename recovery across builds that may not know optional display metadata like `version`. */
function renameEntryIdentity(entry: SkillLibraryEntry): string {
  const { version: _version, ...rest } = entry;
  return JSON.stringify(rest);
}

function normalizeRenameIdentity(identity: string): string {
  try {
    const parsed: unknown = JSON.parse(identity);
    if (isRecord(parsed) && "version" in parsed) {
      const { version: _version, ...rest } = parsed;
      return JSON.stringify(rest);
    }
  } catch {}
  return identity;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** `from` to `to` in a list of skill names, keeping the list's order and dropping a duplicate `to`. */
function movedNameList(names: readonly unknown[], from: string, to: string): string[] | null {
  if (!names.every((name) => typeof name === "string") || !names.includes(from)) return null;
  return [...new Set(names.map((name) => (name === from ? to : name as string)))].sort();
}

function moveNamesInLists(value: Record<string, unknown>, from: string, to: string): boolean {
  let changed = false;
  for (const [key, entry] of Object.entries(value)) {
    if (!Array.isArray(entry)) continue;
    const moved = movedNameList(entry, from, to);
    if (!moved) continue;
    value[key] = moved;
    changed = true;
  }
  return changed;
}

/** Renames a key in each bot's map of skill names, never the bot ids themselves. */
function moveNamesInBotMaps(value: Record<string, unknown>, from: string, to: string): boolean {
  let changed = false;
  for (const skills of Object.values(value)) {
    if (!isRecord(skills) || !Object.hasOwn(skills, from)) continue;
    if (!Object.hasOwn(skills, to)) skills[to] = skills[from];
    delete skills[from];
    changed = true;
  }
  return changed;
}

function moveTopLevelKey(value: Record<string, unknown>, from: string, to: string): boolean {
  if (!Object.hasOwn(value, from)) return false;
  if (!Object.hasOwn(value, to)) value[to] = value[from];
  delete value[from];
  return true;
}

function libraryOptOutFiles(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, "skill-state"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dataDir, "skill-state", entry.name, "library-opt-out.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function libraryReferenceFiles(root: string, dataDir: string): string[] {
  return [
    join(root, "pending-assignments.json"),
    join(root, "shared-assignments.json"),
    join(root, "share-notes.json"),
    join(root, "skill-burger-savers.json"),
    join(root, DEPARTMENT_SKILLS_FILE),
    ...libraryOptOutFiles(dataDir),
  ];
}

function renamedReferenceText(file: SkillRenameRecovery["references"][number]["file"], text: string | null, from: string, to: string): string | null {
  let after = text;
  if (text !== null) {
    const value: unknown = JSON.parse(text);
    let changed = false;
    if (file === "library-opt-out.json") {
      if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) throw new Error("invalid library opt-outs");
      const moved = movedNameList(value, from, to);
      if (moved) after = `${JSON.stringify(moved, null, 2)}\n`;
    } else if (file === DEPARTMENT_SKILLS_FILE) {
      const assignments = parseDepartmentAssignments(value);
      if (!assignments) throw new Error("invalid department skills");
      if (moveNamesInLists(assignments, from, to)) after = `${JSON.stringify(assignments, null, 2)}
`;
    } else {
      if (!isRecord(value)) throw new Error("invalid library references");
      if (file === "pending-assignments.json") changed = moveNamesInLists(value, from, to);
      if (file === "shared-assignments.json") changed = moveNamesInBotMaps(value, from, to);
      if (file === "skill-burger-savers.json") changed = moveTopLevelKey(value, from, to);
      if (file === "share-notes.json") for (const notes of Object.values(value)) {
        if (isRecord(notes)) changed = moveNamesInLists(notes, from, to) || changed;
      }
      if (changed) after = `${JSON.stringify(value, null, 2)}\n`;
    }
  }
  return after;
}

function snapshotLibraryReferences(root: string, dataDir: string, from: string, to: string): SkillRenameRecovery["references"] {
  return libraryReferenceFiles(root, dataDir).map((path) => {
    let text: string | null;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      text = null;
    }
    const file = basename(path) as SkillRenameRecovery["references"][number]["file"];
    return { file, ...(file === "library-opt-out.json" ? { botId: basename(dirname(path)) } : {}), before: text, after: renamedReferenceText(file, text, from, to) };
  });
}

export function recoverLibrarySkillRename(input: {
  root?: string;
  dataDir?: string;
  bots?: readonly RenameRecoveryBot[];
  /** False when the bot roster could not be read: replaying against an empty roster would skip every assignment
   * and delete the record, so the recovery waits for a start that can read the roster. */
  botsLoaded?: boolean;
  patchAssigned?: (botId: string, assignedSkills: string[]) => void;
}): { recovered: boolean } | { error: string; saved?: true } {
  if (input.botsLoaded === false) return { recovered: false };
  const root = input.root ?? skillsLibraryRoot();
  const result = replaySkillRenameRecovery({ ...input, root, dataDir: input.dataDir ?? DATA_DIR, committedSide: (record) => {
    for (const file of record.references) {
      if (renamedReferenceText(file.file, file.before, record.from, record.to) !== file.after) throw new Error("invalid rename reference transition");
    }
    const state = readSkillLibraryIndexState(root, true);
    if ("error" in state) throw new Error(state.error);
    const before = state.index[record.from];
    const after = state.index[record.to];
    if (before && !after && renameEntryIdentity(before) === normalizeRenameIdentity(record.beforeIdentity) && libraryContentMatches(root, before)) return "before";
    if (after && !before && renameEntryIdentity(after) === normalizeRenameIdentity(record.afterIdentity) && libraryContentMatches(root, after)) return "after";
    throw new Error("committed skill identity changed since the recovery record");
  } });
  if ("recovered" in result && result.recovered) skillLibraryEvents.emit("invalidate", { kind: "rename-recovery" });
  return result;
}

/** A rename that keeps the library's bytes, files, review state and every place the old name was recorded. */
export function renameLibrarySkill(input: {
  from: string;
  to: string;
  expectSha256: string;
  root?: string;
  dataDir?: string;
  /** Every bot, so an assignment follows the name; `patchAssigned` persists it. */
  bots?: readonly RenameRecoveryBot[];
  /** False when the bot roster could not be read: a rename against an empty roster would strand the assignments
   * saved in the unreadable file, and replaying a pending recovery would delete its record. */
  botsLoaded?: boolean;
  patchAssigned?: (botId: string, assignedSkills: string[]) => void;
}): LibrarySkillListing | { stale: true } | { error: string } {
  const root = input.root ?? skillsLibraryRoot();
  const dataDir = input.dataDir ?? DATA_DIR;
  const { from, to } = input;
  if (input.botsLoaded === false) return { error: "the bot roster could not be read, so the skill cannot be renamed yet" };
  const recovery = recoverLibrarySkillRename(input);
  if ("error" in recovery) return recovery;
  if (!isSkillName(from)) return { error: "invalid skill name" };
  if (!isSkillName(to)) return { error: `"${to}" is not a valid skill name (lowercase letters, numbers and hyphens, at most 64)` };
  if (from === to) return { error: "the new name is the same as the old one" };
  const indexRead = readSkillLibraryIndexState(root);
  if ("error" in indexRead) return indexRead;
  const index = indexRead.index;
  const entry = index[from];
  if (!entry || entry.name !== from || entry.sha256 !== input.expectSha256 || !libraryContentMatches(root, entry)) return { stale: true };
  if (index[to]) return { error: `a skill named "${to}" is already in the library — choose a different name` };
  const fromDirectory = librarySkillDirectory(root, from);
  const toDirectory = librarySkillDirectory(root, to);
  if (entryExistsWithoutFollowing(toDirectory)) {
    try {
      moveToUnreferencedArchive(root, toDirectory, to);
    } catch (error) {
      return { error: `a folder named "${to}" could not be moved aside: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  let nextText: string;
  try {
    nextText = renamedSkillMd(readFileSync(join(fromDirectory, "SKILL.md"), "utf8"), from, to);
  } catch (error) {
    return { error: `the stored SKILL.md could not be rewritten: ${error instanceof Error ? error.message : String(error)}` };
  }
  const next: SkillLibraryEntry = { ...entry, name: to, sha256: sha256Hex(nextText) };
  const staged = join(root, "skills", `.rename-${to}-${randomUUID()}`);
  try {
    mkdirSync(join(root, "skills"), { recursive: true, mode: 0o700 });
    cpSync(fromDirectory, staged, { recursive: true, errorOnExist: true, force: false });
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    return { error: `the skill folder could not be copied: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    writeFileAtomic(join(staged, "SKILL.md"), nextText, { mode: 0o600 });
    if (entryExistsWithoutFollowing(toDirectory)) throw new Error(`a folder named "${to}" is already in the library`);
    renameSync(staged, toDirectory);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    return { error: `the skill folder could not be renamed: ${error instanceof Error ? error.message : String(error)}` };
  }
  let references: SkillRenameRecovery["references"];
  try {
    references = snapshotLibraryReferences(root, dataDir, from, to);
  } catch (error) {
    rmSync(toDirectory, { recursive: true, force: true });
    return { error: `the references to the old name could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  const nextIndex = { ...index };
  delete nextIndex[from];
  nextIndex[to] = next;
  try {
    writeSkillRenameRecovery(root, {
      version: 1, from, to, beforeIdentity: renameEntryIdentity(entry), afterIdentity: renameEntryIdentity(next), references,
      assignments: (input.bots ?? []).filter((bot) => bot.assignedSkills?.includes(from)).map((bot) => ({
        id: bot.id, ...(bot.createdAt === undefined ? {} : { createdAt: bot.createdAt }),
        before: [...bot.assignedSkills!], after: [...new Set(bot.assignedSkills!.map((name) => name === from ? to : name))].sort(),
      })),
    });
    writeSkillLibraryIndex(root, nextIndex);
  } catch (error) {
    const recovered = recoverLibrarySkillRename(input);
    const committed = readSkillLibraryIndexState(root, true);
    if (!("error" in committed) && !committed.index[to]) rmSync(toDirectory, { recursive: true, force: true });
    if ("error" in recovered) return recovered;
    return { error: `could not update the skills library index: ${error instanceof Error ? error.message : String(error)}` };
  }
  const archiveSource = () => {
    try {
      moveToUnreferencedArchive(root, fromDirectory, from);
    } catch {}
  };
  const completed = recoverLibrarySkillRename(input);
  if ("error" in completed) {
    if (completed.saved) return completed;
    try {
      writeSkillLibraryIndex(root, index);
    } catch {}
    const retained = readSkillLibraryIndexState(root, true);
    const indexRestored = !("error" in retained) && !retained.index[to] && Boolean(retained.index[from]) && renameEntryIdentity(retained.index[from]!) === renameEntryIdentity(entry);
    if (!indexRestored) {
      const forward = recoverLibrarySkillRename(input);
      if (!("error" in forward)) {
        archiveSource();
        skillLibraryEvents.emit("invalidate", { kind: "rename", name: to, from });
        return librarySkillListing(root, next);
      }
      return forward;
    }
    const rollback = recoverLibrarySkillRename(input);
    if ("error" in rollback) return rollback;
    rmSync(toDirectory, { recursive: true, force: true });
    const message = completed.error.replace(/^skill rename recovery is unresolved: /, "");
    return { error: `the rename could not be completed: ${message}` };
  }
  archiveSource();
  skillLibraryEvents.emit("invalidate", { kind: "rename", name: to, from });
  return librarySkillListing(root, next);
}

export function setLibrarySkillReviewState(
  name: string,
  reviewState: LibraryReviewState,
  root: string = skillsLibraryRoot(),
): LibrarySkillListing | { error: string } {
  if (!isSkillName(name)) return { error: "invalid skill name" };
  const state = readSkillLibraryIndexState(root);
  if ("error" in state) return state;
  const index = state.index;
  const entry = index[name];
  if (!entry) return { error: `no library skill named "${name}"` };
  if (reviewState === "approved" && !libraryContentMatches(root, entry)) {
    return { error: "stored skill files changed after review — the library entry cannot be approved" };
  }
  entry.reviewState = reviewState;
  writeSkillLibraryIndex(root, index);
  skillLibraryEvents.emit("invalidate", { kind: "review-state", name });
  return librarySkillListing(root, entry);
}

/** Applied only while the stored bytes still match `expectSha256`; otherwise `stale` and nothing changes. */
export function updateLibrarySkill(input: {
  name: string;
  instructions: string;
  expectSha256: string;
  source?: string;
  root?: string;
}): LibrarySkillListing | { stale: true } | { error: string } {
  const root = input.root ?? skillsLibraryRoot();
  if (!isSkillName(input.name)) return { error: "invalid skill name" };
  if (Buffer.byteLength(input.instructions, "utf8") > SKILL_FILE_MAX_BYTES) {
    return { error: `SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024}KB` };
  }
  const parsed = parseSkillMd(input.instructions);
  if ("error" in parsed) return parsed;
  if (parsed.name !== input.name) return { error: `the skill is named "${parsed.name}", not "${input.name}"` };
  const indexRead = readSkillLibraryIndexState(root);
  if ("error" in indexRead) return indexRead;
  const index = indexRead.index;
  const entry = index[input.name];
  if (!entry || entry.sha256 !== input.expectSha256 || !libraryContentMatches(root, entry)) return { stale: true };
  const sha256 = sha256Hex(input.instructions);
  const now = Date.now();
  const descriptionHistory = parsed.description === entry.description
    ? entry.descriptionHistory
    : [...(entry.descriptionHistory ?? []), { description: entry.description, until: now }];
  const keptHistory = descriptionHistory?.filter((change) => now - change.until < DESCRIPTION_HISTORY_MS);
  const next: SkillLibraryEntry = {
    ...entry,
    description: parsed.description,
    sha256,
    importedAt: new Date(now).toISOString(),
    ...(keptHistory?.length ? { descriptionHistory: keptHistory } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(parsed.version ? { version: parsed.version } : {}),
    ...(parsed.tags?.length ? { tags: parsed.tags } : {}),
  };
  if (!parsed.version) delete next.version;
  if (!parsed.tags?.length) delete next.tags;
  if (!keptHistory?.length) delete next.descriptionHistory;
  // Bytes, then index: a crash between leaves the entry reading "changed after review", never silently enabled.
  writeFileAtomic(join(librarySkillDirectory(root, input.name), "SKILL.md"), input.instructions, { mode: 0o600 });
  index[input.name] = next;
  writeSkillLibraryIndex(root, index);
  skillLibraryEvents.emit("invalidate", { kind: "update", name: input.name });
  return librarySkillListing(root, next);
}

/** Bytes move to the write-once archive before the index entry goes; they are never deleted. */
export function retireLibrarySkill(
  name: string,
  expectSha256: string,
  root: string = skillsLibraryRoot(),
): { retired: true } | { stale: true } | { error: string } {
  if (!isSkillName(name)) return { error: "invalid skill name" };
  const indexRead = readSkillLibraryIndexState(root);
  if ("error" in indexRead) return indexRead;
  const index = indexRead.index;
  const entry = index[name];
  if (!entry || entry.sha256 !== expectSha256 || !libraryContentMatches(root, entry)) return { stale: true };
  const directory = librarySkillDirectory(root, name);
  const base = join(root, "archive", "retired", `${name}.${expectSha256}`);
  let destination = base;
  try {
    mkdirSync(join(root, "archive", "retired"), { recursive: true, mode: 0o700 });
    let suffix = 1;
    while (existsSync(destination)) destination = `${base}.${suffix++}`;
    renameSync(directory, destination);
  } catch (error) {
    return { error: `could not archive the library copy: ${error instanceof Error ? error.message : String(error)}` };
  }
  delete index[name];
  try {
    writeSkillLibraryIndex(root, index);
  } catch (error) {
    try {
      renameSync(destination, directory);
    } catch {
      // The index still lists the skill, which reads "changed after review" until restored from the archive.
    }
    return { error: `could not update the skills library index: ${error instanceof Error ? error.message : String(error)}` };
  }
  skillLibraryEvents.emit("invalidate", { kind: "remove", name });
  return { retired: true };
}
