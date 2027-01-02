// Keys are never written in the file: an engine's key is { env: NAME } or { file: PATH }, read only when it must be written.
import { readFileSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { BOT_PROFILE_LIMITS, fitsOnOneLine } from "../../shared/bot-profile.ts";
import { normalizeCronSchedule, type RoutineCronSchedule } from "../../shared/routine-schedule.ts";
import { ROUTINE_RUN_LIMIT_MAX_MINUTES, ROUTINE_RUN_LIMIT_MIN_MINUTES } from "../../shared/routines.ts";
import { parseSkillMd } from "../../shared/skill-md.ts";
import { parseToolScope, type ToolScope } from "../../shared/tool-scope.ts";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import type { BotStarter } from "../../packages/phone-protocol/src/bot-starter.ts";
import { botStarterSchema } from "../bot-profile.ts";
import { usageError } from "./args.ts";

export const TEAM_BRIEF_MAX_BYTES = 24_000;
export const ROOM_BRIEF_MAX_CHARS = 12_000;
export const SKILL_MAX_BYTES = 262_144;
export const ROUTINE_NAME_MAX_CHARS = 80;
export const ROUTINE_PROMPT_MAX_CHARS = 20_000;

const secret = z.union([
  z.object({ env: z.string().trim().min(1) }).strict(),
  z.object({ file: z.string().trim().min(1) }).strict(),
], { error: "put the key in an environment variable or a file: { env: NAME } or { file: PATH }" });
const textOrFile = z.union([z.string(), z.object({ file: z.string().trim().min(1) }).strict()]);
const url = z.string().regex(/^https?:\/\/\S+$/, "must be an http:// or https:// address");

const keyOnly = z.object({ key: secret }).strict();
const enginesSchema = z.object({
  claude: z.object({ key: secret, baseUrl: z.union([url, secret]).optional(), everyClaudeBot: z.boolean().optional(), install: z.boolean().optional() }).strict().optional(),
  openai: keyOnly.optional(),
  openrouter: keyOnly.optional(),
  xai: keyOnly.optional(),
  groq: keyOnly.optional(),
  greenference: keyOnly.optional(),
  modelgo: keyOnly.optional(),
  mistral: keyOnly.optional(),
  cerebras: keyOnly.optional(),
  openaiCompatible: z.object({ key: secret, baseUrl: z.union([url, secret]) }).strict().optional(),
}).strict();

const oneLine = (what: string, max: number) => z.string().max(max, `must be at most ${max} characters`)
  .refine(fitsOnOneLine, `${what} must fit on one line`);

const botFields = {
  team: z.string().trim().min(1).max(60).optional(),
  title: oneLine("a title", BOT_PROFILE_LIMITS.title).optional(),
  description: z.string().max(BOT_PROFILE_LIMITS.description, `must be at most ${BOT_PROFILE_LIMITS.description} characters`).optional(),
  soul: textOrFile.optional(),
  model: z.string().regex(/^[\w.-]+\/\S.*$/, "must be INSTANCE/MODEL, such as claude/claude-sonnet-5-5").optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
  approval: z.enum(["ask", "edits", "auto", "full"], { error: "must be ask, edits, auto or full (custom is set in the desktop app)" }).optional(),
  computer: z.enum(["auto", "off", "browser", "local", "vm", "cloud"]).optional(),
  cwd: z.string().min(1).optional(),
  browser: z.union([z.boolean(), z.object({ enabled: z.boolean(), profile: z.string().trim().min(1).max(100).optional() }).strict()]).optional(),
  tools: z.object({ allow: z.array(z.string()).optional(), deny: z.array(z.string()).optional() }).strict().optional(),
  skills: z.array(z.object({ file: z.string().trim().min(1), enabled: z.boolean().optional() }).strict()).optional(),
  starters: z.array(botStarterSchema).max(BOT_PROFILE_LIMITS.starters, `a bot brings at most ${BOT_PROFILE_LIMITS.starters} cards`).optional(),
};

const teamFileSchema = z.object({
  version: z.literal(1, { error: "version: 1 is required" }),
  /** What an export had to leave out, for whoever reads the file; apply does nothing with it. */
  notExported: z.array(z.string()).optional(),
  engines: enginesSchema.optional(),
  defaults: z.object(botFields).strict().optional(),
  teams: z.array(z.object({
    name: z.string().trim().min(1).max(60),
    brief: textOrFile.optional(),
    prune: z.boolean().optional(),
  }).strict()).optional(),
  bots: z.array(z.object({
    name: oneLine("a name", BOT_PROFILE_LIMITS.name).pipe(z.string().trim().min(1, "must not be empty")),
    was: z.string().trim().min(1).max(BOT_PROFILE_LIMITS.name).optional(),
    chief: z.boolean().optional(),
    manages: z.array(z.string().trim().min(1).max(60)).optional(),
    ...botFields,
  }).strict()).min(1, "list at least one bot"),
  rooms: z.array(z.object({
    name: z.string().trim().min(1).max(100),
    team: z.string().trim().min(1).max(60).optional(),
    members: z.array(z.string().trim().min(1)).min(1),
    brief: textOrFile.optional(),
    responder: z.string().trim().min(1).optional(),
  }).strict()).optional(),
  routines: z.array(z.object({
    name: oneLine("a routine name", ROUTINE_NAME_MAX_CHARS).pipe(z.string().trim().min(1, "must not be empty")),
    was: oneLine("a routine name", ROUTINE_NAME_MAX_CHARS).pipe(z.string().trim().min(1, "must not be empty")).optional(),
    bot: z.string().trim().min(1),
    schedule: z.object({
      type: z.literal("cron"),
      expression: z.string().trim().min(1),
      timeZone: z.string().trim().min(1),
    }).strict(),
    prompt: textOrFile,
    enabled: z.boolean().optional(),
    overlap: z.enum(["skip", "queue"]).optional(),
    sameConversation: z.boolean().optional(),
    continuity: z.boolean().optional(),
    runOn: z.enum(["maus", "cloud"]).optional(),
    timeoutMinutes: z.number().int().min(ROUTINE_RUN_LIMIT_MIN_MINUTES).max(ROUTINE_RUN_LIMIT_MAX_MINUTES).optional(),
  }).strict()).optional(),
}).strict();

export type Secret = z.infer<typeof secret>;
export type TeamFileInput = z.infer<typeof teamFileSchema>;

export interface DesiredSkill { name: string; description: string; text: string; enabled: boolean; file: string }
export interface DesiredBot {
  name: string;
  was?: string;
  team?: string;
  title?: string;
  description?: string;
  /** true: the Chief of Staff of its team; false: not; absent: left as it is. */
  chief?: boolean;
  manages: string[];
  soul?: string;
  model?: { instanceId: string; model: string };
  effort?: string;
  approval?: "ask" | "edits" | "auto" | "full";
  computer?: "auto" | "off" | "browser" | "local" | "vm" | "cloud";
  cwd?: string;
  browser?: { enabled: boolean; profile?: string };
  /** null: no selection, so every tool (a file's `tools: {}` or `{ deny: [] }`). */
  tools?: ToolScope | null;
  skills: DesiredSkill[];
  /** The cards of its new-chat screen, as its owner wrote them. An empty list takes away the ones it has. */
  starters?: BotStarter[];
}
export interface DesiredRoom { name: string; team?: string; members: string[]; brief?: string; responder?: string }
export interface DesiredRoutine {
  name: string;
  was?: string;
  bot: string;
  schedule: RoutineCronSchedule;
  /** undefined when the file's prompt holds a redaction marker («redacted …»). */
  prompt?: string;
  enabled?: boolean;
  overlap?: "skip" | "queue";
  sameConversation?: boolean;
  continuity?: boolean;
  runOn?: "maus" | "cloud";
  timeoutMinutes?: number;
}
export interface DesiredTeam { name: string; brief?: string; prune: boolean }
export interface DesiredEngine { kind: string; key: Secret; baseUrl?: string | Secret; everyClaudeBot?: boolean; install?: boolean }

export interface TeamFile {
  path: string;
  engines: DesiredEngine[];
  teams: DesiredTeam[];
  bots: DesiredBot[];
  rooms: DesiredRoom[];
  /** undefined when the file has no `routines:` key: apply then leaves every routine as it is, even with --prune. */
  routines?: DesiredRoutine[];
  warnings: string[];
}

const ENGINE_KIND: Record<string, string> = {
  claude: "claude", openai: "openai", openrouter: "openrouter", xai: "xai", groq: "groq", greenference: "greenference", modelgo: "modelgo", mistral: "mistral", cerebras: "cerebras",
  openaiCompatible: "openai-compatible",
};

export function everyTool(scope: { allow?: unknown; deny?: unknown } | null | undefined): boolean {
  return !scope || (!Array.isArray(scope.allow) && !(Array.isArray(scope.deny) && scope.deny.length > 0));
}

/** Tidied by the server's system's rules, never this computer's (a Windows laptop would turn /work/room into C:\work\room). */
export function serverFolder(raw: string): string | undefined {
  const path = raw.trim();
  if (path.startsWith("/")) return posix.resolve(path);
  if (/^[a-z]:[\\/]/i.test(path) || /^\\\\[^\\/]+[\\/][^\\/]/.test(path)) return win32.resolve(path);
  return undefined;
}

/** Every problem is a usage error (exit 2) that names where it is. */
export function loadTeamFile(path: string): TeamFile {
  const file = resolve(path);
  const dir = dirname(file);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw usageError(`${path} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
  let data: unknown;
  try {
    data = /\.json$/i.test(file) ? JSON.parse(raw) : parseYaml(raw);
  } catch (error) {
    throw usageError(`${path} is not valid ${/\.json$/i.test(file) ? "JSON" : "YAML"}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
  const parsed = teamFileSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const where = issue.path.length ? issue.path.map((part) => typeof part === "number" ? `[${part}]` : `.${String(part)}`).join("").replace(/^\./, "") : "the file";
    const message = issue.code === "unrecognized_keys" ? `unknown field ${issue.keys.map((key) => `"${key}"`).join(", ")}` : issue.message;
    throw usageError(`${path}: ${where}: ${message}`);
  }
  return checkTeamFile(parsed.data, file, dir);
}

const REDACTED = /«redacted \d+ chars»/;

/** A Windows checkout has CRLF where Linux CI has LF: both must apply the same. */
const lf = (text: string) => text.replace(/\r\n?/g, "\n");

const readRelative = (dir: string, path: string, what: string): string => {
  try {
    return lf(readFileSync(resolve(dir, path.replace(/\\/g, "/")), "utf8"));
  } catch (error) {
    throw usageError(`${what}: ${path} could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
};
const text = (dir: string, value: string | { file: string } | undefined, what: string) =>
  value === undefined ? undefined : typeof value === "string" ? lf(value) : readRelative(dir, value.file, what);

export function checkTeamFile(input: TeamFileInput, file: string, dir: string): TeamFile {
  const warnings: string[] = [];
  const key = (name: string) => name.trim().toLowerCase();
  // Written back, the redaction marker would replace the secret, so the field is left as it is on the server.
  const kept = <T extends string | undefined>(value: T, where: string): T | undefined => {
    if (value === undefined || !REDACTED.test(value)) return value;
    warnings.push(`${where} has a secret taken out («redacted …»), so it is left as it is`);
    return undefined;
  };
  const seen = new Map<string, string>();
  for (const bot of input.bots) {
    if (seen.has(key(bot.name))) throw usageError(`bots: "${bot.name}" is listed twice (names are compared without case)`);
    seen.set(key(bot.name), bot.name);
  }
  const teams: DesiredTeam[] = (input.teams ?? []).map((team) => {
    const brief = kept(text(dir, team.brief, `team "${team.name}" brief`), `team "${team.name}": its brief`);
    if (brief !== undefined && Buffer.byteLength(brief.trimEnd(), "utf8") > TEAM_BRIEF_MAX_BYTES) {
      throw usageError(`team "${team.name}": brief is over ${TEAM_BRIEF_MAX_BYTES} bytes`);
    }
    return { name: team.name, ...(brief !== undefined ? { brief } : {}), prune: team.prune === true };
  });
  const teamSeen = new Set<string>();
  for (const team of teams) {
    if (teamSeen.has(key(team.name))) throw usageError(`teams: "${team.name}" is listed twice`);
    teamSeen.add(key(team.name));
  }
  const defaults = input.defaults ?? {};
  const bots: DesiredBot[] = input.bots.map((entry) => {
    const bot = { ...defaults, ...entry };
    const where = `bot "${bot.name}"`;
    if (bot.manages?.length && !bot.chief) throw usageError(`${where}: manages needs chief: true`);
    let cwd: string | undefined;
    if (bot.cwd !== undefined) {
      if (bot.cwd === "~" || bot.cwd.startsWith("~/")) throw usageError(`${where}: cwd must be a full path (~ is not expanded the same way on the server)`);
      cwd = serverFolder(bot.cwd);
      if (cwd === undefined) throw usageError(`${where}: cwd must be an absolute path on the server (/work/room, or C:\\work\\room on Windows)`);
    }
    const soul = kept(text(dir, bot.soul, `${where} soul`), `${where}: its soul`);
    const description = kept(bot.description, `${where}: its description`);
    if (soul !== undefined && Buffer.byteLength(soul.trimEnd(), "utf8") > BOT_PROFILE_LIMITS.soul) throw usageError(`${where}: soul is over ${BOT_PROFILE_LIMITS.soul} bytes`);
    let tools: ToolScope | null | undefined;
    if (bot.tools) {
      const scope = parseToolScope(bot.tools);
      if (!scope.ok) throw usageError(`${where}: tools: ${scope.error} (selectors look like native:Bash or mcp:server:tool; docs/tool-selection.md)`);
      tools = everyTool(scope.scope) ? null : scope.scope!;
    }
    const skills = (bot.skills ?? []).flatMap((skill) => {
      const body = kept(readRelative(dir, skill.file, `${where} skill`), `${where}: ${skill.file}`);
      if (body === undefined) return [];
      if (Buffer.byteLength(body, "utf8") > SKILL_MAX_BYTES) throw usageError(`${where}: ${skill.file} is over ${SKILL_MAX_BYTES / 1024} KiB`);
      const parsed = parseSkillMd(body);
      if ("error" in parsed) throw usageError(`${where}: ${skill.file}: ${parsed.error}`);
      return [{ name: parsed.name, description: parsed.description, text: body, enabled: skill.enabled !== false, file: skill.file }];
    });
    if (new Set(skills.map((skill) => skill.name)).size !== skills.length) throw usageError(`${where}: two skills share a name`);
    // Written back, a card with its key taken out would replace the real one, so its cards are left as they are on the server.
    const redactedCard = bot.starters?.some((card) => [card.title, card.hint, card.start].some((part) => part !== undefined && REDACTED.test(part)));
    if (redactedCard) warnings.push(`${where}: a card has a secret taken out («redacted …»), so its cards are left as they are`);
    if (bot.computer === undefined) warnings.push(`${where} has no computer set: on auto it may ask which computer to use, and nobody answers a headless run`);
    const slash = bot.model?.indexOf("/") ?? -1;
    const browser = bot.browser === undefined ? undefined : typeof bot.browser === "boolean" ? { enabled: bot.browser } : bot.browser;
    return {
      name: bot.name, ...(bot.was ? { was: bot.was } : {}), ...(bot.team ? { team: bot.team } : {}),
      ...(bot.title !== undefined ? { title: bot.title } : {}), ...(description !== undefined ? { description } : {}),
      ...(bot.chief !== undefined ? { chief: bot.chief } : {}), manages: bot.manages ?? [], ...(soul !== undefined ? { soul } : {}),
      ...(bot.model ? { model: { instanceId: bot.model.slice(0, slash), model: bot.model.slice(slash + 1) } } : {}),
      ...(bot.effort ? { effort: bot.effort } : {}), ...(bot.approval ? { approval: bot.approval } : {}),
      ...(bot.computer ? { computer: bot.computer } : {}), ...(cwd ? { cwd } : {}), ...(browser ? { browser } : {}),
      ...(tools !== undefined ? { tools } : {}), skills, ...(bot.starters !== undefined && !redactedCard ? { starters: bot.starters } : {}),
    };
  });
  const chiefs = new Map<string, string>();
  for (const bot of bots.filter((candidate) => candidate.chief === true)) {
    const team = key(bot.team ?? "");
    if (chiefs.has(team)) throw usageError(`team "${bot.team ?? "(no team)"}" has two chiefs: ${chiefs.get(team)} and ${bot.name}`);
    chiefs.set(team, bot.name);
  }
  const roomSeen = new Set<string>();
  const rooms: DesiredRoom[] = (input.rooms ?? []).map((room) => {
    const where = `room "${room.name}"`;
    if (roomSeen.has(key(room.name))) throw usageError(`rooms: "${room.name}" is listed twice`);
    roomSeen.add(key(room.name));
    if (new Set(room.members.map(key)).size !== room.members.length) throw usageError(`${where}: a member is listed twice`);
    if (room.responder && !["everyone", "mentions"].includes(room.responder) && !room.members.some((member) => key(member) === key(room.responder!))) {
      throw usageError(`${where}: responder must be everyone, mentions, or one of its members`);
    }
    const brief = kept(text(dir, room.brief, `${where} brief`), `${where}: its brief`);
    if (brief !== undefined && brief.trimEnd().length > ROOM_BRIEF_MAX_CHARS) throw usageError(`${where}: brief is over ${ROOM_BRIEF_MAX_CHARS} characters`);
    return { name: room.name, ...(room.team ? { team: room.team } : {}), members: room.members, ...(brief !== undefined ? { brief } : {}), ...(room.responder ? { responder: room.responder } : {}) };
  });
  const routineSeen = new Set<string>();
  const routines: DesiredRoutine[] | undefined = input.routines?.map((routine) => {
    const where = `routine "${routine.name}" for "${routine.bot}"`;
    const dedupeKey = `${key(routine.bot)}\0${key(routine.name)}`;
    if (routineSeen.has(dedupeKey)) throw usageError(`routines: "${routine.name}" for "${routine.bot}" is listed twice`);
    routineSeen.add(dedupeKey);
    let schedule: RoutineCronSchedule;
    try {
      schedule = normalizeCronSchedule(routine.schedule);
    } catch (error) {
      throw usageError(`${where}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const prompt = kept(text(dir, routine.prompt, `${where} prompt`), `${where}: its prompt`);
    if (prompt !== undefined) {
      if (!prompt.trim()) throw usageError(`${where}: prompt must not be empty`);
      if (prompt.trim().length > ROUTINE_PROMPT_MAX_CHARS) throw usageError(`${where}: prompt is over ${ROUTINE_PROMPT_MAX_CHARS} characters`);
    }
    return {
      name: routine.name, ...(routine.was ? { was: routine.was } : {}), bot: routine.bot, schedule,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(routine.enabled !== undefined ? { enabled: routine.enabled } : {}),
      ...(routine.overlap !== undefined ? { overlap: routine.overlap } : {}),
      ...(routine.sameConversation !== undefined ? { sameConversation: routine.sameConversation } : {}),
      ...(routine.continuity !== undefined ? { continuity: routine.continuity } : {}),
      ...(routine.runOn !== undefined ? { runOn: routine.runOn } : {}),
      ...(routine.timeoutMinutes !== undefined ? { timeoutMinutes: routine.timeoutMinutes } : {}),
    };
  });
  const engines: DesiredEngine[] = Object.entries(input.engines ?? {}).flatMap(([name, value]) => {
    if (!value) return [];
    const spec = value as { key: Secret; baseUrl?: string | Secret; everyClaudeBot?: boolean; install?: boolean };
    const anchored = <T extends string | Secret>(ref: T): T => typeof ref === "object" && "file" in ref ? { file: resolve(dir, ref.file) } as T : ref;
    return [{ kind: ENGINE_KIND[name]!, key: anchored(spec.key), ...(spec.baseUrl !== undefined ? { baseUrl: anchored(spec.baseUrl) } : {}),
      ...(spec.everyClaudeBot !== undefined ? { everyClaudeBot: spec.everyClaudeBot } : {}), ...(spec.install ? { install: true } : {}) }];
  });
  return { path: file, engines, teams, bots, rooms, routines, warnings };
}
