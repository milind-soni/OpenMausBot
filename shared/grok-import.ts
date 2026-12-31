// Moving a Grok Bot here. Grok Bot keeps a Bot's setup in its own cloud account and has no export button, so the Bot
// writes its own: the person pastes GROK_EXPORT_PROMPT into its chat and brings back what it wrote. That text becomes an
// ordinary openmaus.package v2, so the package rules apply (skills off, routines paused, no model, no keys, no grants).
// Pure text: the renderer and the server both read it.
//
// The export's shape, the repairs for what a chat window does to it and its credential refusal adapt an MIT-licensed
// importer; see NOTICE.
import {
  AGENT_MAX_SKILLS, PACKAGE_FORMAT, PACKAGE_MAX_CONNECTIONS, PACKAGE_V2_VERSION, SEED_FILE_MAX_BYTES,
  parsePackageDocument, utf8Bytes, type PackageDocument, type PackageRoutineSchedule,
} from "./package-format.ts";
import { BOT_PROFILE_LIMITS } from "./bot-profile.ts";
import { redactSecretsInText } from "./redact.ts";
import { normalizeCronSchedule } from "./routine-schedule.ts";
import { parseSkillMd, scanSkillText, SKILL_FILE_MAX_BYTES, yamlFrontmatterValue } from "./skill-md.ts";

export const GROK_EXPORT_FORMAT = "grok-bot-export";
const OLD_EXPORT_FORMAT = "openmaus.grok/1";
/** How the file the Bot writes is named, one per Bot. */
export const GROK_EXPORT_FILE = /^grok-bot-export[^/\\]*\.(?:json|md|txt)$/i;
export const GROK_EXPORT_MAX_CHARS = 4 * 1024 * 1024;
const MAX_ROUTINES = 50;
const BOT_COLORS = ["green", "blue", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral"] as const;
/** Failed brace matches before a reply stops being searched: each one scans to the end of the text. */
const MAX_UNBALANCED = 50;
/** Whether a {…} opens an export document, before its first Bot: a JSON member right after the brace, and its format line
 * or its list of Bots. Curly quotes count as straight ones, as the repair reads them; a brace in prose is not a document. */
const opensExport = (head: string) => {
  const straight = head.replace(/[“”]/g, '"');
  return /^\{\s*"/.test(straight) && (straight.includes(`"${GROK_EXPORT_FORMAT}"`)
    || straight.includes(`"${OLD_EXPORT_FORMAT}"`) || /"bots"\s*:\s*\[/.test(straight));
};

const EXPORT_SHAPE = `{
  "format": "${GROK_EXPORT_FORMAT}",
  "version": 1,
  "bots": [
    {
      "name": "your name",
      "title": "your label/job title, or empty",
      "instructions": "your full role, job description and lasting rules, verbatim where you can",
      "memories": ["each thing you remember about the work, one string per fact"],
      "user_facts": ["each fact you know about me (name, time zone, preferences), one per string"],
      "handover": "your handover note, so your next home knows where things stand: for each project or ongoing piece of work, what it is, where it stands, the next steps, open questions, decisions made, and the files it uses (each file's name and what it holds). Plain text, under 100 lines",
      "skills": [
        {"name": "skill name", "description": "when to use it",
         "instructions": "the COMPLETE skill text, every step, rule and output format, verbatim"}
      ],
      "routines": [
        {"name": "routine name",
         "instruction": "the COMPLETE instruction the routine runs, verbatim",
         "trigger": "schedule | slack | github | linear | sentry | pagerduty | email | webhook | other",
         "schedule_cron": "5-field cron expression in the routine's time zone, e.g. 0 8 * * 1-5 (empty when not on a schedule)",
         "schedule_text": "When to run, in words, as the app shows it",
         "timezone": "IANA time zone, e.g. America/New_York",
         "paused": false,
         "skills": ["names of skills this routine uses"],
         "trigger_details": "for event triggers: channel, repository, phrase, senders, etc."}
      ],
      "apps": [{"name": "connected app or MCP server name", "mcp_url": "remote MCP URL if any, else empty"}]
    }
  ]
}`;

const NO_SECRETS = "Never include passwords, API keys, tokens, webhook keys, cookies or card numbers: leave those out entirely. Output valid JSON only (no comments).";

const SPLIT_LARGE = `Never write a file larger than 3.5 MB. If one document would pass that, split it first: send several documents, each complete and valid in this same shape with the same bot name, each holding the part the others do not, and each under 3.5 MB. Save each part as its own file, with -part-2, -part-3 and so on after the name in the later parts' file names, so no part replaces another. They are imported together.
Put title, description and instructions in the first document only: the later documents carry the same bot name with those three fields empty, so no text is repeated or lost.
`;

export const GROK_EXPORT_PROMPT = `I'm moving to another assistant and need a complete, machine-readable copy of your setup. Do not change, pause or delete anything.

Write one JSON document with exactly this shape, then save it as grok-bot-export-<your name>.json (your name in lowercase, spaces as hyphens): in my Downloads folder if you can write to my computer, otherwise in your workspace, and attach it to your reply. If you cannot attach files, put the whole document in a single \`\`\`json code block instead, or, when it is split into parts (see below), each part in its own \`\`\`json code block, at most 3.5 MB of them in one reply: when they don't fit, end the reply there, say how many parts are left, and send the next ones each time I write to you. Then tell me to save every reply that holds a part as its own file and choose all of those files together when I bring them back, so the parts come over as one Bot.

${EXPORT_SHAPE}

Rules: include EVERY routine you own (paused ones too) and EVERY skill enabled for you, with full text, not summaries. Write the handover note yourself, from what you know of your work. If you cannot read something (a routine's schedule, a skill's text), leave it out and tell me in your reply what you left out; never guess or fill it in from memory. ${NO_SECRETS}
${SPLIT_LARGE}`;

/** Sent to one Bot instead of GROK_EXPORT_PROMPT to every Bot: it writes the same file for itself and each other Bot in the
 * account it can read, and names the Bots it could not read, which then get GROK_EXPORT_PROMPT. */
export const GROK_EXPORT_ALL_PROMPT = `I'm moving to another assistant and need a complete, machine-readable copy of the setup of every Bot in my account: yours and each other Bot's you can read. Do not change, pause or delete anything.

For each Bot, write one JSON document with exactly the shape below, holding only that Bot, where "you" and "your" mean that Bot. Save each one as grok-bot-export-<that Bot's name>.json (the name in lowercase, spaces as hyphens; when two Bots would get the same file name, add the first 8 characters of each one's id after its name, in the document and in the file name): in my Downloads folder if you can write to my computer, otherwise in your workspace, and attach them all to your reply. If you cannot attach files, put each document in its own \`\`\`json code block instead, at most 3.5 MB of them in one reply, with all of one Bot's documents in the same reply: when they don't fit, end the reply there and send the rest in your next replies, so I can paste each reply on its own. A Bot whose documents together pass 3.5 MB fits in no reply: write no code blocks for it and name it at the end of your reply, so I can send it the message for one Bot.

${EXPORT_SHAPE}

Rules: for each Bot, include EVERY routine it owns (paused ones too) and EVERY skill enabled for it, with full text, not summaries. Write each Bot's handover note yourself, from what you can read of its work. If you cannot read something (a routine's schedule, a skill's text), leave it out and tell me in your reply what you left out and for which Bot; never guess or fill it in from memory. If you cannot read a Bot's setup at all, write nothing for it, and end your reply with the names of those Bots, so I can send each of them the message for one Bot. ${NO_SECRETS}
${SPLIT_LARGE}`;

export type GrokImportErrorCode = "notExport" | "cutOff" | "tooLarge" | "credentials" | "newerVersion" | "unusable";

/** Why a moved Bot's chat didn't come over from the Grok Bot app on this computer: the app isn't here, no Bot or several
 * Bots there have its name, or it has no chat saved. */
export const GROK_HISTORY_REASONS = ["noApp", "noMatch", "ambiguous", "empty"] as const;
export type GrokHistoryReason = typeof GROK_HISTORY_REASONS[number];
/** The answer to POST /api/setup-import/grok/history: how many messages of the Bot's chat are in its thread here. */
export type GrokHistoryAnswer = { messages: number } | { reason: GrokHistoryReason };
/** The answer to POST /api/setup-import/grok/assets: how many of the Bot's pages and files are in its folder here, and
 * the titles and paths of those that could not be brought. */
export interface GrokAssetsAnswer { pages: number; files: number; skipped: string[] }

export class GrokImportError extends Error {
  readonly code: GrokImportErrorCode;
  /** The credential-looking keys, for "credentials". */
  readonly keys: string[];
  constructor(code: GrokImportErrorCode, keys: string[] = []) {
    super(code);
    this.name = "GrokImportError";
    this.code = code;
    this.keys = keys;
  }
}

export interface GrokSkill { name: string; description: string; instructions: string }
export interface GrokRoutine {
  name: string; instruction: string; trigger: string; cron: string; when: string; timeZone: string;
  paused: boolean; skills: string[]; details: string;
}
export interface GrokApp { name: string; mcpUrl: string; transport: string; headerNames: string[] }
export interface GrokBot {
  name: string; title: string; description: string; instructions: string;
  memories: string[]; userFacts: string[]; skills: GrokSkill[]; routines: GrokRoutine[]; apps: GrokApp[];
  /** Where its work stands, as the Bot wrote it when it moved; empty when it wrote none. */
  handover: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
const first = (...values: unknown[]) => values.map(str).find(Boolean) ?? "";
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown) => list(value).map((item) => (isRecord(item) ? first(item.text, item.content, item.name) : str(item))).filter(Boolean);
/** One line of plain text: control and separator characters become spaces (a scan, as in bot-profile.ts). */
function oneLine(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? " " : ch;
  }
  return out.replace(/\s+/g, " ").trim();
}
const clip = (value: string, max: number) => (value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`);

const CREDENTIAL_KEY = /(?:^|_)(?:api_?key|apikey|token|secret|passwd|passphrase|credentials?|auth|authorization|bearer|cookies?|private_?key|access_?key|session_?(?:id|key|token))(?:_|$)|key$/i;
/** Named value slots of an app: their values are never read, so their names are listed rather than refused. */
const APP_VALUE_SLOTS = new Set(["headers", "env", "environment"]);

function isCredentialKey(key: string): boolean {
  return /password/i.test(key) || CREDENTIAL_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[\s-]+/g, "_"));
}

function credentialKeys(value: unknown, path = "", inApps = false): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => credentialKeys(item, `${path}[${index}]`, inApps));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const here = path ? `${path}.${key}` : key;
    if (inApps && APP_VALUE_SLOTS.has(key)) return [];
    return [...(isCredentialKey(key) ? [here] : []), ...credentialKeys(child, here, key === "apps" || key === "plugins")];
  });
}

/** Commas that directly precede a } or ], outside string values: what a chat app or phone leaves behind. */
function dropTrailingCommas(text: string): string {
  let out = "", quoted = false, escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "," && /^\s*[}\]]/.test(text.slice(i + 1, i + 200))) continue;
    out += ch;
  }
  return out;
}

function looseJson(text: string): unknown {
  for (const attempt of [text, dropTrailingCommas(text)]) {
    try {
      return JSON.parse(attempt) as unknown;
    } catch {
      // the next repair
    }
  }
  return undefined;
}

/** Where the {…} that opens at `at` closes, by brace matching that respects JSON strings; -1 when it never does. */
function closingBrace(text: string, at: number): number {
  let depth = 0, quoted = false;
  for (let i = at; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === "\\") i += 1;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) return i;
  }
  return -1;
}

const repairQuotes = (text: string) => text.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
const exportIn = (text: string) => {
  const value = looseJson(text);
  return isExportDocument(value) ? value : undefined;
};

/** Every export document in a chat reply, and whether one opens and never closes: the whole ones beside it would otherwise
 * come over and that Bot be lost without a word. A document a chat window gave curly quotes is read with them made
 * straight, on its own, so the repair can neither break an ASCII document beside it nor close an unfinished one. */
function exportsIn(text: string): { documents: Array<Record<string, unknown>>; cutOff: boolean } {
  const documents: Array<Record<string, unknown>> = [];
  const repaired = repairQuotes(text);
  let unbalanced = 0, cutOff = false;
  for (let at = text.indexOf("{"); at >= 0 && unbalanced < MAX_UNBALANCED;) {
    const end = closingBrace(text, at);
    const asWritten = end < 0 ? undefined : exportIn(text.slice(at, end + 1));
    if (asWritten) {
      documents.push(asWritten);
      at = text.indexOf("{", end + 1);
      continue;
    }
    const next = text.indexOf("{", at + 1);
    const opens = opensExport(text.slice(at, next < 0 ? undefined : next));
    const repairedEnd = opens && repaired !== text ? closingBrace(repaired, at) : -1;
    const fixed = repairedEnd < 0 ? undefined : exportIn(repaired.slice(at, repairedEnd + 1));
    if (fixed) {
      documents.push(fixed);
      at = text.indexOf("{", repairedEnd + 1);
    } else if (end >= 0) at = text.indexOf("{", end + 1);
    else {
      cutOff ||= opens;
      unbalanced += 1;
      at = next;
    }
  }
  return { documents, cutOff };
}

const isExportDocument = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && (value.format === GROK_EXPORT_FORMAT || value.format === OLD_EXPORT_FORMAT || Array.isArray(value.bots));
const looksLikeBot = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && Boolean(str(value.name)) && ["instructions", "memories", "user_facts", "skills", "routines", "apps", "handover"].some((key) => key in value);

/** Inside a reply only export-shaped objects count: an example list of routines is not a Bot. A file that is nothing but
 * JSON may also be a bare Bot or a bare list of Bots, its quotes repaired only when it doesn't read as written. */
function documentsIn(text: string): Array<Record<string, unknown>> {
  const repaired = repairQuotes(text);
  for (const version of repaired === text ? [text] : [text, repaired]) {
    const whole = looseJson(version.trim());
    if (isExportDocument(whole)) return [whole];
    if (looksLikeBot(whole)) return [{ bots: [whole] }];
    if (Array.isArray(whole) && whole.length && whole.every(looksLikeBot)) return [{ bots: whole }];
  }
  const { documents, cutOff } = exportsIn(text);
  if (documents.length && cutOff) throw new GrokImportError("cutOff");
  return documents;
}

function readApp(app: unknown): GrokApp[] {
  const record = isRecord(app) ? app : {};
  const name = typeof app === "string" ? app.trim() : first(record.name, record.label, record.id, record.slug);
  return name ? [{
    name: oneLine(name),
    mcpUrl: first(record.mcp_url, record.mcpUrl, record.url),
    transport: first(record.transport, record.type).toLowerCase(),
    headerNames: isRecord(record.headers) ? Object.keys(record.headers) : [],
  }] : [];
}

/** The current shape, and the fields the earlier openmaus.grok/1 prompt asked for. */
function readBot(bot: Record<string, unknown>): GrokBot {
  return {
    name: oneLine(first(bot.name)),
    title: oneLine(first(bot.title)),
    description: first(bot.description),
    instructions: first(bot.instructions, bot.soul, bot.systemPrompt),
    memories: strings(bot.memories),
    userFacts: strings(bot.user_facts ?? bot.userFacts),
    skills: list(bot.skills).flatMap((skill) => {
      if (typeof skill === "string") return [{ name: skill.trim(), description: "", instructions: "" }];
      return isRecord(skill) ? [{
        name: first(skill.name, skill.title),
        description: first(skill.description, skill.summary),
        instructions: first(skill.instructions, skill.body, skill.content, skill.text),
      }] : [];
    }),
    routines: list(bot.routines).flatMap((routine) => (isRecord(routine) ? [{
      name: first(routine.name, routine.title),
      instruction: first(routine.instruction, routine.prompt, routine.instructions, routine.task),
      trigger: first(routine.trigger).toLowerCase(),
      cron: first(routine.schedule_cron, routine.cron, routine.cronExpression),
      when: first(routine.schedule_text, routine.schedule, routine.when),
      timeZone: first(routine.timezone, routine.timeZone, routine.tz),
      paused: routine.paused === true,
      skills: strings(routine.skills),
      details: first(routine.trigger_details, routine.details),
    }] : [])),
    apps: list(bot.apps ?? bot.plugins ?? bot.integrations).flatMap(readApp),
    handover: strings(Array.isArray(bot.handover) ? bot.handover : [bot.handover]).join("\n"),
  };
}

function redactStrings<T>(value: T): T {
  if (typeof value === "string") return redactSecretsInText(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => redactStrings(item)) as T;
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactStrings(child)])) as T;
  return value;
}

/** A Bot split into parts may repeat title, description or instructions in more than one part with different text. */
export interface GrokMergeConflict { bot: string; field: "title" | "description" | "instructions" }

/** Inside one reply or file the parts of a split Bot keep their text whole: the longest version wins and the disagreement
 * is reported. Across files (`newest`) the later copy wins, as a newer export of the same Bot replaces an older one. */
function mergeText(into: string, theirs: string, conflicts: GrokMergeConflict[], bot: string, field: GrokMergeConflict["field"], newest: boolean): string {
  if (!theirs.trim()) return into;
  if (!into.trim() || newest) return theirs;
  if (into === theirs) return into;
  conflicts.push({ bot, field });
  return theirs.length > into.length ? theirs : into;
}

/** One Bot per name: lists are joined dropping only exact repeats (two different routines may share a name) and the
 * text fields merge as mergeText says, so a split or repeated export imports each thing once. */
export function mergeGrokBots(bots: readonly GrokBot[], { newest = false } = {}): { bots: GrokBot[]; conflicts: GrokMergeConflict[] } {
  const merged = new Map<string, GrokBot>();
  const conflicts: GrokMergeConflict[] = [];
  for (const bot of bots) {
    const key = bot.name.toLowerCase();
    const into = merged.get(key);
    if (!into) {
      merged.set(key, structuredClone(bot));
      continue;
    }
    const union = <T,>(mine: T[], theirs: T[]) => [...new Map([...mine, ...theirs].map((item) => [JSON.stringify(item), item])).values()];
    merged.set(key, {
      name: into.name,
      title: mergeText(into.title, bot.title, conflicts, into.name, "title", newest),
      description: mergeText(into.description, bot.description, conflicts, into.name, "description", newest),
      instructions: mergeText(into.instructions, bot.instructions, conflicts, into.name, "instructions", newest),
      memories: union(into.memories, bot.memories),
      userFacts: union(into.userFacts, bot.userFacts),
      skills: union(into.skills, bot.skills),
      routines: union(into.routines, bot.routines),
      apps: union(into.apps, bot.apps),
      handover: bot.handover || into.handover,
    });
  }
  return { bots: [...merged.values()], conflicts };
}

/** The Bots in a reply or file, and where parts of one Bot disagreed (see mergeGrokBots). */
export function parseGrokExportWithConflicts(text: string): { bots: GrokBot[]; conflicts: GrokMergeConflict[] } {
  if (text.length > GROK_EXPORT_MAX_CHARS) throw new GrokImportError("tooLarge");
  const documents = documentsIn(text.replace(/^﻿/, ""));
  if (!documents.length) throw new GrokImportError(text.split("{").length > text.split("}").length ? "cutOff" : "notExport");
  const refused = documents.flatMap((document) => credentialKeys(document));
  if (refused.length) throw new GrokImportError("credentials", refused.slice(0, 5));
  if (documents.some((document) => typeof document.version === "number" && document.version > 1)) throw new GrokImportError("newerVersion");
  const raw = documents.flatMap((document) => (Array.isArray(document.bots) ? document.bots.filter(isRecord) : [document]));
  const merged = mergeGrokBots(raw.map(readBot).filter((bot) => bot.name).map((bot) => redactStrings(bot)));
  if (!merged.bots.length) throw new GrokImportError("notExport");
  return merged;
}

/** The Bots in a reply or file: a bare document, a fenced one, or several with chat text around them. A document with
 * credential-looking keys is refused whole, and token-shaped text anywhere else is redacted, before anything uses it. */
export function parseGrokExport(text: string): GrokBot[] {
  return parseGrokExportWithConflicts(text).bots;
}

/** Bots as one export document holding only what parseGrokExport reads from it: what a service that carries an
 * export keeps, in place of the text it was sent. An app's header values are never read, so only the names go. */
export function grokExportDocument(bots: readonly GrokBot[]): Record<string, unknown> {
  return {
    format: GROK_EXPORT_FORMAT,
    version: 1,
    bots: bots.map((bot) => ({
      name: bot.name, title: bot.title, description: bot.description, instructions: bot.instructions,
      memories: bot.memories, user_facts: bot.userFacts, handover: bot.handover, skills: bot.skills,
      routines: bot.routines.map((routine) => ({
        name: routine.name, instruction: routine.instruction, trigger: routine.trigger, schedule_cron: routine.cron,
        schedule_text: routine.when, timezone: routine.timeZone, paused: routine.paused, skills: routine.skills,
        trigger_details: routine.details,
      })),
      apps: bot.apps.map((app) => ({
        name: app.name, mcp_url: app.mcpUrl, transport: app.transport,
        ...(app.headerNames.length ? { headers: Object.fromEntries(app.headerNames.map((header) => [header, ""])) } : {}),
      })),
    })),
  };
}

const slug = (value: string, max: number) =>
  value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");

function uniqueSlug(value: string, fallback: string, taken: Set<string>, max = 64): string {
  const base = slug(value, max - 3) || fallback;
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${base}-${n}`;
  taken.add(candidate);
  return candidate;
}

/** FNV-1a: a short stable suffix and colour pick, not a security boundary. */
function shortHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}

function fitBytes(text: string, max: number): string {
  if (utf8Bytes(text) <= max) return text;
  let end = Math.min(text.length, max);
  while (end > 0 && utf8Bytes(text.slice(0, end)) > max) end = Math.floor(end * 0.95);
  return text.slice(0, end);
}

const CLOCK_TRIGGERS = new Set(["", "schedule", "scheduled", "time", "cron", "interval"]);

/** The schedule in the routine's own zone, or the person's when it names one nothing here can read, from its cron or its
 * words when those are a cron. Null for anything else: a routine with no readable clock. */
function routineSchedule(routine: GrokRoutine, timeZone: string): PackageRoutineSchedule | null {
  if (!CLOCK_TRIGGERS.has(routine.trigger)) return null;
  for (const expression of [routine.cron, routine.when].filter(Boolean)) {
    for (const zone of [routine.timeZone || timeZone, timeZone]) {
      try {
        return normalizeCronSchedule({ type: "cron", expression, timeZone: zone });
      } catch {
        // the next zone, then the words
      }
    }
  }
  return null;
}

function skillEntry(skill: GrokSkill, name: string): { name: string; description: string; instructions: string } | null {
  const stripped = skill.instructions.replace(/^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?/, "");
  const fromFrontmatter = skill.instructions === stripped ? "" : (parseSkillMd(skill.instructions) as { description?: string }).description ?? "";
  const body = stripped.trim();
  if (!body) return null;
  const description = clip(oneLine(skill.description || fromFrontmatter || body.split("\n").find((line) => line.trim())!.replace(/^#+\s*/, "")), 1_024);
  const instructions = `---\nname: ${name}\ndescription: ${yamlFrontmatterValue(description)}\n---\n\n${body}\n`;
  if (utf8Bytes(instructions) > SKILL_FILE_MAX_BYTES) return null;
  const parsed = parseSkillMd(instructions);
  return "error" in parsed || parsed.description !== description ? null : { name, description, instructions };
}

const SECRET_QUERY_PARAM = /key|token|secret|pass|auth|sig|session|credential/i;
/** A path segment this long and mixed reads as a key: such an address cannot be carried without carrying the key. */
const KEY_LIKE_SEGMENT = /^(?=.*\d)(?=.*[a-zA-Z])[A-Za-z0-9_-]{24,}$/;

/** A remote server address with any key taken out, or null when it can't be carried without one. `https` only: a Bot's
 * export has no business pointing at this computer or at a plain-text address. */
function serverAddress(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  url.username = "";
  url.password = "";
  for (const name of Array.from(url.searchParams.keys())) {
    if (SECRET_QUERY_PARAM.test(name)) url.searchParams.delete(name);
  }
  const text = url.toString();
  const redactedEarlier = /«redacted|%C2%ABredacted/i.test(text);
  return redactedEarlier || redactSecretsInText(text) !== text || url.pathname.split("/").some((part) => KEY_LIKE_SEGMENT.test(part)) ? null : text;
}

const VALID_HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
/** Where a Bot's event routines are kept for rebuilding: a topic of the new bot's memory. */
export const GROK_NOTES_FILE = "memory/grok-bot-event-routines.md";
/** Where a Bot's whole handover note is kept when MEMORY.md has room for only its start. */
export const GROK_HANDOVER_FILE = "memory/grok-bot-handover.md";
const HANDOVER_MAX_LINES = 100;
const HANDOVER_MAX_BYTES = 12_000;
const HANDOVER_START = "<!-- Handover from Grok Bot. Moving the Bot again replaces this section. -->";
const HANDOVER_END = "<!-- End of the handover from Grok Bot. -->";

/** A Bot's handover note as memory: `section` opens MEMORY.md and, when it holds only the note's start, `whole` is the
 * whole note for GROK_HANDOVER_FILE. */
export interface GrokHandover { section: string; whole: string | null }

function grokHandover(note: string): GrokHandover | null {
  const text = note.replaceAll(HANDOVER_START, "").replaceAll(HANDOVER_END, "").trim();
  if (!text) return null;
  const start = fitBytes(text.split("\n").slice(0, HANDOVER_MAX_LINES).join("\n"), HANDOVER_MAX_BYTES).trimEnd();
  const clipped = start !== text;
  return {
    section: `${HANDOVER_START}\n## Where things stand\n\n${clipped ? `${start}\n\nThe rest of this note is in ${GROK_HANDOVER_FILE}.` : text}\n${HANDOVER_END}\n`,
    whole: clipped ? fitBytes(`# Where things stand\n\nThe whole handover note from Grok Bot.\n\n${text}\n`, SEED_FILE_MAX_BYTES) : null,
  };
}

/** `memory` with `section` in place of the handover section it has, or first when it has none. Nothing else in it
 * changes, so writing the same note again changes nothing. */
export function withGrokHandover(memory: string, section: string): string {
  const start = memory.indexOf(HANDOVER_START);
  const end = start < 0 ? -1 : memory.indexOf(HANDOVER_END, start);
  if (end < 0) return memory ? `${section}\n${memory}` : section;
  const after = end + HANDOVER_END.length;
  return memory.slice(0, start) + section + memory.slice(memory[after] === "\n" ? after + 1 : after);
}

export interface GrokMovePlan {
  name: string;
  packageId: string;
  document: PackageDocument;
  /** `folder` is the skill's name here. `on`: the skill scan passed it, so the move switches it on. */
  skills: Array<{ folder: string; name: string; on: boolean }>;
  routines: number;
  /** Routines not created, saved in GROK_NOTES_FILE: on an event, or with a schedule that can't be read. */
  notes: number;
  memories: number;
  /** Apps to connect again here: all but those whose server name is already here. */
  apps: number;
  /** The Bot's handover note as the new bot's memory has it; null when it wrote none. */
  handover: GrokHandover | null;
}

const sameFact = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
const dedupe = (lines: string[], seen: Set<string>) => lines.filter((line) => {
  const key = sameFact(line);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});

function memoryNotes(bot: GrokBot): { count: number; text: string | null } {
  const seen = new Set<string>();
  const facts = dedupe(bot.memories.map((line) => line.replace(/\s*\n\s*/g, " ")), seen);
  const about = dedupe(bot.userFacts.map((line) => line.replace(/\s*\n\s*/g, " ")), seen);
  const count = facts.length + about.length;
  if (!count) return { count, text: null };
  const part = (heading: string, items: string[]) => (items.length ? `## ${heading}\n\n${items.map((item) => `- ${item}`).join("\n")}\n\n` : "");
  return { count, text: `# Notes from Grok Bot\n\n${part("What I remember", facts)}${part("About the person", about)}`.trimEnd() + "\n" };
}

function eventNotes(name: string, routines: readonly GrokRoutine[]): string {
  const sections = routines.flatMap((routine) => [
    `## ${routine.name || "routine"}`, "",
    `- Trigger: ${routine.trigger || "unknown"}`,
    `- Details: ${routine.details || routine.when || "n/a"}`, "",
    routine.instruction, "",
  ]);
  return [`# ${name}: Grok Bot routines that run on an event`, "",
    "These start on something happening instead of a schedule, so they were not turned into routines. Set up each one again here.", "",
    ...sections].join("\n");
}

/** One Grok Bot as one bot in an openmaus.package v2 file, and how much of it comes over. `takenServers` holds server names
 * already here: one of those is skipped, never overwritten or shared. */
export function grokMovePlan(bot: GrokBot, options: { timeZone?: string; takenServers?: ReadonlySet<string> } = {}): GrokMovePlan {
  const timeZone = options.timeZone?.trim() || "UTC";
  const sourceName = bot.name || "Grok Bot";
  const name = clip(sourceName, 100);
  const agentKey = slug(name, 60) || "grok-bot";
  const soul = fitBytes(bot.instructions.trim(), BOT_PROFILE_LIMITS.soul);

  const skillNames = new Set<string>();
  const skillSlugs = new Map<string, string>();
  const skills: Array<NonNullable<ReturnType<typeof skillEntry>>> = [];
  const planned: GrokMovePlan["skills"] = [];
  for (const [index, skill] of bot.skills.entries()) {
    if (skills.length >= AGENT_MAX_SKILLS || !skill.instructions.trim()) continue;
    const entry = skillEntry(skill, uniqueSlug(skill.name, `skill-${index + 1}`, skillNames));
    if (!entry) continue;
    skills.push(entry);
    skillSlugs.set(skill.name.trim().toLowerCase(), entry.name);
    planned.push({ folder: entry.name, name: oneLine(skill.name) || String(index + 1), on: scanSkillText(entry.instructions).length === 0 });
  }

  const routineKeys = new Set<string>();
  const routineNames = new Set<string>();
  const routines: NonNullable<PackageDocument["package"]["routines"]> = [];
  const unscheduled: GrokRoutine[] = [];
  for (const [index, routine] of bot.routines.entries()) {
    if (!routine.instruction) continue;
    const schedule = routineSchedule(routine, timeZone);
    if (!schedule) {
      unscheduled.push(routine);
      continue;
    }
    if (routines.length >= MAX_ROUTINES) continue;
    const label = oneLine(routine.name) || "routine";
    const base = clip(`${name}: ${label}`, 74);
    let jobName = base;
    for (let n = 2; routineNames.has(jobName); n += 1) jobName = `${base} (${n})`;
    routineNames.add(jobName);
    const usesSkills = routine.skills.flatMap((skill) => skillSlugs.get(skill.toLowerCase()) ?? []);
    routines.push({
      key: uniqueSlug(label, `routine-${index + 1}`, routineKeys),
      name: jobName,
      agent: agentKey,
      prompt: `${routine.instruction}${usesSkills.length ? `\n\nUse these skills: ${usesSkills.join(", ")}.` : ""}`.slice(0, 20_000),
      runOn: "maus",
      schedule,
      durationMinutes: 30,
      enabledAfterInstall: false,
    });
  }

  const memory = memoryNotes(bot);
  const handover = grokHandover(bot.handover);
  const full = handover ? withGrokHandover(memory.text ?? "", handover.section) : memory.text;
  const index = full && utf8Bytes(full) <= SEED_FILE_MAX_BYTES ? full : handover?.section;
  const seed: Record<string, string> = {};
  if (index) seed["MEMORY.md"] = index;
  if (handover?.whole) seed[GROK_HANDOVER_FILE] = handover.whole;
  if (unscheduled.length) {
    const notes = eventNotes(name, unscheduled);
    if (utf8Bytes(notes) <= SEED_FILE_MAX_BYTES) seed[GROK_NOTES_FILE] = notes;
  }

  const connectionKeys = new Set<string>();
  const connections: NonNullable<PackageDocument["package"]["connections"]> = [];
  let apps = 0;
  for (const app of bot.apps) {
    const label = clip(app.name, 100);
    const address = app.mcpUrl ? serverAddress(app.mcpUrl) : null;
    const proposed = slug(`${/^[a-z]/i.test(label) ? "" : "server-"}${label}`, 25) || `server-${connections.length + 1}`;
    if (address && options.takenServers?.has(proposed)) continue;
    apps += 1;
    if (!address || connections.length >= PACKAGE_MAX_CONNECTIONS) continue;
    connections.push({
      key: uniqueSlug(proposed, proposed, connectionKeys, 28),
      label,
      reason: clip(`${name} used ${label} in Grok Bot.`, 240),
      mcp: { transport: app.transport === "sse" || /\/sse\/?$/.test(new URL(address).pathname) ? "sse" : "http", url: address, valueNames: app.headerNames.filter((header) => VALID_HEADER.test(header)).slice(0, 32) },
    });
  }

  const description = bot.description.trim();
  const summary = clip(description || bot.title || `${name}, brought over from Grok Bot.`, 2_000);
  const hash = shortHash(`${sourceName}\n${soul}`);
  const packageId = `${agentKey}-${hash.toString(16).padStart(8, "0").slice(0, 6)}`;
  const draft: PackageDocument = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_V2_VERSION,
    package: {
      id: packageId,
      release: "1.0.0",
      name,
      tagline: clip(oneLine(summary), 160),
      summary,
      category: "Imported",
      author: { name: "Grok Bot" },
      license: "See source",
      outcomes: [clip(`${name} runs in OpenMausBot with your own engine and apps.`, 240)],
      setupMinutes: 5,
      requirements: { apps: [], capabilities: [] },
      team: { name: clip(name, 60) },
      agents: [{
        key: agentKey,
        name,
        ...(bot.title ? { title: clip(bot.title, 200) } : {}),
        ...(description ? { description: clip(description, 4_000) } : {}),
        ...(soul ? { soul } : {}),
        appearance: { color: BOT_COLORS[hash % BOT_COLORS.length]! },
        ...(skills.length ? { skills: skills.map((skill) => skill.name) } : {}),
        ...(connections.length ? { connections: connections.map((connection) => connection.key) } : {}),
        ...(Object.keys(seed).length ? { seed: { memory: seed } } : {}),
      }],
      ...(routines.length ? { routines } : {}),
      ...(connections.length ? { connections } : {}),
      ...(skills.length ? { skills: { version: 1 as const, entries: skills } } : {}),
    },
  };
  let document: PackageDocument;
  try {
    document = parsePackageDocument(draft, { trust: "file" });
  } catch {
    throw new GrokImportError("unusable");
  }
  return {
    name, packageId, document, skills: planned, routines: routines.length,
    notes: seed[GROK_NOTES_FILE] ? unscheduled.length : 0,
    memories: index === full ? memory.count : 0,
    apps,
    handover,
  };
}
