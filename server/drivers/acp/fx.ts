import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

import { botBox } from "../../bot-box/box.ts";
import { spawnAllowEnv } from "../../bot-box/env.ts";
import { homeProgramsDistrusted } from "../../bot-box/program-trust.ts";
import type { ModelCatalog, ProviderErrorCode, SendTurnInput } from "../../contracts.ts";
import { VERCEL_CREDENTIAL_ENV } from "../../credential-env.ts";
import { engineHomes } from "../../engine-homes/engine-homes.ts";
import { engineHomesRoot } from "../../engine-homes/layout.ts";
import { augmentedPath, findCliCandidates, homeProgramDirs } from "../../env-path.ts";
import { busyOf, inconclusiveFailure } from "../../harness/probe-hold.ts";
import { execCliBoxed } from "../../procs.ts";
import { elicitationContent, elicitationForm } from "../mcp-elicitation-form.ts";
import type { AcpMcpServer } from "../turn-mcp.ts";
import { createAcpDriver } from "./core.ts";
import { discoverAcpModels, discoverAcpModelVariants, type AcpDiscoveryOptions } from "./custom-model-catalog.ts";
import type { AcpElicitationFormResult } from "./elicitation.ts";
import { AcpReportedFailure } from "./failure-words.ts";
import { probeAcpVersion } from "./version-probe.ts";

const DRIVER = "fxAgent";
const CREDENTIALS = [...VERCEL_CREDENTIAL_ENV, "GEMINI_API_KEY"];
const BOX_ALLOW_ENV = [...CREDENTIALS, "FX_HOME"];
const LOGIN_NOTE = "fx needs a working sign-in. Run `fx login` in a terminal, then check `fx status --json`.";
const KEYCHAIN_NOTE = "fx could not read saved credentials from the system keychain. Unlock the keychain, set FX_DISABLE_KEYCHAIN=1 with credentials in ~/.fx, or set AI_GATEWAY_API_KEY, then try again.";
const KEYCHAIN_ERROR = /\b(?:keychain|credential storage|authentication storage|stored api key)\b/i;
const FX_HOST_PROMPT_PREFIX = "fx asks: ";
const INSTALL = "curl -fsSL https://fx.sh/setup.sh | bash";
const AGENT_DEFAULT = { id: "agent-default", label: "fx default" };
const MODELS: ModelCatalog = { default: AGENT_DEFAULT.id, options: [{ ...AGENT_DEFAULT, custom: true }] };
const DISCOVERY: AcpDiscoveryOptions = {
  engine: DRIVER, passthrough: AGENT_DEFAULT, custom: true, variants: true, maxModels: 1024, variantLimit: 64,
  lateCatalogMs: 3_000, exitGraceMs: 1_000,
};
const PLATFORM_NOTE = "fx requires macOS or Linux.";

// fx 0.0.21 saves both ACP mode setters to settings.json. Only the flag after acp is process-local.
function fxArgs(mode: SendTurnInput["approvalMode"], fullAuto: boolean): string[] {
  const level = mode ?? (fullAuto ? "full" : "ask");
  return ["acp", "--permission-mode", level === "full" ? "full-access" : level === "auto" ? "auto" : "ask"];
}

export interface FxStatusAuth {
  valid: boolean;
  authenticated: boolean;
  auth?: string;
  expired?: boolean;
  inconclusive?: true;
  reason?: string;
}

/** Parses `fx status --json` stdout; exits 0 even when `auth` is `"missing"` or `auth_expired` is `true`. */
export function parseFxStatusAuth(stdout: string): FxStatusAuth {
  const lines = stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[index]!);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    if (record.kind !== undefined && record.kind !== "status") continue;
    if (typeof record.auth !== "string") continue;
    const auth = record.auth.trim();
    const expired = record.auth_expired === true;
    return {
      valid: true,
      authenticated: auth.length > 0 && auth.toLowerCase() !== "missing" && !expired,
      auth,
      expired,
    };
  }
  return { valid: false, authenticated: false };
}

// fx 0.0.21 reads the macOS Keychain, ~/.fx, and selected-provider env vars. Its status command exits zero even when signed out.
export function probeFxStatus(
  env: Record<string, string | undefined>,
  cli: string,
  allowEnv?: readonly string[],
  timeout = 8_000,
): Promise<FxStatusAuth> {
  const boxAllow = [...new Set([...(allowEnv ?? []), ...BOX_ALLOW_ENV.filter((name) => env[name] !== undefined)])];
  return new Promise<FxStatusAuth>((resolvePromise) => {
    execCliBoxed(cli, ["status", "--json"], { env, timeout, box: { engine: DRIVER, allowEnv: boxAllow } },
      (error, stdout) => {
        if (!error) return resolvePromise(parseFxStatusAuth(stdout));
        if (inconclusiveFailure(error)) {
          return resolvePromise({ valid: false, authenticated: false, inconclusive: true, reason: error.message });
        }
        resolvePromise({ valid: false, authenticated: false });
      });
  });
}

// fx 0.0.21 (output_contracts.zig) reports "Gemini API key" for Google API-key auth rather than the env var name.
const FX_AUTH_ENV_ALIASES: Readonly<Record<string, string>> = {
  "gemini api key": "GEMINI_API_KEY",
};

function fxApiKeyAccount(
  env: Record<string, string | undefined>,
  status: FxStatusAuth,
): { account?: { method: "api-key" } } {
  if (!status.valid || !status.authenticated || !status.auth) return {};
  const raw = status.auth.split(/\s+·\s+/u)[0]?.trim();
  const source = raw ? (FX_AUTH_ENV_ALIASES[raw.toLowerCase()] ?? raw) : undefined;
  if (!source || !CREDENTIALS.includes(source)) return {};
  return env[source]?.trim() ? { account: { method: "api-key" } } : {};
}

function rpcErrorInfo(error: unknown): { code: unknown; message: string } {
  if (!error || typeof error !== "object") return { code: undefined, message: "" };
  const record = error as { code?: unknown; message?: unknown };
  return { code: record.code, message: typeof record.message === "string" ? record.message : "" };
}

export function isFxKeychainRpcError(error: unknown): boolean {
  const { code, message } = rpcErrorInfo(error);
  return code === -32600 && KEYCHAIN_ERROR.test(message);
}

function classifyError(error: unknown): ProviderErrorCode | undefined {
  return rpcErrorInfo(error).code === -32000 ? "invalid_credentials" : undefined;
}

function fxReportedFailure(error: unknown): Error | undefined {
  if (!isFxKeychainRpcError(error)) return undefined;
  return Object.assign(new AcpReportedFailure({ message: KEYCHAIN_NOTE }, false), {
    code: -32600,
    acpKeepResumeFailure: true,
  });
}

function executable(file: string): boolean {
  if (!isAbsolute(file)) return false;
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function missingMcpExecutable(name: string): Error {
  // ACP invalid params keeps a failed resume from falling back to a new session.
  return Object.assign(
    new Error(`fx could not find the executable for MCP server "${name}". Set an absolute command path.`),
    { code: -32602 },
  );
}

function mcpLookupPath(env?: Record<string, string | undefined>): string {
  const base = augmentedPath();
  if (!homeProgramsDistrusted() && !botBox.enabled()) return base;
  const place = engineHomes.place(), scope = engineHomes.scope();
  const audienceDir = place && scope ? join(engineHomesRoot(place.dataDir), scope) : null;
  const boxHome = audienceDir ?? (env?.HOME && isAbsolute(env.HOME) ? env.HOME : botBox.startOptions()?.home ?? homedir());
  const existing = new Set(base.split(delimiter).filter(Boolean));
  const extra = homeProgramDirs(resolve(boxHome)).filter((dir) => !existing.has(dir));
  return extra.length ? [base, ...extra].filter(Boolean).join(delimiter) : base;
}

function fxMcpServer(server: AcpMcpServer, cwd?: string, env?: Record<string, string | undefined>): AcpMcpServer {
  if (!("command" in server) || isAbsolute(server.command)) return server;
  if (/[/\\]/.test(server.command)) {
    const candidate = cwd ? resolve(cwd, server.command) : "";
    if (candidate && executable(candidate)) return { ...server, command: candidate };
    throw missingMcpExecutable(server.name);
  }
  const rawPath = server.env.find((entry) =>
    entry.name === "PATH" || (process.platform === "win32" && entry.name.toUpperCase() === "PATH"))?.value;
  const path = rawPath === undefined ? mcpLookupPath(env) : rawPath
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => isAbsolute(dir) ? dir : cwd ? resolve(cwd, dir) : "")
    .filter(Boolean)
    .join(delimiter);
  const command = findCliCandidates(server.command, path).find(executable);
  if (command) return { ...server, command };
  throw missingMcpExecutable(server.name);
}

interface DescriptionDpCell {
  count: number;
  ways: number;
  action: number;
}

function matchQuestionDescriptions(lines: readonly string[], labels: readonly string[]): Map<number, string> {
  const result = new Map<number, string>();
  const n = lines.length;
  const m = labels.length;
  if (n === 0 || m === 0) return result;

  const matches: number[][] = lines.map((line) => {
    if (!line.startsWith("- ")) return [];
    const afterDash = line.slice(2);
    const hits: number[] = [];
    for (let opt = 0; opt < m; opt++) {
      if (afterDash.startsWith(`${labels[opt]}: `)) hits.push(opt);
    }
    return hits;
  });
  if (matches[0]!.length === 0) return result;

  const merge = (a: DescriptionDpCell, b: DescriptionDpCell): DescriptionDpCell => {
    if (b.count > a.count) return b;
    if (b.count < a.count) return a;
    return { count: a.count, ways: Math.min(2, a.ways + b.ways), action: a.action };
  };

  const dp: DescriptionDpCell[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m }, () => ({ count: 0, ways: 1, action: -1 })),
  );
  let firstChoice: DescriptionDpCell = { count: 0, ways: 0, action: -1 };

  for (let i = n - 1; i >= 0; i--) {
    const nextRow = dp[i + 1]!;
    const starts: Array<DescriptionDpCell | undefined> = Array.from({ length: m });
    for (const opt of matches[i]!) {
      const after = nextRow[opt]!;
      starts[opt] = { count: 1 + after.count, ways: after.ways, action: opt };
    }
    const suffix: DescriptionDpCell[] = Array.from({ length: m + 1 }, () => ({ count: -1, ways: 0, action: -1 }));
    for (let opt = m - 1; opt >= 0; opt--) {
      const start = starts[opt];
      suffix[opt] = start ? merge(suffix[opt + 1]!, start) : suffix[opt + 1]!;
    }
    if (i === 0) {
      firstChoice = suffix[0]!;
      break;
    }
    const row = dp[i]!;
    for (let last = 0; last < m; last++) {
      const cont: DescriptionDpCell = { count: nextRow[last]!.count, ways: nextRow[last]!.ways, action: -1 };
      row[last] = merge(cont, suffix[last + 1]!);
    }
  }

  if (firstChoice.ways !== 1 || firstChoice.action < 0) return result;

  let activeOpt = firstChoice.action;
  let activeLines = [lines[0]!.slice(2 + labels[activeOpt]!.length + 2)];
  const flush = () => {
    const joined = activeLines.join("\n").trim();
    if (joined) result.set(activeOpt, joined);
  };
  for (let i = 1; i < n; i++) {
    const action = dp[i]![activeOpt]!.action;
    if (action >= 0) {
      flush();
      activeOpt = action;
      activeLines = [lines[i]!.slice(2 + labels[activeOpt]!.length + 2)];
    } else {
      activeLines.push(lines[i]!);
    }
  }
  flush();
  return result;
}

// fx 0.0.21 (question_form.zig, ask_user_question.zig) writes option descriptions in params.message under each
// question's exact title as `- <label>: <description>` in option order with multiline continuation lines and no blank lines.
function parseFxOptionDescriptions(
  message: string,
  questions: ReadonlyArray<{ title: string; labels: readonly string[] }>,
): Array<Map<number, string>> {
  const out = questions.map(() => new Map<number, string>());
  if (!message.startsWith(FX_HOST_PROMPT_PREFIX)) return out;
  const body = message.slice(FX_HOST_PROMPT_PREFIX.length).replace(/\r\n?/gu, "\n");
  const multi = questions.length > 1;
  const headers = questions.map((question, index) => `${multi ? `${index + 1}. ` : ""}${question.title.replace(/\r\n?/gu, "\n")}`);
  const spans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (let index = 0; index < headers.length; index++) {
    const header = headers[index]!;
    const needle = index === 0 ? header : `\n\n${header}`;
    const found = index === 0 ? (body.startsWith(needle) ? 0 : -1) : body.indexOf(needle, cursor);
    if (found < 0) return out;
    if (index > 0) spans[index - 1]!.end = found;
    cursor = found + needle.length;
    spans.push({ start: cursor, end: body.length });
  }
  for (let index = 0; index < questions.length; index++) {
    const slice = body.slice(spans[index]!.start, spans[index]!.end);
    if (!slice.startsWith("\n")) continue;
    out[index] = matchQuestionDescriptions(slice.slice(1).split("\n"), questions[index]!.labels);
  }
  return out;
}

// fx 0.0.21 (src/acp/prompt.zig) prefixes host ask_user_question forms with "fx asks: " and forwarded MCP server
// forms with "fx received a form request from MCP server ...". Host forms carry up to 20 required answer_N choices.
function fxQuestions(params: Record<string, unknown>): AcpElicitationFormResult | null {
  if (typeof params.message !== "string" || !params.message.startsWith(FX_HOST_PROMPT_PREFIX)) return null;
  if (typeof params.serverName === "string" && params.serverName.trim()) return null;
  const fields = elicitationForm(params.requestedSchema, { maxFields: 20 });
  if (!fields) return null;
  fields.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  const schema = params.requestedSchema as { properties: Record<string, { title?: unknown; oneOf?: unknown }> };
  const metadata: Array<{ title: string; labels: readonly string[] }> = [];
  for (const [index, field] of fields.entries()) {
    const property = schema.properties[field.name]!;
    if (field.name !== `answer_${index + 1}` || field.ask.optional || field.kind !== "string"
      || !Array.isArray(property.oneOf) || !field.choiceValues) return null;
    if (typeof property.title !== "string" || !property.title.trim() || Buffer.byteLength(property.title) > 1024) return null;
    // fx 0.0.21 (question_form.zig) appends a trailing synthetic Other choice that never has a description line.
    const options = field.ask.options ?? [];
    const syntheticOther = options.at(-1)?.label === "Other" && field.choiceValues.get("Other") === "Other";
    const labels = (syntheticOther ? options.slice(0, -1) : options).map((option) => option.label);
    metadata.push({ title: property.title, labels });
  }
  const descriptions = parseFxOptionDescriptions(params.message, metadata);
  for (const [index, field] of fields.entries()) {
    const optionDescriptions = descriptions[index];
    if (optionDescriptions?.size && field.ask.options) {
      field.ask.options = field.ask.options.map((option, optionIndex) => {
        const description = optionDescriptions.get(optionIndex);
        return description ? { ...option, description } : option;
      });
    }
    field.ask.question = `${index + 1}. ${metadata[index]!.title.trim()}`;
    delete field.ask.header;
  }
  return {
    questions: fields.map((field) => field.ask),
    answered: (message) => elicitationContent(fields, message),
    tool: "ask_user_question",
    summary: params.message,
  };
}

export function createFxAgentDriver(platform: NodeJS.Platform, options?: { statusTimeoutMs?: number }) {
  const supported = platform === "darwin" || platform === "linux";
  const statusTimeoutMs = options?.statusTimeoutMs ?? 8_000;
  return createAcpDriver({
    driverKind: DRIVER,
    displayName: "fx",
    access: "custom",
    models: MODELS,
    defaultCli: "fx",
    nativeSource: "fx.acp",
    images: true,
    loginNote: LOGIN_NOTE,
    install: {
      command: { darwin: INSTALL, linux: INSTALL },
      docsUrl: "https://github.com/vercel-labs/fx",
      signInCommand: "fx login",
    },
    spawnArgs: (config, turn) => fxArgs(turn.approvalMode, config.fullAuto),
    credentialEnv: CREDENTIALS,
    boxAllowEnv: ["FX_HOME"],
    transformEnv(env) {
      env.FX_AUTO_UPGRADE = "0";
      env.FX_HERDR = "0";
    },
    pickAuthMethod: () => null,
    authFailure: "continue",
    isAuthenticated: (env, { cli }, _instanceId, allowEnv) =>
      probeFxStatus(env, cli, allowEnv, statusTimeoutMs).then((status) => status.valid && status.authenticated),
    classifyError,
    reportedFailure: fxReportedFailure,
    describeAccountError: (code) => code === "invalid_credentials" ? LOGIN_NOTE
      : "The provider selected in fx refused this request. Check its plan and available credits.",
    snapshot: supported ? async (env, config) => {
      const probe = await probeAcpVersion(config, env, { displayName: "fx" });
      if (!probe.version) {
        return {
          state: "unavailable",
          reason: probe.reason,
          ...(probe.reasonCode ? { reasonCode: probe.reasonCode } : {}),
          ...(probe.other ? { notEngineCli: true } : {}),
          ...busyOf(probe),
        };
      }
      const status = await probeFxStatus(env, config.cli, spawnAllowEnv({}, env, BOX_ALLOW_ENV), statusTimeoutMs);
      if (status.inconclusive) {
        return {
          state: "unavailable",
          reason: status.reason ?? "`fx status --json` did not finish in time.",
          busy: true,
        };
      }
      const authenticated = status.valid && status.authenticated;
      return {
        state: "available",
        version: probe.version,
        authenticated,
        ...fxApiKeyAccount(env, status),
      };
    } : async () => ({ state: "unavailable" as const, reason: PLATFORM_NOTE }),
    ...(supported ? {
      resolveModels: (env, config, _id, _fresh, allowEnv) =>
        discoverAcpModels(env, config.cli, fxArgs("ask", false), { ...DISCOVERY, allowEnv }),
      resolveModelVariants: (env, config, _id, model) =>
        discoverAcpModelVariants(env, config.cli, fxArgs("ask", false), model, { ...DISCOVERY, allowEnv: spawnAllowEnv({}, env, BOX_ALLOW_ENV) }),
    } : {
      resolveCommand: async () => { throw new Error(PLATFORM_NOTE); },
    }),
    resolveModelsOnCreate: false,
    selectModel: { configId: "model", agentDefault: AGENT_DEFAULT.id },
    modelVariants: true,
    ownMcpOverHttp: true,
    sessionSetupParams: (_init, _system, servers = [], cwd, env) => ({ mcpServers: servers.map((server) => fxMcpServer(server, cwd, env)) }),
    resumeMethod: "resume",
    closeBeforeLiveLoad: true,
    elicitation: { parseForm: fxQuestions },
    buildPromptText: (turn) => turn.system ? `${turn.system}\n\n${turn.text}` : turn.text,
  });
}

export const FxAgentDriver = createFxAgentDriver(process.platform);
