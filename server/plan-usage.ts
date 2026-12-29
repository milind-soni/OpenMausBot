// Plan usage comes only from each engine's own CLI: Grok through ACP billing, Claude through the Agent SDK's `get_usage`, Codex
// through `codex app-server`'s `account/rateLimits/read`, OpenCode Go through `opencode api --standalone GET
// /api/experimental/usage/limits`, Antigravity through `agy usage`, GitHub Copilot through its SDK's `account.getQuota`.
// Security: nothing here reads a provider's stored login (a credentials file, the keychain, an auth.json) or sends its
// token anywhere; OpenCode Go is also read with the key saved in OpenMausBot's own settings.
import { createGrokUsageCache } from "./plan-usage-cache.ts";
import type { InstanceConfigMap, ProviderInstance } from "./contracts.ts";
import { chatgptAccountHome, chatgptAccountSignsInByDevice } from "./drivers/codex-account-home.ts";
import type { AccountReading } from "./drivers/copilot/account.ts";
import { codexHasCredits } from "./codex-credits.ts";
import { claudeExtraLabel, claudeModelWindow, claudeScopedWeekly } from "./claude-usage-models.ts";
import { AntigravityUsageSignedOut, readAntigravityUsage } from "./antigravity-usage.ts";

export type PlanDriver = "claude" | "codex" | "opencode" | "antigravity" | "grok" | "copilot";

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
  id: string;
  name: string;
  driver: string;
  ok: boolean;
  error: string | null;
  /** When this row's reading was taken, where that is before the report's `fetchedAt`: a CLI's reading is kept a while. */
  fetchedAt?: string;
}

export interface PlanUsageReport {
  grokPending?: boolean;
  fetchedAt: string;
  providers: PlanProviderRow[];
}

export interface PlanAccount {
  stillCurrent?: () => boolean;
  id: string;
  name: string;
  driver: PlanDriver;
  environment: Record<string, string | undefined>;
  configDir?: string;
  /** The account's saved CLI path, resolved as its turns resolve it; left out for Claude and Codex. */
  cli?: string;
  /** No usage reading: a ChatGPT plan signed in through OpenMausBot has no CLI login of its own, a Claude instance that runs on its own API key has no plan to read, and a Claude instance whose config sets `usageMeter: false` is never asked (a refused turn still fails over). */
  noUsage?: true;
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

/** The account's engine reading its own plan usage through its CLI (ProviderInstance.readPlanUsage): the raw reply, null
 * when it has none to give. Throws when the read could not finish. */
export type PlanUsageCli = (account: PlanAccount) => Promise<unknown>;

/** Each account's reading from its engine, as the registry holds it. */
export function planUsageFromEngines(engine: (id: string) => Pick<ProviderInstance, "readPlanUsage"> | null | undefined): PlanUsageCli {
  return (account) => engine(account.id)?.readPlanUsage?.() ?? Promise.resolve(null);
}

export interface PlanUsageDeps {
  grok?: PlanUsageCli;
  fetch: PlanFetch;
  /** The engines' CLI readings (OpenCode's when no key is saved); without it those rows are left out. */
  cli?: PlanUsageCli;
  now?: () => number;
  timeoutMs?: number;
  /** Refresh: a CLI reading older than CLI_REREAD_MS is taken again. */
  refresh?: boolean;
  /** A read nobody is waiting on (the limit clock's own): it never starts an engine's CLI and serves their last
   * reading instead. Antigravity's `agy usage` runs as before. */
  background?: boolean;
  /** Antigravity's report from its CLI; null when the account's runtime has none to give. */
  antigravity?: (account: PlanAccount) => Promise<unknown>;
  /** Where OpenCode's saved key is looked up besides the account's own environment. */
  env?: NodeJS.ProcessEnv;
  /** A manual Refresh: a Claude account known signed out whose CLI reads its plan is signed in again (`renewed`, with
   * when that reading was taken); one whose CLI still reads none shows CLAUDE_ACCESS_EXPIRED. */
  signIn?: {
    signedOut(id: string): boolean;
    renewed(id: string, checkedSince: number): void | Promise<void>;
  };
}

const PROVIDER_TIMEOUT_MS = 8_000;
const PLAN_USAGE_CACHE_MS = 45_000;
/** A CLI reading is taken again after this long: each read starts the engine's CLI (Claude's is 200 to 300 MB). */
const CLI_READING_MS = 5 * 60_000;
/** Refresh takes it again once it is this old. */
const CLI_REREAD_MS = 30_000;
/** The oldest reading a background read serves. */
const CLI_READING_KEPT_MS = 60 * 60_000;
const MONTHLY_SPEND = "Monthly spend";
const EXTRA_USAGE = "Extra Usage";
const NOT_READ_YET = "Usage has not been read yet";
const CLAUDE_ACCESS_EXPIRED = "claude_access_expired";

// OpenCode Go's own allowance: the rolling window, the weekly one and the month's, as the CLI reads them.
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

const FIVE_HOUR_MIN_SECONDS = 3 * 3600;
const FIVE_HOUR_MAX_SECONDS = 8 * 3600;
const WEEK_MIN_SECONDS = 5 * 86400;
const WEEK_MAX_SECONDS = 9 * 86400;

const DRIVER_OF: Record<string, PlanDriver> = { claudeAgent: "claude", codex: "codex", opencodeGo: "opencode", antigravityAgent: "antigravity", grokAgent: "grok", copilotAgent: "copilot" };

const PRODUCT_NAME: Record<PlanDriver, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  grok: "Grok",
  copilot: "GitHub Copilot",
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
      ...((driver === "antigravity" || driver === "grok" || driver === "opencode" || driver === "copilot") && typeof config?.cli === "string" ? { cli: config.cli } : {}),
      // A browser-signed ChatGPT plan has no Codex login of its own: the shared one's limit would be another account's.
      ...((config?.authMode === "chatgpt-plan" && !ownCodexHome) || (driver === "claude" && (config?.usageMeter === false || config?.requireApiKey === true)) ? { noUsage: true as const } : {}),
    });
  }
  return accounts;
}

/** The Agent SDK's `get_usage` reply (@anthropic-ai/claude-agent-sdk 0.3.321, SDKControlGetUsageResponse): the plan's
 * windows under `rate_limits` as claude.ai reports them, the plan under `subscription_type`. */
export function parseClaudeUsage(body: unknown): PlanWindows {
  const top = asRecord(body);
  const root = asRecord(top?.rate_limits) ?? top;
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
    for (const limit of claudeScopedWeekly(root.model_scoped, keyed)) addModelWindow(models, limit.name, extraLine("Weekly", openWindow(limit.usedPercent, isoOrNull(limit.resetsAt))));
  }
  sortModelWindows(models);
  const fiveHour = (root && readClaudeWindow(root.five_hour)) ?? closedWindow();
  const weekly = (root && readClaudeWindow(root.seven_day)) ?? closedWindow();
  const budget = root && readClaudeBudget(root, fiveHour.available || weekly.available);
  if (budget) extra.unshift(budget);
  return { plan: planLabel(top?.subscription_type), fiveHour, weekly, extra, models };
}

/** `codex app-server`'s `account/rateLimits/read` reply (openai/codex app-server-protocol v2, GetAccountRateLimitsResponse):
 * `rateLimits` is the account's own snapshot, `rateLimitsByLimitId` every metered limit by id, the account's among them. */
export function parseCodexUsage(body: unknown): PlanWindows {
  const root = asRecord(body);
  const account = asRecord(root?.rateLimits);
  const assigned = assignDurationWindows(snapshotWindows(account));
  const models: PlanModelUsage[] = [];
  const extra = [...assigned.extra];
  const own = typeof account?.limitId === "string" ? account.limitId : "codex";
  for (const [id, value] of Object.entries(asRecord(root?.rateLimitsByLimitId) ?? {})) {
    const snapshot = asRecord(value);
    if (!snapshot || id === own) continue;
    const lines: PlanExtra[] = [];
    pushAssignedLines(assignDurationWindows(snapshotWindows(snapshot)), lines);
    const name = planLabel(snapshot.limitName) ?? planLabel(id);
    for (const line of lines) {
      if (name) addModelWindow(models, name, line);
      else extra.push(line);
    }
  }
  sortModelWindows(models);
  return { ...assigned, extra, models, plan: planLabel(account?.planType), ...(codexHasCredits(account?.credits) ? { codexCredits: true as const } : {}) };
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

/** OpenCode Go answers with a meter per window: the running one, the week's and the month's. The keyed usage API puts
 * them under `usage`; the CLI's `opencode api` reply puts them under `data.go`. */
export function parseOpenCodeUsage(body: unknown): PlanWindows {
  const root = asRecord(body);
  const usage = asRecord(root?.usage) ?? asRecord(asRecord(root?.data)?.go);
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

export async function fetchPlanUsage(accounts: PlanAccount[], deps: PlanUsageDeps): Promise<PlanUsageReport> {
  const now = deps.now?.() ?? Date.now();
  const providers = (await Promise.all(accounts.filter((account) => !account.noUsage).map((account) => fetchProvider(account, deps, now)))).filter((row) => row !== null);
  return { fetchedAt: new Date(now).toISOString(), providers };
}

const grokCache = createGrokUsageCache(loadOtherPlans, fetchGrok, grokUnavailable);
let cachedReport: { at: number; key: string; accounts: Set<string>; background: boolean; report: PlanUsageReport } | null = null;

export function clearPlanUsageCache(): void {
  grokCache.clear();
  cachedReport = null;
  cliReadings.clear();
  cliReadsRunning.clear();
}

export async function loadPlanUsage(input: {
  grok?: PlanUsageCli;
  waitForGrok?: boolean;
  accounts: PlanAccount[];
  refresh?: boolean;
  background?: boolean;
  cli?: PlanUsageCli;
  signIn?: PlanUsageDeps["signIn"];
  now?: number;
  fetch?: PlanFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  antigravity?: PlanUsageDeps["antigravity"];
}): Promise<PlanUsageReport> {
  const now = input.now ?? Date.now();
  const deps: PlanUsageDeps = {
    fetch: input.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    cli: input.cli,
    now: input.now === undefined ? Date.now : () => now,
    timeoutMs: input.timeoutMs,
    refresh: input.refresh,
    background: input.background,
    env: input.env,
    signIn: input.signIn,
    antigravity: input.antigravity ?? ((account) => readAntigravityUsage(account.id, account.cli, { ...(input.env ?? process.env), ...account.environment })),
    grok: input.grok ?? (async (account) => {
      const { readGrokUsage } = await import("./grok-usage.ts");
      if (account.stillCurrent && !account.stillCurrent()) return null;
      return readGrokUsage(account.cli ?? "grok", { ...(input.env ?? process.env), ...account.environment }, input.timeoutMs);
    }),
  };
  return grokCache.load(input, deps, now);
}

async function loadOtherPlans(accounts: PlanAccount[], deps: PlanUsageDeps, now: number): Promise<PlanUsageReport> {
  const key = planUsageCacheKey(accounts);
  // A read of more accounts serves a caller that asks for some of them (the limit clock); a background read's report,
  // made of kept readings, serves only another background read.
  if (!deps.refresh && cachedReport && now - cachedReport.at < PLAN_USAGE_CACHE_MS && (deps.background || !cachedReport.background)) {
    if (cachedReport.key === key) return cachedReport.report;
    if (accounts.every((account) => cachedReport!.accounts.has(planUsageCacheKey([account])))) return { ...cachedReport.report, providers: cachedReport.report.providers.filter((row) => accounts.some((account) => account.id === row.id)) };
  }
  const report = await fetchPlanUsage(accounts, deps);
  cachedReport = { at: now, key, accounts: new Set(accounts.map((account) => planUsageCacheKey([account]))), background: deps.background === true, report };
  return report;
}

interface CliReading { key: string; at: number; body: unknown }

/** Each account's last CLI reading, and the read running for it: callers at the same time share one CLI. */
const cliReadings = new Map<string, CliReading>();
const cliReadsRunning = new Map<string, { key: string; read: Promise<CliReading> }>();

/** The account's CLI reading: a kept one while it is fresh enough, else a new read. A background read never starts one and
 * answers null when none is kept. */
async function cliReading(account: PlanAccount, cli: PlanUsageCli, deps: PlanUsageDeps, now: number): Promise<CliReading | null> {
  const key = planUsageCacheKey([account]);
  const kept = cliReadings.get(account.id);
  const last = kept?.key === key ? kept : undefined;
  if (deps.background) return last && now - last.at <= CLI_READING_KEPT_MS ? last : null;
  if (last && now - last.at < (deps.refresh ? CLI_REREAD_MS : CLI_READING_MS)) return last;
  const running = cliReadsRunning.get(account.id);
  if (running?.key === key) return running.read;
  const read = (async () => {
    const body = await cli(account);
    const reading = { key, at: deps.now?.() ?? Date.now(), body };
    cliReadings.set(account.id, reading);
    return reading;
  })();
  cliReadsRunning.set(account.id, { key, read });
  try {
    return await read;
  } finally {
    if (cliReadsRunning.get(account.id)?.read === read) cliReadsRunning.delete(account.id);
  }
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

/** A snapshot's `primary` and `secondary` windows: `usedPercent`, `windowDurationMins`, `resetsAt` in Unix seconds. */
function snapshotWindows(snapshot: Record<string, unknown> | null): DurationWindow[] {
  return [snapshot?.primary, snapshot?.secondary].flatMap((value) => {
    const window = asRecord(value);
    const used = finiteNumber(window?.usedPercent), minutes = finiteNumber(window?.windowDurationMins);
    return used === null || minutes === null || minutes <= 0 ? [] : [{ used, seconds: minutes * 60, resetsAt: isoOrNull(window?.resetsAt) }];
  });
}

function pushAssignedLines(assigned: PlanWindows, into: PlanExtra[]): void {
  if (assigned.fiveHour.available) into.push(extraLine("5-hour", assigned.fiveHour));
  if (assigned.weekly.available) into.push(extraLine("Weekly", assigned.weekly));
  into.push(...assigned.extra);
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

async function fetchProvider(account: PlanAccount, deps: PlanUsageDeps, now: number): Promise<PlanProviderRow | null> { // null: nothing to report
  if (account.driver === "grok") return fetchGrok(account, deps);
  if (account.driver === "antigravity") return fetchAntigravity(account, deps);
  if (account.driver === "opencode") {
    const key = secretString({ ...(deps.env ?? process.env), ...account.environment }.OPENCODE_API_KEY);
    if (key) return fetchOpenCode(account, key, deps).catch(() => errorRow(account, couldNotReach("opencode")));
  }
  if (!deps.cli) return null;
  const signedOut = account.driver === "claude" && deps.signIn?.signedOut(account.id) === true;
  let reading: CliReading | null;
  try {
    reading = await cliReading(account, deps.cli, deps, now);
  } catch {
    return errorRow(account, couldNotReach(account.driver));
  }
  if (!reading) return errorRow(account, NOT_READ_YET);
  const row = account.driver === "claude" ? claudeRow(account, reading.body) : account.driver === "codex" ? codexRow(account, reading.body)
    : account.driver === "copilot" ? copilotRow(account, reading.body) : openCodeCliRow(account, reading.body);
  if (signedOut) {
    if (!row?.ok) return errorRow(account, CLAUDE_ACCESS_EXPIRED);
    await deps.signIn!.renewed(account.id, reading.at);
  }
  return row && reading.at < now ? { ...row, fetchedAt: new Date(reading.at).toISOString() } : row;
}

/** `rate_limits_available` is false for an API key, a cloud provider or a login without the profile scope: no plan here. */
function claudeRow(account: PlanAccount, body: unknown): PlanProviderRow | null {
  const root = asRecord(body);
  if (root?.rate_limits_available !== true) return null;
  return asRecord(root.rate_limits) ? okRow(account, parseClaudeUsage(root)) : errorRow(account, couldNotReach("claude"));
}

/** An API-key login, or a provider with no ChatGPT usage, answers with no window at all. */
function codexRow(account: PlanAccount, body: unknown): PlanProviderRow | null {
  const windows = parseCodexUsage(body);
  return windows.fiveHour.available || windows.weekly.available || windows.extra.length || windows.models.length ? okRow(account, windows) : null;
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

/** A CLI login without a Go plan (or an older CLI with no usage route) has no row; one with Go meters reads as Go. */
function openCodeCliRow(account: PlanAccount, body: unknown): PlanProviderRow | null {
  const windows = parseOpenCodeUsage(body);
  return windows.plan ? okRow(account, windows) : null;
}

/** Copilot counts by the month; its driver has named each limit already (drivers/copilot/account.ts). */
function copilotRow(account: PlanAccount, body: unknown): PlanProviderRow | null {
  const reading = body as Pick<AccountReading, "plan" | "limits"> | null;
  if (!reading) return null;
  const extra = reading.limits.map(({ label, usedPercent, resetsAt }) => extraLine(label, openWindow(usedPercent, resetsAt)));
  return okRow(account, { plan: reading.plan ?? null, fiveHour: closedWindow(), weekly: closedWindow(), extra, models: [] });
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

/** Go's allowance, read with the key saved in OpenMausBot's settings. A key without a Go subscription answers 403. */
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
