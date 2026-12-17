// Access tokens stay in the request header only, never in the JSON result.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InstanceConfigMap } from "./contracts.ts";
import { resolveClaudeConfigDir } from "./drivers/claude.ts";
import { codexHome } from "./drivers/codex-identity.ts"; import { chatgptAccountHome, chatgptAccountSignsInByDevice } from "./drivers/codex-account-home.ts";
import { codexHasCredits } from "./codex-credits.ts";
import { claudeExtraLabel, claudeModelWindow, claudeScopedWeekly } from "./claude-usage-models.ts";
import { sealedFixture } from "./env-path.ts";
import { AntigravityUsageSignedOut, readAntigravityUsage } from "./antigravity-usage.ts";

export type PlanDriver = "claude" | "codex" | "opencode" | "antigravity" | "grok";

export interface PlanWindow {
  available: boolean;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
  /** Whose allowance this window is when it is not the whole account's: the name of the Antigravity model group it came from. */
  meter?: string;
}

/** Money in the provider's minor units: 4631 with exponent 2 is 46.31. */
export interface PlanSpend {
  usedMinor: number;
  limitMinor: number;
  currency: string;
  exponent: number;
}

export interface PlanExtra {
  label: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt: string | null;
  /** The amounts behind the percent, on a budget in money. */
  spend?: PlanSpend;
}

export interface PlanModelUsage {
  name: string;
  windows: PlanExtra[];
}

export interface PlanWindows {
  plan: string | null;
  fiveHour: PlanWindow;
  weekly: PlanWindow;
  extra: PlanExtra[];
  models: PlanModelUsage[];
  codexCredits?: true; // Codex only: the ChatGPT account has credits to spend past a full window, or has no limit
}

export interface PlanProviderRow extends PlanWindows {
  checkedAt?: string;
  id: string;
  name: string;
  driver: string;
  ok: boolean;
  error: string | null;
}

export interface PlanUsageReport {
  grokPending?: boolean;
  fetchedAt: string;
  providers: PlanProviderRow[];
}

export interface PlanAccount {
  id: string;
  name: string;
  driver: PlanDriver;
  environment: Record<string, string | undefined>;
  configDir?: string;
  /** Antigravity and Grok only: the account's saved CLI path, resolved as its turns resolve it. */
  cli?: string;
  /** No usage reading: a ChatGPT plan signed in through OpenMausBot has no CLI login on disk, a Claude instance that runs on its own API key has no plan to read, and a Claude instance whose config sets `usageMeter: false` keeps its login unread (a refused turn still fails over). */
  noUsage?: true;
}

export interface PlanCredential {
  token: string | null;
  accountId: string | null;
  expired: boolean;
}

export interface CredentialReader {
  read(account: PlanAccount): PlanCredential | Promise<PlanCredential>;
}

export interface PlanResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type PlanFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal; method?: "POST"; body?: string; redirect?: "manual" },
) => Promise<PlanResponse>;

export interface PlanUsageDeps {
  fetch: PlanFetch;
  credentials: CredentialReader;
  now?: () => number;
  timeoutMs?: number;
  claudeRefresh?: {
    get(id: string): { readTerminalSignIn?: () => Promise<boolean> } | null;
    renewed(id: string, checkedSince: number): void | Promise<void>;
  };
  /** Antigravity's report from its CLI; null when the account's runtime has none to give. */
  antigravity?: (account: PlanAccount) => Promise<unknown>;
  /** SuperGrok's `x.ai/billing` reply from its CLI; null when it has none to give. */
  grok?: (account: PlanAccount) => Promise<unknown>;
}

export interface CredentialSource {
  readText: (path: string) => string | null;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  readClaudeKeychain?: (service: string) => string | null | Promise<string | null>;
  /** OpenCode v2's logins from its database, keyed by provider as v1's auth.json was; null when there is none. */
  readOpenCodeStore?: (path: string) => string | null;
}

const PROVIDER_TIMEOUT_MS = 8_000;
const PLAN_USAGE_CACHE_MS = 45_000;
const CREDENTIAL_READ_MAX_BYTES = 1_000_000;
const KEYCHAIN_TIMEOUT_MS = 5_000;
const KEYCHAIN_MAX_BUFFER = 1_000_000;
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const MONTHLY_SPEND = "Monthly spend";
const EXTRA_USAGE = "Extra Usage";

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
// OpenCode Go's own allowance: the rolling window, the weekly one and the month's, as the CLI reads them.
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

const FIVE_HOUR_MIN_SECONDS = 3 * 3600;
const FIVE_HOUR_MAX_SECONDS = 8 * 3600;
const WEEK_MIN_SECONDS = 5 * 86400;
const WEEK_MAX_SECONDS = 9 * 86400;

const DRIVER_OF: Record<string, PlanDriver> = { claudeAgent: "claude", codex: "codex", opencodeGo: "opencode", antigravityAgent: "antigravity", grokAgent: "grok" };

const PRODUCT_NAME: Record<PlanDriver, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  grok: "Grok",
};

export function planAccountsFromInstances(instances: InstanceConfigMap, env: NodeJS.ProcessEnv = process.env): PlanAccount[] {
  const accounts: PlanAccount[] = [];
  for (const [id, entry] of Object.entries(instances)) {
    const driver = DRIVER_OF[entry.driver];
    if (!driver) continue;
    const config = asRecord(entry.config), configDir = typeof config?.configDir === "string" ? config.configDir : undefined;
    if (driver === "grok" && (entry.enabled === false || config?.usageMeter === false)) continue;
    const ownCodexHome = driver === "codex" && chatgptAccountSignsInByDevice(config, env, id);
    accounts.push({
      id,
      name: entry.displayName?.trim() || PRODUCT_NAME[driver],
      driver,
      environment: { ...entry.environment, ...(ownCodexHome ? { CODEX_HOME: chatgptAccountHome(id) } : {}) },
      ...(configDir ? { configDir } : {}),
      ...((driver === "antigravity" || driver === "grok") && typeof config?.cli === "string" ? { cli: config.cli } : {}),
      // Reading ~/.codex/auth.json for a browser-signed ChatGPT plan would report (and hold it on) another account's limit.
      ...((config?.authMode === "chatgpt-plan" && !ownCodexHome) || (driver === "claude" && (config?.usageMeter === false || config?.requireApiKey === true)) ? { noUsage: true as const } : {}),
    });
  }
  return accounts;
}

export function parseClaudeUsage(body: unknown): PlanWindows {
  const root = claudeRoot(body);
  const extra: PlanExtra[] = [];
  const models: PlanModelUsage[] = [];
  if (root) {
    const weeklyExtra: string[] = [];
    for (const [key, value] of Object.entries(root)) {
      if (key === "five_hour" || key === "seven_day" || key === "spend" || key === "extra_usage") continue;
      if (!/^[a-z][a-z0-9_]{0,40}$/i.test(key)) continue;
      const window = readClaudeWindow(value);
      if (!window) continue;
      const model = claudeModelWindow(key);
      if (model) addModelWindow(models, model.name, extraLine(model.window, window));
      else {
        const label = claudeExtraLabel(key);
        extra.push(extraLine(label, window));
        if (key.startsWith("seven_day_")) weeklyExtra.push(label);
      }
    }
    const keyed = [...models.filter((model) => model.windows.some((line) => line.label === "Weekly")).map((model) => model.name), ...weeklyExtra];
    for (const limit of claudeScopedWeekly(root.limits, keyed)) addModelWindow(models, limit.name, extraLine("Weekly", openWindow(limit.usedPercent, isoOrNull(limit.resetsAt))));
  }
  sortModelWindows(models);
  const fiveHour = (root && readClaudeWindow(root.five_hour)) ?? closedWindow();
  const weekly = (root && readClaudeWindow(root.seven_day)) ?? closedWindow();
  const budget = root && readClaudeBudget(root, fiveHour.available || weekly.available);
  if (budget) extra.unshift(budget);
  return {
    plan: planLabel(root?.subscription_type ?? root?.plan ?? root?.plan_type),
    fiveHour,
    weekly,
    extra,
    models,
  };
}

export function parseCodexUsage(body: unknown): PlanWindows {
  const root = asRecord(body);
  const assigned = assignDurationWindows(durationWindows(root?.rate_limit));
  const models: PlanModelUsage[] = [];
  const extra = [...assigned.extra];
  if (root) collectCodexNamedLimits(root, models, extra);
  sortModelWindows(models);
  return { ...assigned, extra, models, plan: planLabel(root?.plan_type ?? root?.plan), ...(codexHasCredits(root?.credits) ? { codexCredits: true as const } : {}) };
}


/** `agy usage --json` groups models that share limits; each group has a `5h` and a `weekly` bucket with the fraction
 * left. The headline windows are the tightest group's, and with more than one group each is listed by name. */
export function parseAntigravityUsage(body: unknown): PlanWindows {
  const data = asRecord(asRecord(asRecord(body)?.command)?.data);
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  let fiveHour = closedWindow(), weekly = closedWindow();
  const models: PlanModelUsage[] = [];
  for (const group of groups.map(asRecord)) {
    const name = typeof group?.name === "string" ? group.name : "Antigravity";
    const windows: PlanExtra[] = [];
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets.map(asRecord) : []) {
      const left = finiteNumber(bucket?.remaining_fraction);
      if (left == null || (bucket?.window !== "5h" && bucket?.window !== "weekly")) continue;
      // Each headline window is the tightest group's, so it carries that group's name.
      const window = { ...openWindow(100 - left * 100, isoOrNull(bucket.reset_time)), meter: name };
      if (bucket.window === "5h") {
        if (!fiveHour.available || window.usedPercent! > fiveHour.usedPercent!) fiveHour = window;
        windows.push(extraLine("5-hour", window));
      } else {
        if (!weekly.available || window.usedPercent! > weekly.usedPercent!) weekly = window;
        windows.push(extraLine("Weekly", window));
      }
    }
    if (windows.length) models.push({ name, windows });
  }
  return { plan: null, fiveHour, weekly, extra: [], models: models.length > 1 ? models : [] };
}

/** OpenCode Go answers with a meter per window: the running one, the week's and the month's. */
export function parseOpenCodeUsage(body: unknown): PlanWindows {
  const usage = asRecord(asRecord(body)?.usage);
  const [rolling, weekly, monthly] = [usage?.rolling, usage?.weekly, usage?.monthly].map(openCodeMeter);
  return {
    plan: rolling || weekly || monthly ? "Go" : null,
    fiveHour: rolling ?? closedWindow(),
    weekly: weekly ?? closedWindow(),
    extra: monthly ? [extraLine("Monthly", monthly)] : [], models: [],
  };
}

/** One meter of Go's allowance: `percent` is what it has used, and `resetsAt` comes as an ISO stamp. */
function openCodeMeter(value: unknown): PlanWindow | null {
  const record = asRecord(value);
  const used = finiteNumber(record?.percent);
  if (used == null) return null;
  return openWindow(used, isoOrNull(record?.resetsAt));
}

export function fileCredentialReader(source: CredentialSource): CredentialReader {
  const env = source.env ?? process.env;
  const now = source.now ?? Date.now;
  return {
    async read(account) {
      const merged: NodeJS.ProcessEnv = { ...env, ...account.environment };
      const at = now();
      if (account.driver === "claude") return readClaudeCredential(account, merged, source, at);
      if (account.driver === "codex") return readCodexCredential(merged, source.readText, at);
      return readOpenCodeCredential(merged, source.readText, at, source.readOpenCodeStore);
    },
  };
}

export function defaultCredentialReader(env: NodeJS.ProcessEnv = process.env): CredentialReader {
  return fileCredentialReader({
    env,
    readText(path) {
      try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > CREDENTIAL_READ_MAX_BYTES) return null;
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    readOpenCodeStore: readOpenCodeDatabase,
    ...(process.platform === "darwin" && !sealedFixture() ? { readClaudeKeychain: readDarwinClaudeKeychain } : {}),
  });
}

export async function fetchPlanUsage(accounts: PlanAccount[], deps: PlanUsageDeps): Promise<PlanUsageReport> {
  const now = deps.now?.() ?? Date.now();
  const providers = (await Promise.all(accounts.filter((account) => !account.noUsage).map((account) => fetchProvider(account, deps)))).filter((row) => row !== null);
  return { fetchedAt: new Date(now).toISOString(), providers };
}

let cachedReport: { at: number; key: string; accounts: Set<string>; report: PlanUsageReport } | null = null;

export function clearPlanUsageCache(): void {
  cachedReport = null;
  grokReads.clear();
}

interface GrokRead {
  pending?: Promise<void>;
  row?: PlanProviderRow | null;
  at: number;
}
const grokReads = new Map<string, GrokRead>();
let grokQueue = Promise.resolve();

function grokRead(account: PlanAccount, deps: PlanUsageDeps, refresh: boolean, now: number, env: NodeJS.ProcessEnv): GrokRead {
  const identity = [account.id, account.name, account.cli, env.GROK_HOME, env.HOME, env.USERPROFILE, Object.entries(account.environment).sort(([a], [b]) => a.localeCompare(b))];
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  for (const [id, read] of grokReads) {
    if (!read.pending && now - read.at >= PLAN_USAGE_CACHE_MS) grokReads.delete(id);
  }
  const existing = grokReads.get(key);
  if (existing && (!refresh || existing.pending)) return existing;
  const read: GrokRead = { at: now };
  grokReads.set(key, read);
  read.pending = grokQueue.then(async () => {
    const row = await fetchGrok(account, deps);
    read.at = deps.now?.() ?? Date.now();
    read.row = row && { ...row, checkedAt: new Date(read.at).toISOString() };
    delete read.pending;
  });
  grokQueue = read.pending;
  return read;
}

export async function loadPlanUsage(input: {
  accounts: PlanAccount[];
  refresh?: boolean;
  claudeRefresh?: PlanUsageDeps["claudeRefresh"];
  now?: number;
  fetch?: PlanFetch;
  credentials?: CredentialReader;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  antigravity?: PlanUsageDeps["antigravity"];
  grok?: PlanUsageDeps["grok"];
}): Promise<PlanUsageReport> {
  const now = input.now ?? Date.now();
  const deps: PlanUsageDeps = {
    fetch: input.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    credentials: input.credentials ?? defaultCredentialReader(input.env),
    now: input.now === undefined ? Date.now : () => now,
    timeoutMs: input.timeoutMs,
    grok: input.grok ?? (async (account) => {
      const { readGrokUsage } = await import("./grok-usage.ts");
      return readGrokUsage(account.cli ?? "grok", { ...(input.env ?? process.env), ...account.environment }, input.timeoutMs);
    }),
    claudeRefresh: input.refresh ? input.claudeRefresh : undefined,
    antigravity: input.antigravity ?? ((account) => readAntigravityUsage(account.id, account.cli, { ...(input.env ?? process.env), ...account.environment })),
  };
  const accounts = input.accounts.filter(account => account.driver !== "grok");
  const reads = input.accounts.filter(account => account.driver === "grok" && !account.noUsage)
    .map(account => ({ account, read: grokRead(account, deps, !!input.refresh, now, input.env ?? process.env) }));
  if (!reads.length) return loadOtherPlans(accounts, deps, !!input.refresh, now);
  const report = accounts.length ? await loadOtherPlans(accounts, deps, !!input.refresh, now)
    : { fetchedAt: new Date(now).toISOString(), providers: [] };
  if (!accounts.length) await Promise.all(reads.map(({ read }) => read.pending));
  const result: PlanUsageReport = { ...report, providers: [...report.providers] };
  for (const { account, read } of reads) {
    if (read.pending) {
      result.grokPending = true;
      result.providers.push(grokUnavailable(account));
    } else if (read.row) result.providers.push(read.row);
  }
  return result;
}

async function loadOtherPlans(accounts: PlanAccount[], deps: PlanUsageDeps, refresh: boolean, now: number): Promise<PlanUsageReport> {
  const key = planUsageCacheKey(accounts);
  if (!refresh && cachedReport && now - cachedReport.at < PLAN_USAGE_CACHE_MS) {
    if (cachedReport.key === key) return cachedReport.report;
    if (accounts.every((account) => cachedReport!.accounts.has(planUsageCacheKey([account])))) return { ...cachedReport.report, providers: cachedReport.report.providers.filter((row) => accounts.some((account) => account.id === row.id)) };
  }
  const report = await fetchPlanUsage(accounts, deps);
  cachedReport = { at: now, key, accounts: new Set(accounts.map((account) => planUsageCacheKey([account]))), report };
  return report;
}

function closedWindow(): PlanWindow {
  return { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
}

function openWindow(usedPercent: number, resetsAt: string | null): PlanWindow {
  const used = clampPercent(usedPercent);
  return { available: true, usedPercent: used, remainingPercent: clampPercent(100 - used), resetsAt };
}

function extraLine(label: string, window: PlanWindow): PlanExtra {
  return {
    label,
    remainingPercent: window.remainingPercent ?? 0,
    usedPercent: window.usedPercent ?? 0,
    resetsAt: window.resetsAt,
  };
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

function timeMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.abs(value) >= 1e12 ? value : value * 1000;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return timeMs(Number(trimmed));
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoOrNull(value: unknown): string | null {
  const ms = timeMs(value);
  if (ms == null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function planLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80 || /[\r\n]/.test(trimmed)) return null;
  if (/bearer\s|access_token|refresh_token|sk-ant-|eyJ[a-zA-Z0-9_-]{8,}/i.test(trimmed)) return null;
  return trimmed;
}

function secretString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 16_000 || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

function parseJson(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function missingCredential(): PlanCredential {
  return { token: null, accountId: null, expired: false };
}

function expiredCredential(): PlanCredential {
  return { token: null, accountId: null, expired: true };
}

function signInAgain(driver: PlanDriver): string {
  return `Sign in again in ${PRODUCT_NAME[driver]}`;
}

function couldNotReach(driver: PlanDriver): string {
  return `Could not reach ${PRODUCT_NAME[driver]}`;
}

function unexpectedUsage(driver: PlanDriver): string {
  return `${PRODUCT_NAME[driver]} returned an unexpected usage response`;
}

/** 429 is the provider turning usage reads away for a while (another app reading the same login counts too), not a new answer format. */
function failedRead(driver: PlanDriver, status: number): string {
  if (status === 429) return `${PRODUCT_NAME[driver]} is limiting how often usage can be read; try again in a few minutes`;
  return status === 0 || status >= 500 ? couldNotReach(driver) : unexpectedUsage(driver);
}

function claudeRoot(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  if ("five_hour" in root || "seven_day" in root) return root;
  const nested = asRecord(root.usage) ?? asRecord(root.windows);
  if (nested && ("five_hour" in nested || "seven_day" in nested)) return nested;
  return root;
}

function readClaudeWindow(value: unknown): PlanWindow | null {
  const record = asRecord(value);
  if (!record) return null;
  const utilization = finiteNumber(record.utilization);
  if (utilization == null) return null;
  return openWindow(utilization, isoOrNull(record.resets_at ?? record.resetsAt));
}

const naturalNumber = (value: unknown): number | null => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;

/** A currency code as the provider sent it, when Intl can name it: Intl.NumberFormat throws on anything else. */
function currencyCode(value: unknown): string | null {
  if (typeof value !== "string" || !/^[A-Za-z]{3}$/.test(value.trim())) return null;
  return value.trim().toUpperCase();
}

function budgetLine(label: string, spend: PlanSpend): PlanExtra | null {
  if (spend.limitMinor <= 0) return null;
  return { ...extraLine(label, openWindow((spend.usedMinor / spend.limitMinor) * 100, null)), spend };
}

function readSpendBudget(value: unknown): PlanExtra | null {
  const spend = asRecord(value);
  if (spend?.enabled !== true) return null;
  const used = asRecord(spend.used), limit = asRecord(spend.limit);
  const currency = currencyCode(used?.currency);
  const exponent = naturalNumber(used?.exponent), usedMinor = naturalNumber(used?.amount_minor), limitMinor = naturalNumber(limit?.amount_minor);
  if (!currency || currency !== currencyCode(limit?.currency) || exponent === null || exponent !== limit?.exponent || usedMinor === null || limitMinor === null) return null;
  return budgetLine(MONTHLY_SPEND, { usedMinor, limitMinor, currency, exponent });
}

/** Claude Code 2.1.312 documents `used_credits` and `monthly_limit` as minor units of `currency` ("cents for USD") and has
 * no field saying how many digits those are, so the currency says. `is_enabled` false: this budget cannot cover a send. */
function readExtraUsage(value: unknown, label: string): PlanExtra | null {
  const extra = asRecord(value);
  if (extra?.is_enabled !== true) return null;
  const currency = currencyCode(extra.currency);
  const usedMinor = naturalNumber(extra.used_credits), limitMinor = naturalNumber(extra.monthly_limit);
  if (currency && usedMinor !== null && limitMinor !== null) {
    const exponent = naturalNumber(extra.decimal_places) ?? currencyDigits(currency);
    const line = exponent === null ? null : budgetLine(label, { usedMinor, limitMinor, currency, exponent });
    if (line) return line;
  }
  const used = finiteNumber(extra.utilization);
  return used === null ? null : extraLine(label, openWindow(used, null));
}

function currencyDigits(currency: string): number | null {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? null;
  } catch {
    return null;
  }
}

/** Whether Claude's paid extra usage is on and not used up, on a plan with rolling windows: sends then go on past a
 * full window and are paid from it. */
export function claudeHasExtraUsageRoom(row: Pick<PlanProviderRow, "driver" | "fiveHour" | "weekly" | "extra">): boolean {
  if (row.driver !== "claude" || !(row.fiveHour.available || row.weekly.available)) return false;
  const budget = row.extra[0];
  return !!budget && (budget.label === EXTRA_USAGE || budget.label === MONTHLY_SPEND) && budget.usedPercent < 100;
}

/** A plan with no rolling windows lives on its monthly budget (Claude Enterprise); on others that budget is the extra usage
 * bought on top of them. */
function readClaudeBudget(root: Record<string, unknown>, hasWindows: boolean): PlanExtra | null {
  return readSpendBudget(root.spend) ?? readExtraUsage(root.extra_usage, hasWindows ? EXTRA_USAGE : MONTHLY_SPEND);
}

function addModelWindow(models: PlanModelUsage[], name: string, line: PlanExtra): void {
  const found = models.find((model) => model.name.toLowerCase() === name.toLowerCase());
  if (found) found.windows.push(line);
  else models.push({ name, windows: [line] });
}

function sortModelWindows(models: PlanModelUsage[]): void {
  const rank = (label: string) => (label === "5-hour" ? 0 : label === "Weekly" ? 1 : 2);
  for (const model of models) model.windows.sort((a, b) => rank(a.label) - rank(b.label));
}

interface DurationWindow {
  used: number;
  seconds: number;
  resetsAt: string | null;
}

function readDurationWindow(value: unknown): DurationWindow | null {
  const record = asRecord(value);
  if (!record) return null;
  const used = finiteNumber(record.used_percent);
  let seconds = finiteNumber(record.limit_window_seconds);
  if (seconds == null) {
    const minutes = finiteNumber(record.window_minutes);
    if (minutes != null) seconds = minutes * 60;
  }
  if (used == null || seconds == null || seconds <= 0) return null;
  return { used, seconds, resetsAt: isoOrNull(record.reset_at ?? record.resetAt) };
}

function durationWindows(node: unknown): DurationWindow[] {
  const record = asRecord(node);
  if (!record) return [];
  const source = asRecord(record.rate_limit) ?? record;
  const windows: DurationWindow[] = [];
  for (const key of ["primary_window", "secondary_window"]) {
    const window = readDurationWindow(source[key]);
    if (window) windows.push(window);
  }
  if (windows.length === 0) {
    const self = readDurationWindow(source);
    if (self) windows.push(self);
  }
  return windows;
}

function codexLimitName(record: Record<string, unknown>): string | null {
  return planLabel(record.limit_name) ?? planLabel(record.metered_feature) ?? planLabel(record.name);
}

function pushAssignedLines(assigned: PlanWindows, into: PlanExtra[]): void {
  if (assigned.fiveHour.available) into.push(extraLine("5-hour", assigned.fiveHour));
  if (assigned.weekly.available) into.push(extraLine("Weekly", assigned.weekly));
  into.push(...assigned.extra);
}

function collectCodexNamedLimits(root: Record<string, unknown>, models: PlanModelUsage[], extra: PlanExtra[]): void {
  const buckets: Array<{ name: string | null; node: unknown }> = [];
  if (root.code_review_rate_limit) buckets.push({ name: "Code review", node: root.code_review_rate_limit });
  const additional = root.additional_rate_limits;
  if (Array.isArray(additional)) {
    for (const item of additional) {
      const record = asRecord(item);
      buckets.push({ name: record ? codexLimitName(record) : null, node: item });
    }
  } else {
    const named = asRecord(additional);
    if (named) {
      for (const [key, value] of Object.entries(named)) buckets.push({ name: planLabel(key), node: value });
    }
  }
  for (const bucket of buckets) {
    const assigned = assignDurationWindows(durationWindows(bucket.node));
    if (!bucket.name) {
      pushAssignedLines(assigned, extra);
      continue;
    }
    const lines: PlanExtra[] = [];
    pushAssignedLines(assigned, lines);
    for (const line of lines) addModelWindow(models, bucket.name, line);
  }
}


function durationLabel(seconds: number): string {
  if (seconds >= 86400) return `${Math.max(1, Math.round(seconds / 86400))}-day`;
  if (seconds >= 3600) return `${Math.max(1, Math.round(seconds / 3600))}-hour`;
  return `${Math.max(1, Math.round(seconds / 60))}-minute`;
}

function assignDurationWindows(windows: DurationWindow[]): PlanWindows {
  let fiveHour = closedWindow();
  let weekly = closedWindow();
  const extra: PlanExtra[] = [];
  for (const window of windows) {
    const open = openWindow(window.used, window.resetsAt);
    const fiveHourSlot = window.seconds >= FIVE_HOUR_MIN_SECONDS && window.seconds <= FIVE_HOUR_MAX_SECONDS;
    const weeklySlot = window.seconds >= WEEK_MIN_SECONDS && window.seconds <= WEEK_MAX_SECONDS;
    if (fiveHourSlot && !fiveHour.available) fiveHour = open;
    else if (weeklySlot && !weekly.available) weekly = open;
    else extra.push(extraLine(durationLabel(window.seconds), open));
  }
  return { plan: null, fiveHour, weekly, extra, models: [] };
}






function planUsageCacheKey(accounts: PlanAccount[]): string {
  return accounts.map((account) => {
    const environment = Object.entries(account.environment)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join("\n");
    return [account.id, account.driver, account.name, account.configDir ?? "", account.cli ?? "", environment, account.noUsage ? "no-usage" : "usage"].join("\u0000");
  }).join("\n");
}

function claudeCredentialFromText(text: string | null, now: number): PlanCredential {
  const oauth = asRecord(asRecord(parseJson(text))?.claudeAiOauth);
  const token = secretString(oauth?.accessToken);
  if (!token) return missingCredential();
  const expiry = timeMs(oauth?.expiresAt);
  if (expiry != null && expiry <= now) return expiredCredential();
  return { token, accountId: null, expired: false };
}

/** macOS 26 `security -w` may print the JSON secret as hex. */
function decodeKeychainSecret(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{") && trimmed.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex").toString("utf8");
  }
  return trimmed;
}

function claudeKeychainServices(account: PlanAccount, env: NodeJS.ProcessEnv, resolvedDir: string): string[] {
  if (!account.configDir?.trim() && !env.CLAUDE_CONFIG_DIR?.trim()) return [CLAUDE_KEYCHAIN_SERVICE];
  let defaultDir: string | null = null;
  try {
    const withoutConfig = { ...env };
    delete withoutConfig.CLAUDE_CONFIG_DIR;
    defaultDir = resolveClaudeConfigDir(undefined, withoutConfig);
  } catch {
    defaultDir = null;
  }
  if (defaultDir != null && resolvedDir === defaultDir) return [CLAUDE_KEYCHAIN_SERVICE];
  const suffix = createHash("sha256").update(resolvedDir).digest("hex").slice(0, 8);
  return [`${CLAUDE_KEYCHAIN_SERVICE}-${suffix}`];
}

function readDarwinClaudeKeychain(service: string): Promise<string | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFile(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        {
          timeout: KEYCHAIN_TIMEOUT_MS,
          maxBuffer: KEYCHAIN_MAX_BUFFER,
          windowsHide: true,
          shell: false,
          encoding: "utf8",
        },
        (error, stdout) => {
          resolve(error || !stdout ? null : stdout);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

async function readClaudeCredential(
  account: PlanAccount,
  env: NodeJS.ProcessEnv,
  source: CredentialSource,
  now: number,
): Promise<PlanCredential> {
  let resolvedDir: string;
  try {
    resolvedDir = resolveClaudeConfigDir(account.configDir, env);
  } catch {
    return missingCredential();
  }
  const file = claudeCredentialFromText(source.readText(join(resolvedDir, ".credentials.json")), now);
  if (file.token || !source.readClaudeKeychain) return file;
  let sawExpired = file.expired;
  for (const service of claudeKeychainServices(account, env, resolvedDir)) {
    let raw: string | null = null;
    try {
      raw = (await source.readClaudeKeychain(service)) ?? null;
    } catch {
      raw = null;
    }
    const parsed = claudeCredentialFromText(decodeKeychainSecret(raw), now);
    if (parsed.token) return parsed;
    if (parsed.expired) sawExpired = true;
  }
  return sawExpired ? expiredCredential() : missingCredential();
}

function readCodexCredential(
  env: NodeJS.ProcessEnv,
  readText: (path: string) => string | null,
  now: number,
): PlanCredential {
  const home = codexHome(env);
  if (!home) return missingCredential();
  const root = asRecord(parseJson(readText(join(home, "auth.json"))));
  if (!root) return missingCredential();
  const tokens = asRecord(root.tokens);
  const token = secretString(tokens?.access_token) ?? secretString(root.access_token);
  if (!token) return missingCredential();
  const expiry = timeMs(tokens?.expires_at ?? tokens?.expiresAt ?? root.expires_at ?? root.expiresAt);
  if (expiry != null && expiry <= now) return expiredCredential();
  const accountId = secretString(tokens?.account_id) ?? secretString(root.account_id);
  return { token, accountId, expired: false };
}




/** The key saved in Settings, or the login `opencode auth login` keeps: in `auth.json` on OpenCode v1, in its own
 * database (`opencode.db`) on v2. */
function readOpenCodeCredential(env: NodeJS.ProcessEnv, readText: (path: string) => string | null, now: number,
  readStore?: (path: string) => string | null): PlanCredential {
  const key = secretString(env.OPENCODE_API_KEY);
  if (key) return { token: key, accountId: null, expired: false };
  const raw = env.OPENCODE_AUTH_CONTENT?.trim() || openCodeAuthText(env, readText) || openCodeStoreText(env, readStore);
  const stored = asRecord(parseJson(raw));
  // A Go login lives under "opencode-go", a Zen one under "opencode"; the CLI lists Go first too.
  const entry = [stored?.["opencode-go"], stored?.opencode].map((value) => asRecord(value))
    .find((record) => secretString(record?.access) ?? secretString(record?.key));
  const token = secretString(entry?.access) ?? secretString(entry?.key);
  if (!token) return missingCredential();
  const expiry = timeMs(entry?.expires ?? entry?.expires_at ?? entry?.expiresAt);
  if (expiry != null && expiry <= now) return expiredCredential();
  return { token, accountId: null, expired: false };
}

/** The CLI is xdg-flavoured on every platform, so the xdg data folder comes first. */
function openCodeDataDirs(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  return [
    env.XDG_DATA_HOME || join(home, ".local", "share"),
    process.platform === "darwin" ? join(home, "Library", "Application Support") : "",
    process.platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local") : "",
  ].filter(Boolean).map((root) => join(root, "opencode"));
}

function openCodeAuthText(env: NodeJS.ProcessEnv, readText: (path: string) => string | null): string | null {
  for (const dir of openCodeDataDirs(env)) { const text = readText(join(dir, "auth.json")); if (text) return text; }
  return null;
}

function openCodeStoreText(env: NodeJS.ProcessEnv, readStore?: (path: string) => string | null): string | null {
  if (!readStore) return null;
  for (const dir of openCodeDataDirs(env)) { const text = readStore(join(dir, "opencode.db")); if (text) return text; }
  return null;
}

/** OpenCode v2's active logins, newest first per provider, as v1's auth.json shape. Read-only; null when the database
 * or its credential table is missing, or it cannot be read. */
export function readOpenCodeDatabase(path: string): string | null {
  let db: DatabaseSync | undefined;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
    const rows = db.prepare("SELECT integration_id AS provider, value FROM credential WHERE active = 1 ORDER BY time_updated DESC").all() as Array<{ provider: unknown; value: unknown }>;
    const stored: Record<string, unknown> = {};
    for (const { provider, value } of rows) {
      if (typeof provider !== "string" || typeof value !== "string" || provider in stored) continue;
      const parsed = parseJson(value);
      if (asRecord(parsed)) stored[provider] = parsed;
    }
    return Object.keys(stored).length ? JSON.stringify(stored) : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}
function errorRow(account: PlanAccount, error: string): PlanProviderRow {
  return {
    id: account.id,
    name: account.name,
    driver: account.driver,
    plan: null,
    ok: false,
    error,
    fiveHour: closedWindow(),
    weekly: closedWindow(),
    extra: [],
    models: [],
  };
}

function okRow(account: PlanAccount, windows: PlanWindows): PlanProviderRow {
  return {
    id: account.id,
    name: account.name,
    driver: account.driver,
    plan: windows.plan,
    ok: true,
    error: null,
    fiveHour: windows.fiveHour,
    weekly: windows.weekly,
    extra: windows.extra,
    models: windows.models, ...(windows.codexCredits ? { codexCredits: true as const } : {}),
  };
}

const latestClaudeRenewals = new WeakMap<object, { since: number; pending: boolean }>();

async function fetchProvider(account: PlanAccount, deps: PlanUsageDeps): Promise<PlanProviderRow | null> { // null: OpenCode, in every fleet, with no key of its own
  if (account.driver === "grok") return fetchGrok(account, deps);
  if (account.driver === "antigravity") return fetchAntigravity(account, deps);
  const refresh = account.driver === "claude" ? deps.claudeRefresh : undefined;
  const instance = refresh?.get(account.id);
  const sameInstance = () => instance && refresh?.get(account.id) === instance;
  let credential: PlanCredential;
  let renewal = instance ? latestClaudeRenewals.get(instance) : undefined;
  try {
    credential = await deps.credentials.read(account);
    if (credential.expired && refresh) {
      if (!instance?.readTerminalSignIn || !sameInstance()) return errorRow(account, "claude_access_expired");
      const since = deps.now?.() ?? Date.now();
      await instance.readTerminalSignIn().catch(() => undefined);
      if (!sameInstance()) return errorRow(account, "claude_access_expired");
      credential = await deps.credentials.read(account);
      if (credential.expired || !sameInstance()) return errorRow(account, "claude_access_expired");
      const latest = latestClaudeRenewals.get(instance);
      if (credential.token && (latest === renewal || !latest || since > latest.since)) {
        renewal = { since, pending: true };
        latestClaudeRenewals.set(instance, renewal);
      }
    }
  } catch {
    return account.driver === "opencode" ? null : errorRow(account, signInAgain(account.driver));
  }
  if (credential.expired || !credential.token) return account.driver === "opencode" && !credential.expired ? null : errorRow(account, signInAgain(account.driver));
  try {
    if (account.driver === "claude") {
      const row = await fetchClaude(account, credential.token, deps);
      if (instance && renewal?.pending && sameInstance() && latestClaudeRenewals.get(instance) === renewal && (!row || row.ok)) {
        renewal.pending = false;
        if (row) await refresh?.renewed(account.id, renewal.since);
      }
      return row ?? errorRow(account, signInAgain("claude"));
    }
    if (account.driver === "codex") return await fetchCodex(account, credential.token, credential.accountId, deps);
    return await fetchOpenCode(account, credential.token, deps);
  } catch {
    return errorRow(account, couldNotReach(account.driver));
  }
}

function grokUnavailable(account: PlanAccount): PlanProviderRow {
  return errorRow(account, "Grok usage could not be checked just now. Try again later.");
}

/** SuperGrok's `x.ai/billing` reply (xai-org/grok-build extensions/billing.rs): `config.creditUsagePercent` of the pool and
 * `config.currentPeriod` {type: "USAGE_PERIOD_TYPE_WEEKLY", start, end}, with `subscription_tier` beside `config`. Proto3
 * JSON leaves a zero out, so a unified-billing weekly period with no percent is 0% used, as Grok's own `/usage` reads it. SuperGrok has
 * one weekly pool and no five-hour window; a monthly (legacy) or unrecognized period leaves the account out. */
async function fetchGrok(account: PlanAccount, deps: PlanUsageDeps): Promise<PlanProviderRow | null> {
  try {
    const reply = asRecord(await deps.grok?.(account));
    if (!reply) return grokUnavailable(account);
    // Grok's own client also accepts the reply wrapped once more in `result`.
    const body = asRecord(reply?.config) ? reply : asRecord(reply?.result);
    const config = asRecord(body?.config), period = asRecord(config?.currentPeriod);
    if (!config || period?.type !== "USAGE_PERIOD_TYPE_WEEKLY") return null;
    const used = config.creditUsagePercent ?? (config.isUnifiedBillingUser === true ? 0 : null);
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return null;
    return okRow(account, { plan: planLabel(body?.subscription_tier), weekly: openWindow(used, isoOrNull(period.end)), fiveHour: closedWindow(), extra: [], models: [] });
  } catch {
    return grokUnavailable(account);
  }
}

/** Antigravity has no usage endpoint of its own to call: its CLI prints the report. */
async function fetchAntigravity(account: PlanAccount, deps: PlanUsageDeps): Promise<PlanProviderRow | null> {
  if (!deps.antigravity) return null;
  let body: unknown;
  try {
    body = await deps.antigravity(account);
  } catch (error) {
    return errorRow(account, error instanceof AntigravityUsageSignedOut ? signInAgain("antigravity") : couldNotReach("antigravity"));
  }
  if (body === null) return null; // the Classic runtime, or a CLI too old to report usage
  const windows = parseAntigravityUsage(body);
  return windows.fiveHour.available || windows.weekly.available ? okRow(account, windows) : errorRow(account, unexpectedUsage("antigravity"));
}

interface HttpResult {
  status: number;
  ok: boolean;
  body: unknown;
}

async function fetchJson(
  fetchImpl: PlanFetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<HttpResult> {
  try {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
    let body: unknown = null;
    if (text.trim()) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
    }
    return { status: response.status, ok: response.ok, body };
  } catch {
    return { status: 0, ok: false, body: null };
  }
}

function authRejected(status: number): boolean {
  return status === 401 || status === 403;
}

async function fetchClaude(account: PlanAccount, token: string, deps: PlanUsageDeps): Promise<PlanProviderRow | null> {
  const result = await fetchJson(deps.fetch, CLAUDE_USAGE_URL, {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "anthropic-beta": "oauth-2025-04-20",
  }, deps.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  if (authRejected(result.status)) return null;
  if (!result.ok || result.body === null || typeof result.body !== "object") return errorRow(account, failedRead("claude", result.status));
  return okRow(account, parseClaudeUsage(result.body));
}

async function fetchCodex(
  account: PlanAccount,
  token: string,
  accountId: string | null,
  deps: PlanUsageDeps,
): Promise<PlanProviderRow> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (accountId) headers["ChatGPT-Account-Id"] = accountId;
  const result = await fetchJson(deps.fetch, CODEX_USAGE_URL, headers, deps.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  if (authRejected(result.status)) return errorRow(account, signInAgain("codex"));
  if (!result.ok || result.body === null || typeof result.body !== "object") return errorRow(account, failedRead("codex", result.status));
  return okRow(account, parseCodexUsage(result.body));
}

/** Go's allowance, read with the account's own key or login. A key without a Go subscription answers 403. */
async function fetchOpenCode(account: PlanAccount, token: string, deps: PlanUsageDeps): Promise<PlanProviderRow> {
  const result = await fetchJson(deps.fetch, OPENCODE_GO_USAGE_URL, { Authorization: `Bearer ${token}`, Accept: "application/json" }, deps.timeoutMs ?? PROVIDER_TIMEOUT_MS);
  // 403 is Go's own answer for a key without a Go subscription: the account works and has no allowance to report.
  if (result.status === 403) return okRow(account, { plan: null, fiveHour: closedWindow(), weekly: closedWindow(), extra: [], models: [] });
  if (authRejected(result.status)) return errorRow(account, "OpenCode refused the saved credentials");
  if (!result.ok || result.body === null || typeof result.body !== "object") return errorRow(account, failedRead("opencode", result.status));
  const windows = parseOpenCodeUsage(result.body);
  // A 200 with no meter at all is not an allowance: it is an answer this row cannot read.
  return windows.plan ? okRow(account, windows) : errorRow(account, unexpectedUsage("opencode"));
}
