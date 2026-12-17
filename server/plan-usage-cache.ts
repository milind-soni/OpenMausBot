import { createHash } from "node:crypto";
import type { PlanAccount, PlanProviderRow, PlanUsageDeps, PlanUsageReport } from "./plan-usage.ts";

const PLAN_USAGE_CACHE_MS = 45_000;

export function createPlanUsageCache(
  fetchPlanUsage: (accounts: PlanAccount[], deps: PlanUsageDeps) => Promise<PlanUsageReport>,
  fetchGrok: (account: PlanAccount, deps: PlanUsageDeps) => Promise<PlanProviderRow | null>,
  grokUnavailable: (account: PlanAccount) => PlanProviderRow,
) {
  let cachedReport: { at: number; key: string; accounts: Set<string>; report: PlanUsageReport } | null = null;

  function clear(): void {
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

  async function load(input: { accounts: PlanAccount[]; env?: NodeJS.ProcessEnv; refresh?: boolean }, deps: PlanUsageDeps, now: number): Promise<PlanUsageReport> {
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

  return { load, clear };
}
