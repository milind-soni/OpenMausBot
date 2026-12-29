// What only the one-time move to the person's own Cloud carries, each under its own id: automations (routines with
// their finished runs, scheduled calls, webhooks, app events, what each bot watches and follows), imported and library skills, and the bot fields My Cloud
// sets over this route. GET /api/cloud-send/kind?key= answers one item's record from this computer; PUT has My Cloud take
// it under the same id, switched off, as its owner's, with this computer's folder named as its own; DELETE lets this
// computer go of an app event My Cloud now collects. Admin scope; My Cloud takes an item only over its owner's session.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { BOT_PARTS, EMPTY, MOVE_BOT_PARTS, itemKey } from "../electron/cloud-send-parts.mjs";
import { DEFAULT_BOT_COLOR } from "../shared/default-bot.ts";
import type { MoveKind } from "../electron/cloud-send-parts.mjs";
import type { AppTrigger } from "../shared/app-triggers.ts";
import { canonicalJson } from "../shared/package-format.ts";
import { isSkillName } from "../shared/skill-md.ts";
import { EFFORT_LEVELS, type InstalledPlaybook, type InstalledPackageMetadata } from "../shared/wire.ts";
import { isModelVariant } from "./contracts.ts";
import type { WebhookTrigger } from "../shared/webhooks.ts";
import type { AppTriggerManager } from "./app-triggers.ts";
import { NOTHING } from "./app-watch/moving.ts";
import type { AppWatchHost } from "./host/app-watch-host.ts";
import type { CalendarCall, CalendarCallManager } from "./calendar-calls.ts";
import type { CloudOwner } from "./cloud-owner-lines.ts";
import { partHash, type CloudSendItem } from "./cloud-send.ts";
import { keptDefaultBot, retireUnusedStarter, spokenTo, takeArrivingDefaultBot, unusedStarterChief } from "./default-bot.ts";
import { journalIds, memoryFiles } from "./cloud-send-memory.ts";
import { copiedBots } from "./cloud-send-lineage.ts";
import { watchAsMade } from "./host/default-watch.ts";
import { IMPORTED_SKILLS_DIR, readImportedSkills, storeImportedSkills, type ImportedSkillInput } from "./imported-skills.ts";
import type { RequestAuth } from "./request-auth.ts";
import { CHECK_RUN_LEDGER_MAX, mergeCheckUsage } from "./routine-check-pacing.ts";
import { routineBots } from "./routine-lanes.ts";
import { withCheckFields } from "./routine-load.ts";
import { routineOf, runsByRoutine } from "./routine-list.ts";
import { routinePushLine } from "./routine-push-line.ts";
import type { Routine, RoutineManager, RoutineRun } from "./routines.ts";
import type { RouteContext } from "./routes/table.ts";
import { copiedRoute } from "./cloud-send-lineage.ts";
import { installLibrarySkill, librarySkillDirectory, readLibrarySkillFile, readSkillLibraryIndex, setLibrarySkillReviewState, skillsLibraryRoot, updateLibrarySkill, type SkillLibraryEntry } from "./skill-library.ts";
import type { BotRecord, Store } from "./store.ts";
import type { WebhookManager } from "./webhooks.ts";
import { restorePaths, validRelative } from "./workspace-backup-paths.ts";

/** Where both servers name their own data folder when they compare a definition, so one moved keeps its hash. */
const SHARED_ROOT = "/omb-data";
const FINISHED = new Set(["completed", "failed", "cancelled", "missed"]);
const KIND_BODY_MAX = 8 * 1024 * 1024;
// A routine's `accounts` name connected accounts of this computer's own, so a move leaves them out: on My Cloud its checks
// pick an account there by themselves.
const ROUTINE_FIELDS = ["name", "prompt", "target", "botId", "botIds", "groupId", "runOn", "schedule", "durationMinutes", "timeoutMinutes", "maxAiRunsPerDay", "attachments", "continuity", "sameConversation", "modelSelection",
  "overlap", "runOnStartup", "pushLine", "sourceThreadId", "resultsThreadId", "createdAt", "checks", "access", "deliver"] as const;
const CALL_FIELDS = ["name", "description", "botIds", "schedule", "durationMinutes", "attachments", "roomId", "createdAt"] as const;
const WEBHOOK_FIELDS = ["name", "prompt", "botId", "runOn", "delivery", "groupId", "eventTypes", "payloadFilter", "maxPendingRuns", "sameConversation", "resultsThreadId", "createdAt"] as const;
const APP_EVENT_FIELDS = ["name", "prompt", "botId", "runOn", "app", "event", "accountId", "config", "filter", "sourceThreadId", "sameConversation"] as const;
/** Prose that may name this computer's data folder. */
const TEXTS = ["prompt", "description", "output", "error"] as const;
export const MOVE_BOT_FIELDS: readonly string[] = Object.values(MOVE_BOT_PARTS).flat();

export interface MoveKindsDeps {
  dataDir: string;
  store: Pick<Store, "bots" | "bot" | "group" | "patchBot" | "setChiefOfStaff" | "appendMessage" | "messagesFor"> & { groups?: Store["groups"] };
  routines(): Pick<RoutineManager, "listRoutines" | "listRuns" | "adopt"> | null;
  calls(): Pick<CalendarCallManager, "list" | "adopt"> | null;
  webhooks(): Pick<WebhookManager, "list" | "adopt"> | null;
  appEvents(): Pick<AppTriggerManager, "list" | "adopt" | "remove" | "service"> | null;
  /** What bots watch and follow; null where none does. */
  appWatch?(): Pick<AppWatchHost, "switches" | "moves" | "park"> | null;
  /** The person's Claude Code skills while this server uses them where they are; a move keeps them as imported skills. */
  claudeCodeSkills(): ImportedSkillInput[];
  instanceExists(id: string): boolean;
  /** My Cloud's owner, when the request is the owner's own session on a Cloud home; null otherwise. */
  owner(auth: RequestAuth): CloudOwner | null;
  /** A routine that arrived is the owner's, as one the owner made here. */
  ownRoutine?(routine: Routine, person: string): void;
  /** Routines arrived: whatever decided which conversations their reports make someone else's looks again. */
  arrived?(): void;
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const pick = (source: object, names: readonly string[]) => Object.fromEntries(names.filter((name) => (source as Record<string, unknown>)[name] !== undefined)
  .map((name) => [name, structuredClone((source as Record<string, unknown>)[name])]));
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
/** One hash both servers agree on: a Windows computer's separators read as forward slashes. */
const hashOf = (value: unknown) => sha256(canonicalJson(value).replaceAll("\\\\", "/")).slice(0, 24);

/** A record with this server's data folder named as `to`'s: its path fields, and its prose. */
function rebased<T extends object>(value: T, from: string, to: string): T {
  const copy = structuredClone(value) as Record<string, unknown>;
  const paths = restorePaths(from, to);
  paths.fields(copy);
  for (const key of TEXTS) if (typeof copy[key] === "string") copy[key] = paths.text(copy[key]);
  return copy as T;
}
const definitionHash = (value: object, names: readonly string[], dataDir: string) => hashOf(rebased(pick(value, names), dataDir, SHARED_ROOT));

const finished = (run: RoutineRun): boolean => FINISHED.has(run.status) && run.triggerSource !== "webhook";
function finishedRuns(routines: Pick<RoutineManager, "listRuns">, routineId: string): RoutineRun[] {
  return routines.listRuns().filter((run) => run.routineId === routineId && finished(run));
}

/** An imported skill's files as they are kept here, SKILL.md apart. */
function importedSkillFiles(name: string): { skillMd: string; files: Array<{ path: string; content: string; executable: boolean }> } | null {
  const root = join(IMPORTED_SKILLS_DIR, name);
  const files: Array<{ path: string; content: string; executable: boolean }> = [];
  let skillMd: string | null = null;
  const walk = (folder: string, prefix: string, depth: number): boolean => {
    if (depth > 8) return false;
    for (const entry of readdirSync(folder).sort()) {
      const full = join(folder, entry), path = prefix ? `${prefix}/${entry}` : entry;
      const info = lstatSync(full);
      if (info.isDirectory()) { if (!walk(full, path, depth + 1)) return false; continue; }
      if (!info.isFile()) return false;
      const content = readFileSync(full, "utf8");
      if (path === "SKILL.md") skillMd = content;
      else files.push({ path, content, executable: (info.mode & 0o100) !== 0 });
    }
    return true;
  };
  try { if (!walk(root, "", 0)) return null; } catch { return null; }
  return skillMd === null ? null : { skillMd, files };
}

/** An imported skill by its content: SKILL.md and each file with its executable bit. */
export function importedSkillHash(skill: { skillMd: string; files: ReadonlyArray<{ path: string; content: string; executable: boolean }> }): string {
  const lines = [`SKILL.md ${sha256(skill.skillMd)}`, ...[...skill.files].sort((a, b) => a.path.localeCompare(b.path))
    .map((file) => `${file.executable ? "x" : "-"} ${file.path} ${sha256(file.content)}`)];
  return sha256(lines.join("\n")).slice(0, 24);
}

/** The imported skills a move carries: those kept here, and the person's Claude Code skills this server uses where they
 * are, unless one of the same name was imported. */
function importedSkills(deps: MoveKindsDeps): ImportedSkillInput[] {
  const out: ImportedSkillInput[] = [];
  for (const [name, entry] of Object.entries(readImportedSkills())) {
    const files = importedSkillFiles(name);
    if (!files) continue;
    const { filesSha256: _files, importedAt: _at, ...kept } = entry;
    out.push({ name, entry: kept, ...files });
  }
  const held = new Set(out.map((skill) => skill.name));
  for (const skill of deps.claudeCodeSkills()) if (!held.has(skill.name)) out.push(skill);
  return out;
}

function librarySkills(): Array<{ entry: SkillLibraryEntry; text: string }> {
  return Object.values(readSkillLibraryIndex()).flatMap((entry) => {
    const text = readLibrarySkillFile(entry.name);
    return text === null ? [] : [{ entry, text }];
  });
}

/** A bot's parts only a move compares, as Send to My Cloud hashes the others (cloud-send.ts). */
export function moveBotParts(bot: BotRecord, hash: (value: unknown) => string): Record<string, string> {
  const fields = bot as unknown as Record<string, unknown>;
  return Object.fromEntries(Object.entries(MOVE_BOT_PARTS).map(([part, names]) => [part,
    hash(names.length === 1 ? fields[names[0]!] : Object.fromEntries(names.map((name) => [name, fields[name]])))]));
}

/** This server's automations and skill extras, as a move compares them: automations only of the bots it carries, and a
 * definition apart from its switch, its address and its counts. `only`: a move of that one bot into a team carries its
 * own routines and the library skills it uses; its calls, webhooks and app events, what it watches and follows, and
 * the person's imported skills, stay. */
export function moveItems(deps: MoveKindsDeps, bots: ReadonlySet<string>, only?: Pick<BotRecord, "id" | "assignedSkills">): CloudSendItem[] {
  const items: CloudSendItem[] = [];
  const add = (kind: MoveKind, id: string, label: string, parts: Record<string, string>, bot?: string) =>
    items.push({ key: itemKey.moved(kind, id), kind, label: label.slice(0, 200), id, ...(bot ? { bot } : {}), parts });
  // The runs are listed once, at the first routine that goes, and shared out: not listed again for every routine.
  const routines = deps.routines(); let runsOf: Map<string, RoutineRun[]> | undefined;
  for (const routine of routines?.listRoutines() ?? []) {
    if (!routineBots(routine).every((botId) => bots.has(botId)) || (only && (routine.botId !== only.id || routine.target !== "bot" || routine.botIds))) continue; // goes once all its bots do
    add("routine", routine.id, routine.name, { def: definitionHash(routine, ROUTINE_FIELDS, deps.dataDir),
      runs: hashOf(((runsOf ??= runsByRoutine(routines!.listRuns())).get(routine.id) ?? []).filter(finished).map((run) => run.id).sort()) }, routine.botId);
  }
  if (only) {
    const uses = new Set(only.assignedSkills ?? []);
    for (const { entry } of librarySkills()) if (uses.has(entry.name)) add("library-skill", entry.name, entry.name, { text: entry.sha256.slice(0, 24) || EMPTY, state: entry.reviewState });
    return items;
  }
  for (const call of deps.calls()?.list() ?? []) {
    if (call.botIds.every((id) => bots.has(id))) add("call", call.id, call.name, { def: definitionHash(call, CALL_FIELDS, deps.dataDir) }, call.botIds[0]);
  }
  for (const webhook of deps.webhooks()?.list() ?? []) {
    if (bots.has(webhook.botId)) add("webhook", webhook.id, webhook.name, { def: definitionHash(webhook, WEBHOOK_FIELDS, deps.dataDir) }, webhook.botId);
  }
  for (const trigger of deps.appEvents()?.list() ?? []) {
    if (bots.has(trigger.botId)) add("app-event", trigger.id, trigger.name, { def: definitionHash(trigger, APP_EVENT_FIELDS, deps.dataDir) }, trigger.botId);
  }
  for (const bot of deps.store.bots) {
    const watches = bots.has(bot.id) && deps.appWatch?.()?.moves(bot.id);
    if (!watches) continue;
    // Another bot here may go on with the same account.
    const { checks: _checks, seen: _seen, botSent: _botSent, ...own } = watches;
    add("app-watch", bot.id, bot.name, { def: hashOf(own) }, bot.id);
  }
  for (const skill of importedSkills(deps)) add("imported-skill", skill.name, skill.name, { files: importedSkillHash(skill) });
  for (const { entry } of librarySkills()) add("library-skill", entry.name, entry.name, { text: entry.sha256.slice(0, 24) || EMPTY, state: entry.reviewState });
  return items;
}

/** The bot has an automation here the person set up: a routine that names it (one of several bots included) other than
 * the watch as it was made, a call it is in, a webhook or an app event of its own, or an app it watches. A move or a copy counts it as in use,
 * so the automation goes with all its bots; otherwise an automation of a bot nobody wrote to would never go, and
 * nothing would say so. */
export function automatedBot(deps: Pick<MoveKindsDeps, "routines"> & Partial<Pick<MoveKindsDeps, "calls" | "webhooks" | "appEvents" | "appWatch">>, botId: string): boolean {
  return (deps.routines()?.listRoutines() ?? []).some((routine) => routineBots(routine).includes(botId) && !watchAsMade(routine))
    || (deps.calls?.()?.list() ?? []).some((call) => call.botIds.includes(botId))
    || (deps.webhooks?.()?.list() ?? []).some((webhook) => webhook.botId === botId)
    || (deps.appEvents?.()?.list() ?? []).some((trigger) => trigger.botId === botId)
    || Boolean(deps.appWatch?.()?.moves(botId));
}

/** Each automation here and whether it is on, for the switch that turns on there what was on here; `bot`: that bot's
 * routines only. */
export function automationSwitches(deps: MoveKindsDeps, bot?: string): Array<{ key: string; on: boolean }> {
  if (bot !== undefined) return (deps.routines()?.listRoutines() ?? []).filter((routine) => routine.botId === bot && routine.target === "bot").map((routine) => ({ key: itemKey.moved("routine", routine.id), on: routine.enabled }));
  return [
    ...(deps.routines()?.listRoutines() ?? []).map((routine) => ({ key: itemKey.moved("routine", routine.id), on: routine.enabled })),
    ...(deps.calls()?.list() ?? []).map((call) => ({ key: itemKey.moved("call", call.id), on: call.nextRunAt !== null })),
    ...(deps.webhooks()?.list() ?? []).map((webhook) => ({ key: itemKey.moved("webhook", webhook.id), on: webhook.enabled })),
    ...(deps.appEvents()?.list() ?? []).map((trigger) => ({ key: itemKey.moved("app-event", trigger.id), on: trigger.enabled })),
    ...(deps.appWatch?.()?.switches() ?? []).map((botId) => ({ key: itemKey.moved("app-watch", botId), on: true })),
  ];
}

/** The finished runs of this server's routines, by id with their routine's; `bot`: that bot's routines' only. */
export function routineRunIds(deps: MoveKindsDeps, bot?: string): Array<{ id: string; routine: string }> {
  const routines = deps.routines();
  const kept = bot === undefined ? null : new Set(routines?.listRoutines().filter((routine) => routine.botId === bot && routine.target === "bot").map((routine) => routine.id));
  return routines ? routines.listRuns().filter((run) => FINISHED.has(run.status) && run.triggerSource !== "webhook" && (!kept || kept.has(run.routineId)))
    .map((run) => ({ id: run.id, routine: run.routineId })).sort((a, b) => a.id.localeCompare(b.id)) : [];
}

type Kind = MoveKind | "bot";
function parseKey(key: string | null): { kind: Kind; id: string } | null {
  const match = /^(bot|routine|call|webhook|app-event|app-watch|imported-skill|library-skill):([\w-]{1,128})$/u.exec(key ?? "");
  if (!match) return null;
  const kind = match[1] as Kind;
  return (kind === "imported-skill" || kind === "library-skill") && !isSkillName(match[2]!) ? null : { kind, id: match[2]! };
}

/** One item's whole record on this server, for a move to carry; null when it is not here. A routine's `changedAt` says
 * when it last changed here, for a move to keep the side that changed it last. */
export function kindRecord(deps: MoveKindsDeps, kind: Kind, id: string): { record: unknown; runs?: RoutineRun[]; changedAt?: number } | null {
  if (kind === "bot") { const bot = deps.store.bot(id); return bot ? { record: pick(bot, MOVE_BOT_FIELDS) } : null; }
  if (kind === "routine") {
    const routines = deps.routines();
    const routine = routineOf(routines, id);
    // Its switch goes along for the switch that turns on there what was on here; My Cloud takes it switched off.
    return routine ? { record: { id, ...pick(routine, ROUTINE_FIELDS), ...(routine.checkRunTimes?.length ? { checkRunTimes: routine.checkRunTimes } : {}), enabled: routine.enabled }, runs: finishedRuns(routines!, id), changedAt: routine.updatedAt } : null;
  }
  if (kind === "call") { const call = deps.calls()?.list().find((candidate) => candidate.id === id); return call ? { record: call } : null; }
  if (kind === "webhook") { const webhook = deps.webhooks()?.list().find((candidate) => candidate.id === id); return webhook ? { record: webhook } : null; }
  if (kind === "app-event") { const trigger = deps.appEvents()?.list().find((candidate) => candidate.id === id); return trigger ? { record: trigger } : null; }
  // Said also where there is nothing: what the bot left behind in the place it moves to is over then.
  if (kind === "app-watch") { const watch = deps.store.bot(id) && deps.appWatch?.(); return watch ? { record: watch.moves(id) ?? NOTHING } : null; }
  if (kind === "imported-skill") { const skill = importedSkills(deps).find((candidate) => candidate.name === id); return skill ? { record: skill } : null; }
  const skill = librarySkills().find((candidate) => candidate.entry.name === id);
  return skill ? { record: skill } : null;
}

/** `final`: sending it again cannot help until the person changes something, so the move goes on without it. */
class Refused extends Error {
  status: number;
  final: boolean;
  constructor(status: number, message: string, final = false) { super(message); this.status = status; this.final = final; }
}
const refuse = (status: number, message: string, final = false): never => { throw new Refused(status, message, final); };

const routineSchema = z.object({
  maxAiRunsPerDay: z.number().int().min(1).max(CHECK_RUN_LEDGER_MAX).optional(),
  checkRunTimes: z.array(z.number().int().nonnegative()).max(CHECK_RUN_LEDGER_MAX).optional(),
  id: z.string().regex(/^[\w-]{1,128}$/u), name: z.string().max(200), prompt: z.string().max(100_000), target: z.enum(["bot", "room-goal", "room-message"]),
  botId: z.string().min(1).max(128), botIds: z.array(z.string().min(1).max(128)).max(10).optional(), groupId: z.string().max(128).optional(), runOn: z.enum(["maus", "cloud"]),
  schedule: z.record(z.string(), z.unknown()), durationMinutes: z.number().finite(), createdAt: z.number().finite() }).passthrough();
const runSchema = z.object({ id: z.string().min(1).max(200), routineId: z.string(), status: z.string(), botId: z.string(), scheduledFor: z.number().finite(),
  createdAt: z.number().finite() }).passthrough();
const playbookSchema = z.object({ key: z.string().max(200), name: z.string().max(200), summary: z.string().max(4000), triggers: z.array(z.string().max(400)).max(50),
  instructions: z.string().max(50_000) }).passthrough();
const botFieldsSchema = z.object({
  hidden: z.boolean().nullable().optional(),
  pinned: z.boolean().nullable().optional(),
  chiefOfStaff: z.boolean().nullable().optional(),
  managedSections: z.array(z.string().trim().max(60)).max(100).nullable().optional(),
  fallback: z.array(z.object({
    instanceId: z.string().regex(/^[\w.-]{1,128}$/u), model: z.string().min(1).max(500),
    effort: z.enum(EFFORT_LEVELS).optional(), variant: z.string().refine(isModelVariant).optional(),
  }).refine((entry) => entry.effort === undefined || entry.variant === undefined)).max(5).nullable().optional(),
  projects: z.array(z.object({ id: z.string().regex(/^[\w-]{1,128}$/u), name: z.string().min(1).max(80), emoji: z.string().max(16).optional() }).passthrough()).max(200).nullable().optional(),
  playbooks: z.array(playbookSchema).max(50).nullable().optional(),
  installedPackage: z.record(z.string(), z.unknown()).nullable().optional(),
  assignedSkills: z.array(z.string().max(64)).max(200).nullable().optional(),
  defaultBot: z.object({ person: z.string().max(320).optional() }).strict().nullable().optional(),
  sidebarHidden: z.boolean().nullable().optional(),
  welcomed: z.boolean().nullable().optional(),
}).strict();
const skillFileSchema = z.object({ path: z.string().max(400).refine(validRelative), content: z.string().max(512 * 1024), executable: z.boolean() });
const importedSkillSchema = z.object({ name: z.string().refine(isSkillName), skillMd: z.string().max(512 * 1024), files: z.array(skillFileSchema).max(200),
  entry: z.object({ description: z.string().max(4000), source: z.enum(["claudeCode", "codex"]), root: z.string().max(4096), origin: z.string().max(4096),
    label: z.string().max(400), sha256: z.string().regex(/^[a-f0-9]{64}$/u), warnings: z.array(z.string().max(2000)).max(100),
    license: z.string().max(400).optional(), compatibility: z.string().max(400).optional() }) });
const librarySkillSchema = z.object({ text: z.string().max(512 * 1024), entry: z.object({ name: z.string().refine(isSkillName), description: z.string().max(4000),
  source: z.string().max(2000), reviewState: z.enum(["approved", "disabled"]), license: z.string().max(400).optional(), compatibility: z.string().max(400).optional(),
  tags: z.array(z.string().max(80)).max(40).optional(), warnings: z.array(z.string().max(2000)).max(100).optional() }).passthrough() });

/** Fields a new MausBot is made with (createDefaultBot): only its colour and its notifications are set. */
const MADE_WITH: Record<string, unknown> = { color: DEFAULT_BOT_COLOR, notifications: true };
/** Nothing of the starter was changed: its look, access, voice, tools, memory, team and habits are as it was made, and
 * it has no projects, playbooks, package, library skills or fallback models. (Its name, words and picture are
 * usedBot's; its model is whatever engines this place had then.) */
function asMade(bot: BotRecord): boolean {
  const fields = bot as unknown as Record<string, unknown>;
  const names = [...Object.entries(BOT_PARTS).filter(([part]) => part !== "name" && part !== "model").flatMap(([, list]) => list),
    "projects", "playbooks", "installedPackage", "assignedSkills", "fallback"];
  return names.every((name) => (Object.hasOwn(MADE_WITH, name) ? fields[name] === MADE_WITH[name] || fields[name] === undefined : partHash(fields[name]) === EMPTY));
}

/** This place is as it was made: the bot it made for itself is its Chief under its first name, with no word from the
 * person, no memory and no journal; there is no automation but the one that bot was made with; and no other bot is here
 * except the one arriving and those a copy brought (`bringing`: the ones the copy under way made, which My Cloud has
 * not recorded yet), none of which the person wrote to. Their chats arrive after their fields, so in a first copy they
 * are still silent; once the person's chats with any of them are here, this place counts as in use. The starter is as it
 * was made (asMade), and the copy found nothing else of the person's own here before it sent anything (`owns`). */
function placeUntouched(deps: MoveKindsDeps, arriving: string, bringing: readonly string[], owns = false): boolean {
  const starter = unusedStarterChief(deps.store, deps.dataDir);
  if (owns || !starter || !asMade(starter) || memoryFiles(starter.id).length > 0 || journalIds(starter.id).length > 0) return false;
  // A room the person made here is use too.
  if ((deps.store.groups ?? []).some((group) => !group.dm)) return false;
  if ((deps.routines()?.listRoutines() ?? []).some((routine) => !watchAsMade(routine)) || (deps.calls()?.list() ?? []).length > 0
    || (deps.webhooks()?.list() ?? []).length > 0 || (deps.appEvents()?.list() ?? []).length > 0 || deps.appWatch?.()?.switches().length) return false;
  const brought = new Set([...bringing, ...Object.keys(copiedBots(deps.dataDir))]);
  return deps.store.bots.every((bot) => bot.id === starter.id || bot.id === arriving || (brought.has(bot.id) && !spokenTo(deps.store, bot)));
}

/** My Cloud sets a bot's move-only fields as they are on this computer: absent ones it clears, its own projects it keeps
 * beside the ones that arrive, and an engine, team or library skill it lacks it leaves out. */
function applyBotFields(deps: MoveKindsDeps, id: string, raw: unknown, source: ArrivingSource = {}): void {
  const bot = deps.store.bot(id) ?? refuse(409, "This bot is not on My Cloud yet.");
  const parsed = botFieldsSchema.safeParse(raw);
  if (!parsed.success) refuse(400, "send the bot's fields as this computer holds them");
  const fields = parsed.data!;
  // In a copy that leaves the Chief, this place's own MausBot stays the MausBot too, used or not.
  let ownStays = false, crowned = false;
  if (source.copy) {
    // A copy never changes which bot is this place's Chief or what the Chief manages. The one exception: the other
    // computer's own MausBot, arriving for the first time at a place where nothing was ever done (placeUntouched),
    // takes the role from the bot this place made for itself. It becomes the MausBot here too, and the unused one is
    // archived below, as in a move. Wherever anything was done here, the Chief stays.
    const takes = source.first === true && Boolean(fields.defaultBot) && !keptDefaultBot(deps.store, id) && placeUntouched(deps, id, source.bringing ?? [], source.owns === true);
    if (takes) { fields.chiefOfStaff = true; crowned = true; }
    else { delete fields.chiefOfStaff; delete fields.managedSections; }
    ownStays = !takes;
  }
  const patch: Partial<BotRecord> = {};
  const set = <K extends keyof BotRecord>(key: K, value: BotRecord[K] | undefined) => { if (Object.hasOwn(fields, key)) patch[key] = value as BotRecord[K]; };
  set("hidden", fields.hidden ?? undefined);
  set("pinned", fields.pinned ?? undefined);
  set("sidebarHidden", fields.sidebarHidden ?? undefined);
  set("welcomed", fields.welcomed ?? undefined);
  set("managedSections", fields.managedSections ? [...new Set(fields.managedSections.filter(Boolean))] : undefined);
  set("fallback", fields.fallback ? fields.fallback.filter((entry) => deps.instanceExists(entry.instanceId)) : undefined);
  if (fields.projects) {
    const arriving = new Set(fields.projects.map((project) => project.id));
    set("projects", [...fields.projects.map((project) => pick(project, ["id", "name", "emoji"]) as { id: string; name: string; emoji?: string }),
      ...(bot.projects ?? []).filter((project) => !arriving.has(project.id))]);
  }
  set("playbooks", (fields.playbooks ?? undefined) as InstalledPlaybook[] | undefined);
  set("installedPackage", (fields.installedPackage ?? undefined) as InstalledPackageMetadata | undefined);
  if (Object.hasOwn(fields, "assignedSkills")) {
    const library = readSkillLibraryIndex();
    patch.assignedSkills = fields.assignedSkills ? fields.assignedSkills.filter((name) => library[name]) : undefined;
  }
  if (Object.hasOwn(fields, "chiefOfStaff") && fields.chiefOfStaff !== true) patch.chiefOfStaff = fields.chiefOfStaff ?? undefined;
  // The Chief is never archived; one a copy made (archived until filled) is shown as it takes the role.
  if (fields.chiefOfStaff === true) { if (crowned) patch.hidden = undefined; else delete patch.hidden; }
  // A bot coming back here (bot-moves.ts) stays hidden until it arrived: its archived switch waits on its hold till then.
  // It never takes this place's Chief's crown or MausBot mark: those stay where they are (a Chief does not move back).
  const coming = (bot.movedTo as { back?: true } | undefined)?.back === true;
  if (coming) {
    if (Object.hasOwn(patch, "hidden")) (patch as Record<string, unknown>).movedTo = { ...bot.movedTo, archived: patch.hidden === true };
    for (const key of ["hidden", "chiefOfStaff", "managedSections"] as const) delete patch[key];
    deps.store.patchBot(id, patch);
    return;
  }
  deps.store.patchBot(id, patch);
  // A MausBot arriving where the person's own MausBot stays (takeArrivingDefaultBot) doesn't take the crown from this
  // place's Chief, whichever bot that is, also when a later pass sends its Chief fields without its MausBot mark.
  const keepsCrown = (fields.defaultBot || source.defaultBot) && keptDefaultBot(deps.store, id)
    && deps.store.bots.some((other) => other.id !== id && other.chiefOfStaff);
  if (fields.chiefOfStaff === true && !keepsCrown) {
    deps.store.setChiefOfStaff(id);
    if (patch.managedSections) deps.store.patchBot(id, { managedSections: patch.managedSections });
  }
  if (fields.defaultBot) takeArrivingDefaultBot(deps.store, id, source.computer, ownStays);
  retireUnusedStarter(deps.store, deps.dataDir);
}

/** A routine as it arrives: off unless My Cloud switched it on, with its finished runs My Cloud lacks. */
function adoptRoutine(deps: MoveKindsDeps, raw: unknown, runs: unknown, from: string, owner: CloudOwner): void {
  const routines = deps.routines() ?? refuse(503, "My Cloud's routines are not ready yet.");
  const parsed = routineSchema.safeParse(raw);
  if (!parsed.success) refuse(400, "send the routine as this computer holds it");
  const routine = withCheckFields(rebased({ id: parsed.data!.id, ...pick(parsed.data!, ROUTINE_FIELDS) }, from, deps.dataDir) as unknown as Routine);
  routine.pushLine = routinePushLine(routine.pushLine);
  if (!routineBots(routine).every((botId) => deps.store.bot(botId))) refuse(409, "This routine's bot is not on My Cloud yet.");
  if (routine.target !== "bot" && routine.groupId && !deps.store.group(routine.groupId)) refuse(409, "This routine's room is not on My Cloud yet.");
  const arriving = (Array.isArray(runs) ? runs : []).flatMap((run) => {
    const checked = runSchema.safeParse(run);
    return checked.success && checked.data.routineId === routine.id && FINISHED.has(checked.data.status) ? [rebased(checked.data, from, deps.dataDir) as unknown as RoutineRun] : [];
  });
  let adopted: Routine | null = null;
  routines.adopt((held) => {
    const at = held.routines.findIndex((candidate) => candidate.id === routine.id);
    const kept = at < 0 ? null : held.routines[at]!;
    adopted = { ...routine, enabled: kept?.enabled ?? false, nextRunAt: kept?.nextRunAt ?? null, updatedAt: Date.now() } as Routine;
    const times = mergeCheckUsage({ id: routine.id, checkRunTimes: parsed.data!.checkRunTimes }, arriving, kept, held.runs, Date.now());
    if (times) adopted.checkRunTimes = times;
    if (kept) held.routines[at] = adopted; else held.routines.unshift(adopted);
    const have = new Set(held.runs.map((run) => run.id));
    held.runs.push(...arriving.filter((run) => !have.has(run.id)));
    return [adopted];
  });
  if (adopted && !owner.here) deps.ownRoutine?.(adopted, owner.person);
  deps.arrived?.();
}

async function adopt(deps: MoveKindsDeps, kind: Kind, id: string, raw: unknown, runs: unknown, from: string, owner: CloudOwner, source: ArrivingSource = {}): Promise<void> {
  if (!record(raw) && kind !== "bot") refuse(400, "send the item's record");
  const same = (value: unknown) => record(value) && (value.id === undefined || value.id === id);
  if (kind === "bot") return applyBotFields(deps, id, raw, source);
  if (kind === "routine") return adoptRoutine(deps, raw, runs, from, owner);
  if (!same(raw) && kind !== "imported-skill" && kind !== "library-skill") refuse(400, "the record names another item");
  if (kind === "call") {
    const calls = deps.calls() ?? refuse(503, "My Cloud's calls are not ready yet.");
    try { calls.adopt({ ...rebased(raw as unknown as CalendarCall, from, deps.dataDir), id }); }
    catch (error) { refuse(409, (error as Error).message); }
    return;
  }
  if (kind === "webhook") {
    const webhooks = deps.webhooks() ?? refuse(503, "My Cloud's webhooks are not ready yet.");
    webhooks.adopt({ ...rebased(raw as unknown as WebhookTrigger, from, deps.dataDir), id });
    return;
  }
  if (kind === "app-event") {
    const triggers = deps.appEvents() ?? refuse(503, "My Cloud's app events are not ready yet.");
    const service = triggers.service();
    if (!service.available) refuse(409, service.reason === "self-hosted"
      ? "This app automation stays on the computer it came from: My Cloud uses its own Composio key, so it cannot watch apps. Use a schedule or a webhook here instead."
      : "This app automation stays on the computer it came from: connected apps are not set up on My Cloud. Set them up here, then make it again.", true);
    await triggers.adopt({ ...rebased(raw as unknown as AppTrigger, from, deps.dataDir), id });
    return;
  }
  if (kind === "app-watch") {
    if (!deps.store.bot(id)) refuse(409, "This bot is not on My Cloud yet.");
    const watch = deps.appWatch?.() ?? refuse(409, "Bots can't watch apps on My Cloud.", true);
    if (!watch.park(id, raw)) refuse(400, "send what the bot watches as this computer holds it", true);
    return;
  }
  if (kind === "imported-skill") {
    const parsed = importedSkillSchema.safeParse(raw);
    if (!parsed.success || parsed.data.name !== id) refuse(400, "send the skill's files as this computer holds them");
    if (!storeImportedSkills([parsed.data!])[0]?.stored) refuse(500, "My Cloud could not keep this skill.");
    return;
  }
  const parsed = librarySkillSchema.safeParse(raw);
  if (!parsed.success || parsed.data.entry.name !== id) refuse(400, "send the library skill as this computer holds it");
  const { entry, text } = parsed.data!;
  const held = readSkillLibraryIndex()[id];
  const outcome = !held
    ? installLibrarySkill({ name: id, description: entry.description, instructions: text, source: entry.source, reviewState: entry.reviewState,
      ...(entry.license ? { license: entry.license } : {}), ...(entry.compatibility ? { compatibility: entry.compatibility } : {}), ...(entry.tags ? { tags: entry.tags } : {}),
      ...(entry.warnings ? { warnings: entry.warnings } : {}) })
    : held.sha256 === sha256(text) ? setLibrarySkillReviewState(id, entry.reviewState)
      : updateLibrarySkill({ name: id, instructions: text, expectSha256: held.sha256, source: entry.source });
  if ("error" in outcome) refuse(400, outcome.error);
  if ("stale" in outcome) refuse(409, "My Cloud's copy of this library skill changed while it was being replaced.");
  if (held && held.sha256 !== sha256(text) && held.reviewState !== entry.reviewState) {
    const state = setLibrarySkillReviewState(id, entry.reviewState);
    if ("error" in state) refuse(400, state.error);
  }
}

/** This place holds an item under this id or name, whether or not its comparison lists it (an automation of a bot it
 * does not list, a skill it cannot read): what a copy takes for new is refused over it (`absent`). */
function holds(deps: MoveKindsDeps, kind: Kind, id: string): boolean {
  if (kind === "routine") return (deps.routines()?.listRoutines() ?? []).some((routine) => routine.id === id);
  if (kind === "call") return (deps.calls()?.list() ?? []).some((call) => call.id === id);
  if (kind === "webhook") return (deps.webhooks()?.list() ?? []).some((webhook) => webhook.id === id);
  if (kind === "app-event") return (deps.appEvents()?.list() ?? []).some((trigger) => trigger.id === id);
  if (kind === "imported-skill") return Object.hasOwn(readImportedSkills(), id) || existsSync(join(IMPORTED_SKILLS_DIR, id));
  if (kind === "library-skill") return Object.hasOwn(readSkillLibraryIndex(), id) || existsSync(librarySkillDirectory(skillsLibraryRoot(), id));
  return false;
}

const putSchema = z.object({ v: z.union([z.literal(1), z.literal(2)]), key: z.string().max(200), dataDir: z.string().min(1).max(4096), record: z.unknown(), runs: z.array(z.unknown()).max(2_000).optional(),
  absent: z.boolean().optional(), computer: z.string().max(120).optional(), sourceDefault: z.boolean().optional(), copy: z.boolean().optional(), first: z.boolean().optional(),
  bringing: z.array(z.string().regex(/^[\w-]{1,128}$/u)).max(10_000).optional(), owned: z.boolean().optional() });

/** `copy`: a copy brings it, not a move; `first`: the bot is arriving for the first time; `bringing`: the bots that copy made here so far;
 * `owns`: the copy found something of the person's own here before it sent anything (a login, a key, a skill...). */
type ArrivingSource = { computer?: string; defaultBot?: boolean; copy?: boolean; first?: boolean; bringing?: string[]; owns?: boolean };

/** This computer's name as a person knows it, which a MausBot that moves away is named for when the place it goes keeps its own. */
function thisComputerName(): string {
  return (process.env.OMB_ENVIRONMENT_LABEL?.trim() || hostname()).replace(/\.local$/iu, "").slice(0, 120);
}

/** False when the path is not this route. */
export async function moveKindsRoute(deps: MoveKindsDeps, context: RouteContext): Promise<boolean> {
  const { req, res, path, method, url, auth, json, readBody } = context;
  if (path === "/api/cloud-send/copied") return copiedRoute({ dataDir: deps.dataDir, hasBot: (id) => Boolean(deps.store.bot(id)), owner: deps.owner }, context);
  if (path !== "/api/cloud-send/kind") return false;
  res.setHeader("cache-control", "no-store");
  try {
    if (method === "GET") {
      const key = parseKey(url.searchParams.get("key"));
      const found = key && kindRecord(deps, key.kind, key.id);
      if (!found) json(res, 404, { error: "not here" });
      else json(res, 200, { v: 1, dataDir: deps.dataDir, ...(key.kind === "bot" ? { computer: thisComputerName() } : {}), ...found });
      return true;
    }
    if (method === "PUT") {
      const owner = deps.owner(auth);
      if (!owner) { json(res, 403, { error: "Only My Cloud's owner can move things into it." }); return true; }
      const body = putSchema.safeParse(await readBody(req, KIND_BODY_MAX));
      const key = body.success ? parseKey(body.data.key) : null;
      if (!body.success || !key || (body.data.v === 2 && key.kind !== "routine")) { json(res, 400, { error: "send { v: 1, key, dataDir, record }" }); return true; }
      if (body.data.absent && holds(deps, key.kind, key.id)) { json(res, 409, { error: "My Cloud has its own of this already.", held: true }); return true; }
      await adopt(deps, key.kind, key.id, body.data.record, body.data.runs, body.data.dataDir, owner, { computer: body.data.computer, defaultBot: body.data.sourceDefault, copy: body.data.copy, first: body.data.first, bringing: body.data.bringing, owns: body.data.owned === true });
      json(res, 200, { v: body.data.v, ok: true });
      return true;
    }
    if (method === "DELETE") {
      const key = parseKey(url.searchParams.get("key"));
      if (key?.kind !== "app-event") { json(res, 400, { error: "only an app event My Cloud now collects is let go of here" }); return true; }
      json(res, 200, { v: 1, removed: await (deps.appEvents()?.remove(key.id) ?? false) });
      return true;
    }
    json(res, 405, { error: "method not allowed" });
  } catch (error) {
    const status = error instanceof Refused ? error.status : Number.isInteger((error as { status?: unknown }).status) ? (error as { status: number }).status : 500;
    json(res, status, { error: (error as Error).message?.slice(0, 300) || "It could not be moved.", ...(error instanceof Refused && error.final ? { final: true } : {}) });
  }
  return true;
}
