import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

import { didYouMean } from "./closest.ts";

/** What the process exits with. Scripts and CI branch on these. A refusal from the server maps the same way for every verb:
 * needsLogin (401), notAllowed (403), conflict (409, busy) and notFound (404). `run`/`wait` keep 4 for a timeout,
 * `team apply --check` 6 for changes and `doctor --host` 7, as they always have. */
export const EXIT = {
  done: 0,
  failed: 1,
  usage: 2,
  needsInput: 3,
  timeout: 4,
  needsLogin: 4,
  unreachable: 5,
  notAllowed: 5,
  changes: 6,
  conflict: 6,
  notFound: 7,
  /** `doctor --host`: this machine is missing something the server needs. */
  hostMissing: 7,
  /** `doctor --data`: the data folder has a problem left (after --fix, one it could not repair). */
  dataProblems: 8,
  interrupted: 130,
} as const;

export class HeadlessError extends Error {
  readonly exitCode: number;
  readonly hint?: string;

  constructor(message: string, exitCode: number = EXIT.failed, hint?: string) {
    super(message);
    this.exitCode = exitCode;
    if (hint !== undefined) this.hint = hint;
  }
}

export const usageError = (message: string, hint?: string) => new HeadlessError(message, EXIT.usage, hint);

const GLOBAL = {
  url: { type: "string" },
  port: { type: "string" },
  "token-file": { type: "string" },
  json: { type: "boolean" },
  quiet: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} satisfies ParseArgsOptionsConfig;

const TARGET = {
  bot: { type: "string" },
  channel: { type: "string" },
  thread: { type: "string" },
  task: { type: "string" },
} satisfies ParseArgsOptionsConfig;

const TEXT = {
  text: { type: "string" },
  "message-file": { type: "string" },
} satisfies ParseArgsOptionsConfig;

const WAITING = {
  timeout: { type: "string" },
  "on-input": { type: "string" },
  "on-timeout": { type: "string" },
  strict: { type: "boolean" },
} satisfies ParseArgsOptionsConfig;

/** Which bots a verb acts on: names or ids, a team, or every bot. */
const SELECT = {
  team: { type: "string" },
  all: { type: "boolean" },
} satisfies ParseArgsOptionsConfig;

const CAREFUL = {
  yes: { type: "boolean", short: "y" },
  "dry-run": { type: "boolean" },
} satisfies ParseArgsOptionsConfig;

const MANY = 200;

const VERBS: Record<string, { options: ParseArgsOptionsConfig; positionals: number }> = {
  login: { options: { scope: { type: "string" }, name: { type: "string" } }, positionals: 1 },
  logout: { options: {}, positionals: 1 },
  whoami: { options: {}, positionals: 0 },
  use: { options: {}, positionals: 1 },
  servers: { options: {}, positionals: 0 },
  status: { options: { watch: { type: "boolean", short: "w" } }, positionals: 0 },
  "bots list": { options: {}, positionals: 0 },
  "bots get": { options: {}, positionals: 1 },
  "bots delete": { options: { ...SELECT, ...CAREFUL }, positionals: MANY },
  "bots pause": { options: { ...SELECT, "dry-run": { type: "boolean" } }, positionals: MANY },
  "bots resume": { options: { ...SELECT, "dry-run": { type: "boolean" } }, positionals: MANY },
  "bots stop": { options: { ...SELECT, ...CAREFUL }, positionals: MANY },
  stop: { options: { ...SELECT, ...CAREFUL }, positionals: MANY },
  "threads list": { options: {}, positionals: 1 },
  "threads clear": { options: CAREFUL, positionals: 1 },
  "threads delete": { options: CAREFUL, positionals: MANY },
  "threads archive": { options: {}, positionals: MANY },
  "threads unarchive": { options: {}, positionals: MANY },
  "computers list": { options: {}, positionals: 0 },
  "computers start": { options: { "dry-run": { type: "boolean" } }, positionals: 1 },
  "computers sleep": { options: { "dry-run": { type: "boolean" } }, positionals: 1 },
  doctor: { options: { bot: TARGET.bot, thread: TARGET.thread, wait: { type: "string" }, host: { type: "boolean" }, data: { type: "boolean" }, fix: { type: "boolean" }, recover: { type: "string" }, "data-dir": { type: "string" }, domain: { type: "string" } }, positionals: 0 },
  bots: { options: {}, positionals: 0 },
  channels: { options: {}, positionals: 0 },
  models: { options: {}, positionals: 1 },
  messages: { options: { ...TARGET, limit: { type: "string" } }, positionals: 1 },
  send: { options: { ...TARGET, ...TEXT, title: { type: "string" }, "send-id": { type: "string" }, "dry-run": { type: "boolean" } }, positionals: 2 },
  "send-channel": { options: { ...TARGET, ...TEXT, title: { type: "string" }, "send-id": { type: "string" }, "dry-run": { type: "boolean" } }, positionals: 2 },
  run: {
    options: { ...TARGET, ...TEXT, ...WAITING, title: { type: "string" }, wait: { type: "string" }, export: { type: "string" }, force: { type: "boolean" },
      "send-id": { type: "string" } },
    positionals: 2,
  },
  wait: { options: { ...TARGET, ...WAITING, for: { type: "string" }, since: { type: "string" } }, positionals: 1 },
  interrupt: { options: { ...TARGET, tree: { type: "boolean" }, "dry-run": { type: "boolean" } }, positionals: 1 },
  "new-bot": {
    options: { name: { type: "string" }, title: { type: "string" }, team: { type: "string" }, section: { type: "string" },
      model: { type: "string" }, instance: { type: "string" }, effort: { type: "string" } },
    positionals: 1,
  },
  "new-channel": { options: { name: { type: "string" }, members: { type: "string" }, team: { type: "string" }, section: { type: "string" } }, positionals: 1 },
  "set-model": { options: { ...TARGET, model: { type: "string" }, instance: { type: "string" }, effort: { type: "string" }, "dry-run": { type: "boolean" } }, positionals: 1 },
  edit: { options: { ...TARGET, ...TEXT, message: { type: "string" }, "dry-run": { type: "boolean" } }, positionals: 2 },
  export: {
    options: { ...TARGET, out: { type: "string" }, root: { type: "string" }, since: { type: "string" }, "max-files": { type: "string" },
      "max-screens": { type: "string" }, "max-bytes": { type: "string" }, force: { type: "boolean" } },
    positionals: 1,
  },
  events: {
    options: { thread: { type: "string", multiple: true }, job: { type: "string" }, "until-settled": { type: "boolean" },
      kind: { type: "string" }, since: { type: "string" }, screens: { type: "boolean" },
      // the output is always JSON lines; --jsonl says so and changes nothing
      jsonl: { type: "boolean" } },
    positionals: 0,
  },
  "team apply": {
    options: { "dry-run": { type: "boolean" }, check: { type: "boolean" }, prune: { type: "boolean" },
      "rotate-secrets": { type: "boolean" }, "wait-idle": { type: "string" } },
    positionals: 1,
  },
  "team export": { options: { team: { type: "string", multiple: true }, out: { type: "string" } }, positionals: 0 },
  "engine set": {
    options: { "key-env": { type: "string" }, "key-file": { type: "string" }, "base-url": { type: "string" },
      "only-claude-api": { type: "boolean" }, install: { type: "boolean" }, rotate: { type: "boolean" }, "no-check": { type: "boolean" }, "dry-run": { type: "boolean" } },
    positionals: 1,
  },
  "engine list": { options: {}, positionals: 0 },
  connect: {
    options: { code: { type: "string" }, out: { type: "string" }, label: { type: "string" }, client: { type: "boolean" }, force: { type: "boolean" } },
    positionals: 1,
  },
  chat: { options: { bot: TARGET.bot, channel: TARGET.channel, thread: TARGET.thread }, positionals: 1 },
  mcp: { options: {}, positionals: 0 },
  completion: { options: {}, positionals: 1 },
  "token create": { options: { out: { type: "string" }, scope: { type: "string" }, expires: { type: "string" }, force: { type: "boolean" } }, positionals: 1 },
  "platform provision": {
    options: { tenant: { type: "string" }, out: { type: "string" }, force: { type: "boolean" }, name: { type: "string" }, title: { type: "string" },
      instructions: { type: "string" }, model: { type: "string" }, "no-test": { type: "boolean" } },
    positionals: 1,
  },
  "platform install": { options: { tenant: { type: "string" }, out: { type: "string" }, force: { type: "boolean" } }, positionals: 1 },
  "platform rotate": { options: { tenant: { type: "string" }, out: { type: "string" }, force: { type: "boolean" } }, positionals: 1 },
  "platform recover": { options: { tenant: { type: "string" }, out: { type: "string" }, force: { type: "boolean" } }, positionals: 1 },
  "platform disable": { options: { tenant: { type: "string" } }, positionals: 1 },
  "token list": { options: {}, positionals: 0 },
  "token revoke": { options: {}, positionals: 1 },
};

export const COMMAND_NAMES: readonly string[] = Object.keys(VERBS);
/** The options a command takes, each with whether a value follows it. */
export const optionsOf = (verb: string): ReadonlyMap<string, boolean> => new Map(VERBS[verb] ? Object.entries({ ...VERBS[verb].options, ...GLOBAL }).map(([name, option]) => [name, option.type === "string"]) : []);
export const HEADLESS_VERBS: ReadonlySet<string> = new Set(COMMAND_NAMES.map((verb) => verb.split(" ")[0]!));

/** Verbs that change something; control-omb refuses them on a discovered server. */
export const MUTATING_VERBS: ReadonlySet<string> = new Set([
  "chat", "send", "send-channel", "run", "interrupt", "new-bot", "new-channel", "set-model", "edit", "team apply", "engine set", "token create", "token revoke",
  "platform provision", "platform install", "platform rotate", "platform recover", "platform disable",
  "bots delete", "bots pause", "bots resume", "bots stop", "stop", "threads clear", "threads delete", "threads archive", "threads unarchive", "computers start", "computers sleep",
]);

export type Flags = Record<string, string | boolean | string[] | undefined>;

export interface ParsedCommand {
  verb: string;
  flags: Flags;
  positionals: string[];
}

const SUBCOMMANDS = new Map([["team", ["apply", "export"]], ["engine", ["set", "list"]], ["token", ["create", "list", "revoke"]],
  ["platform", ["provision", "install", "rotate", "recover", "disable"]],
  ["threads", ["list", "clear", "delete", "archive", "unarchive"]], ["computers", ["list", "start", "sleep"]]]);
/** `bots` alone still lists them, as it always has. */
const OPTIONAL_SUBCOMMANDS = new Map([["bots", ["list", "get", "delete", "pause", "resume", "stop"]]]);

/** Strict: an unknown flag or a missing value is a usage error (exit 2). */
export function parseCommand(argv: readonly string[]): ParsedCommand {
  const [head, ...rest] = argv;
  if (!head) throw usageError("name a verb", "run openmausbot help");
  let verb = head;
  let args = rest;
  const optional = OPTIONAL_SUBCOMMANDS.get(head);
  if (optional?.includes(rest[0] ?? "")) {
    verb = `${head} ${rest[0]}`;
    args = rest.slice(1);
  } else if (optional && rest[0] && !rest[0].startsWith("-")) {
    throw usageError(`${head} takes one of: ${optional.join(", ")}`, didYouMean(rest[0], optional, `run openmausbot help ${head}`, (action) => `openmausbot ${head} ${action}`));
  }
  const actions = SUBCOMMANDS.get(head);
  if (actions) {
    const action = rest[0];
    if (!action || !actions.includes(action)) {
      if (action === "--help" || action === "-h") return { verb: head, flags: { help: true }, positionals: [] };
      throw usageError(`${head} needs one of: ${actions.join(", ")}`, didYouMean(action ?? "", actions, `run openmausbot help ${head}`, (known) => `openmausbot ${head} ${known}`));
    }
    verb = `${head} ${action}`;
    args = rest.slice(1);
  }
  const spec = VERBS[verb];
  if (!spec) throw usageError(`unknown verb "${head}"`, didYouMean(head, HEADLESS_VERBS, "run openmausbot help", (known) => `openmausbot ${known}`));
  const options = { ...GLOBAL, ...spec.options };
  let parsed: { values: Flags; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...args], options, strict: true, allowPositionals: true }) as typeof parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const unknown = /^Unknown option '(-+)([^']*)'/.exec(message);
    if (!unknown) throw usageError(message.replace(/^Option '(--[\w-]+) <value>' argument missing$/, "$1 needs a value"), `run openmausbot help ${verb}`);
    throw usageError(`${verb} has no option ${unknown[1]}${unknown[2]}`,
      didYouMean(unknown[2]!, Object.keys(options), `run openmausbot help ${verb}, or put -- before text that starts with a dash`, (known) => `--${known}`));
  }
  if (!parsed.values.help && parsed.positionals.length > spec.positionals) {
    throw usageError(spec.positionals ? `${verb} takes at most ${spec.positionals} value${spec.positionals === 1 ? "" : "s"} besides its flags; put text with spaces in quotes` : `${verb} takes no values, only flags`,
      `run openmausbot help ${verb}`);
  }
  return { verb, flags: parsed.values, positionals: parsed.positionals };
}

export const flag = (flags: Flags, name: string): string | undefined => {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
};

export function requiredFlag(flags: Flags, name: string): string {
  const value = flag(flags, name)?.trim();
  if (!value) throw usageError(`--${name} is required`);
  return value;
}

const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/;
const DAY = 24 * 3_600_000;
const UNIT: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: DAY };

/** `90`, `90s`, `5m`, `2h`, `30d` (a bare number is seconds) to milliseconds. */
export function parseDuration(raw: string, name: string, bounds: { min?: number; max?: number } = {}): number {
  const match = DURATION.exec(raw.trim());
  const min = bounds.min ?? 1_000;
  const max = bounds.max ?? DAY;
  const ms = match ? Math.round(Number(match[1]) * UNIT[match[2] ?? "s"]!) : NaN;
  if (!Number.isFinite(ms) || ms < min || ms > max) {
    throw usageError(`${name} must be a duration from ${describeMs(min)} to ${describeMs(max)}, such as ${max > DAY ? "12h, 30d or 90d" : "90, 90s, 5m or 2h"}`);
  }
  return ms;
}

export const describeMs = (ms: number): string =>
  ms === 0 ? "0s" : ms > DAY && ms % DAY === 0 ? `${ms / DAY}d` : ms % 3_600_000 === 0 ? `${ms / 3_600_000}h`
    : ms % 60_000 === 0 ? `${ms / 60_000}m` : ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`;

const SIZE = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i;
const SIZE_UNIT: Record<string, number> = { b: 1, kb: 1_000, mb: 1_000_000, gb: 1_000_000_000 };

/** `500MB`, `2GB`, `1024` (bytes) to bytes. */
export function parseSize(raw: string, name: string): number {
  const match = SIZE.exec(raw.trim());
  const bytes = match ? Math.round(Number(match[1]) * SIZE_UNIT[(match[2] ?? "b").toLowerCase()]!) : NaN;
  if (!Number.isFinite(bytes) || bytes < 1) throw usageError(`${name} must be a size such as 500MB, 2GB or 1048576`);
  return bytes;
}

export function parseCount(raw: string | undefined, name: string, fallback: number, max: number, min = 1): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw usageError(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

export function oneOf<T extends string>(raw: string | undefined, name: string, allowed: readonly T[], fallback: T): T {
  if (raw === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) throw usageError(`${name} must be one of: ${allowed.join(", ")}`);
  return raw as T;
}

/** A backup being restored is checked and copied in one go before the server listens, and a server stopped part-way starts
 * that over: the desktop app waits as long (SERVER_RESTORE_BOOT_TIMEOUT_MS in electron/server-boot-probe.mjs). */
const RESTORE_READY_TIMEOUT_MS = 30 * 60_000;
/** Drain-on-stop deployments often host large data directories whose startup takes longer than a minute. */
const DRAIN_READY_TIMEOUT_MS = 10 * 60_000;

/** How long `serve` waits for the server's HTTP health before giving up: `OMB_SERVE_READY_TIMEOUT_MS`,
 * else 10m when `OMB_DRAIN_ON_STOP=1`, else 60s. A bare number is milliseconds, as the name says; `5m` and the like
 * also read. An unreadable value keeps the default; a machine with a cold start needs this without a rebuild. At least
 * RESTORE_READY_TIMEOUT_MS while a restore waits in the data folder. */
export function serveReadyTimeoutMs(env: NodeJS.ProcessEnv): number {
  const restoring = env.OMB_DATA_DIR && existsSync(join(env.OMB_DATA_DIR, ".backups", "pending-restore.json"));
  const fallback = env.OMB_DRAIN_ON_STOP?.trim() === "1" ? DRAIN_READY_TIMEOUT_MS : 60_000;
  return Math.max(configuredReadyTimeoutMs(env, fallback), restoring ? RESTORE_READY_TIMEOUT_MS : 0);
}

function configuredReadyTimeoutMs(env: NodeJS.ProcessEnv, fallback: number): number {
  const raw = env.OMB_SERVE_READY_TIMEOUT_MS?.trim();
  if (!raw) return fallback;
  try { return parseDuration(/^\d+$/.test(raw) ? `${raw}ms` : raw, "OMB_SERVE_READY_TIMEOUT_MS", { min: 5_000, max: 3_600_000 }); }
  catch { return fallback; }
}

/** The UI folder `serve` hands the server: a pre-set OMB_STATIC_DIR, else the bundled one. */
export function uiDirectory(bundled: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  return env.OMB_STATIC_DIR || bundled;
}
