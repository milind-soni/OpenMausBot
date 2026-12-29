import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { api } from "@/state/store";
import { cloudAsleep } from "@/lib/cloud-power";
import { intlLocale, t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { Card, SIMPLE_CARD, SettingsEmptyRow, SettingsGroup, SettingsLook, SettingsRows } from "./SettingsPrimitives";
import { UsageSummaryCard } from "./CloudUsageMeter";
import { formatPlanSpend, type PlanSpend } from "@/lib/plan-spend";

interface PlanWindow {
  available: boolean;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
}

interface PlanExtra {
  label: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt: string | null;
  spend?: PlanSpend;
}

interface PlanModelUsage {
  name: string;
  windows: PlanExtra[];
}

interface PlanProvider {
  id: string;
  name: string;
  driver: string;
  codexCredits?: true;
  plan: string | null;
  ok: boolean;
  error: string | null;
  fiveHour: PlanWindow;
  weekly: PlanWindow;
  extra: PlanExtra[];
  models?: PlanModelUsage[];
}

interface PlanUsageReport {
  grokPending?: boolean;
  fetchedAt: string;
  providers: PlanProvider[];
}

function formatResetDistance(resetsAt: string | null, now: number): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= now) return null;
  const minutes = Math.floor((at - now) / 60_000);
  if (minutes < 1) return "less than a minute";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function dueResetDeadlines(report: PlanUsageReport, now: number, seen: Set<string>): string[] {
  const due: string[] = [];
  for (const provider of report.providers) {
    if (!provider.ok) continue;
    const stamps = [
      provider.fiveHour.available ? provider.fiveHour.resetsAt : null,
      provider.weekly.available ? provider.weekly.resetsAt : null,
      ...provider.extra.map((extra) => extra.resetsAt),
      ...(provider.models ?? []).flatMap((model) => model.windows.map((entry) => entry.resetsAt)),
    ];
    for (const resetsAt of stamps) {
      if (!resetsAt || seen.has(resetsAt) || due.includes(resetsAt)) continue;
      const at = Date.parse(resetsAt);
      if (Number.isFinite(at) && at <= now) due.push(resetsAt);
    }
  }
  return due;
}

function usageTone(used: number): string {
  if (used >= 90) return "bg-danger";
  if (used >= 70) return "bg-warning";
  return "bg-success";
}

function windowLabel(label: string): string {
  if (label === "5-hour") return t("planUsage.fiveHour");
  if (label === "Weekly") return t("planUsage.weekly");
  if (label === "Monthly spend") return t("planUsage.monthlySpend");
  return label;
}

function providerLabel(provider: Pick<PlanProvider, "name">): string {
  const normalized = provider.name.trim().toLowerCase();
  if (normalized === "chatgpt plan") return t("planUsage.provider.chatgptPlan");
  if (normalized === "claude (api key)") return t("planUsage.provider.claudeApiKey");
  return provider.name;
}

function providerError(provider: Pick<PlanProvider, "error">): string | null {
  const message = provider.error?.trim();
  if (!message) return null;
  if (message === "claude_access_expired") return t("planUsage.claudeExpired");
  const signIn = /^Sign in again in (.+)$/i.exec(message);
  return signIn ? t("planUsage.signInAgain", { provider: providerLabel({ name: signIn[1]! }) }) : message;
}

function allowanceLeft(window: PlanWindow): number | null {
  if (!window.available) return null;
  const { remainingPercent, usedPercent } = window;
  if (remainingPercent != null && Number.isFinite(remainingPercent)) return Math.min(100, Math.max(0, remainingPercent));
  return usedPercent != null && Number.isFinite(usedPercent) ? 100 - Math.min(100, Math.max(0, usedPercent)) : null;
}

function allowanceTone(left: number) {
  return left >= 50 ? "text-success" : left >= 20 ? "text-warning" : "text-danger";
}

function shownFiveHour(weekly: PlanWindow, fiveHour: PlanWindow): PlanWindow {
  return allowanceLeft(weekly) === 0 && allowanceLeft(fiveHour) !== null
    ? { ...fiveHour, remainingPercent: 0, usedPercent: 100, resetsAt: null }
    : fiveHour;
}

function toPlanWindow(entry: PlanExtra | undefined): PlanWindow {
  return entry
    ? { available: true, remainingPercent: entry.remainingPercent, usedPercent: entry.usedPercent, resetsAt: entry.resetsAt }
    : { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
}

function antigravityGroups(provider: PlanProvider) {
  if (provider.driver !== "antigravity" || !provider.models?.length) return null;
  const groups = provider.models.map((model) => ({
    name: model.name,
    weekly: toPlanWindow(model.windows.find((entry) => entry.label === "Weekly")),
    fiveHour: toPlanWindow(model.windows.find((entry) => entry.label === "5-hour")),
  }));
  return groups.some((group) => group.weekly.available || group.fiveHour.available) ? groups : null;
}

function AccountWindows({
  weekly,
  fiveHour,
  now,
  groupName,
}: {
  weekly: PlanWindow;
  fiveHour: PlanWindow;
  now: number;
  groupName?: string;
}) {
  const shown = { weekly, fiveHour: shownFiveHour(weekly, fiveHour) };
  const windows = [
    { key: "weekly", label: t("planUsage.weekly"), radius: 26 },
    { key: "fiveHour", label: t("planUsage.fiveHour"), radius: 17 },
  ] as const;
  return (
    <div className="flex items-center gap-4">
      {windows.some(({ key }) => allowanceLeft(shown[key]) !== null) && (
        <svg viewBox="0 0 60 60" width="60" height="60" className="shrink-0" fill="none" aria-hidden="true">
          {windows.map(({ key, radius }) => {
            const left = allowanceLeft(shown[key]);
            if (left === null) return null;
            return (
              <g key={key} data-plan-ring={key} className={allowanceTone(left)} stroke="currentColor" strokeWidth={6}>
                <circle cx={30} cy={30} r={radius} opacity={0.16} />
                {left > 0 && <circle cx={30} cy={30} r={radius} pathLength={100} strokeDasharray={`${left} 100`} transform="rotate(-90 30 30)" />}
              </g>
            );
          })}
        </svg>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {windows.map(({ key, label }) => (
          <WindowRow
            key={key}
            label={label}
            ariaLabel={groupName ? `${groupName} ${label}` : undefined}
            window={shown[key]}
            now={now}
            ring={key}
          />
        ))}
      </div>
    </div>
  );
}

function WindowRow({
  label,
  ariaLabel,
  window,
  now,
  ring,
  detail,
}: {
  label: string;
  ariaLabel?: string;
  window: PlanWindow;
  now: number;
  ring?: "weekly" | "fiveHour";
  detail?: string;
}) {
  const when = window.available ? formatResetDistance(window.resetsAt, now) : null;
  const left = allowanceLeft(window);
  const used = left === null ? null : 100 - left;
  const rounded = used === null ? undefined : Math.round(used);
  const headline = rounded === undefined ? null
    : `${t("planUsage.used", { used: rounded })} · ${t("planUsage.left", { remaining: 100 - rounded })}`;
  return (
    <div className={cn("grid items-center gap-x-3 gap-y-1",
      ring ? "grid-cols-[min(6.5rem,42%)_minmax(0,1fr)]" : "grid-cols-[4.5rem_minmax(0,1fr)]")}>
      <div className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
        {ring && (
          <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full",
            left === null ? "invisible" : allowanceTone(left),
            ring === "weekly" ? "border-2 border-current" : "bg-current")} />
        )}
        <span className="min-w-0 wrap-anywhere">{label}</span>
      </div>
      {used !== null && headline ? (
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2 text-[13px] text-ink">
            <span className="tabular-nums">{headline}</span>
            {detail && <span data-plan-spend className="text-[12px] tabular-nums text-ink-secondary">{detail}</span>}
            {when && window.resetsAt && (
              <span className="text-pretty text-[12px] text-ink-secondary">
                {t("planUsage.resetsIn", { when })}&nbsp;· <time dateTime={window.resetsAt}>
                  {new Date(window.resetsAt).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" })}
                </time>
              </span>
            )}
          </div>
          <div
            className={ring ? "sr-only" : "mt-1 h-1.5 overflow-hidden rounded-full bg-inset"}
            aria-valuetext={headline}
            role="meter"
            aria-label={ariaLabel ?? label}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={rounded}
          >
            {!ring && <div className={cn("h-full rounded-full", usageTone(used))} style={{ width: `${used}%` }} />}
          </div>
        </div>
      ) : (
        <div className="text-[12px] text-ink-secondary">{t("planUsage.notReported")}</div>
      )}
    </div>
  );
}

export const PLAN_USAGE_REFRESH_MS = 5 * 60_000;
const QUIET_READ_TIMEOUT_MS = 30_000;
const SERVER_ANSWER_KEPT_MS = 45_000;

function usePlanUsage() {
  const [report, setReport] = useState<PlanUsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const refreshedDeadlines = useRef(new Set<string>());
  const readAt = useRef(0);
  const latestRead = useRef(0);
  const askedReads = useRef(0);

  const load = useCallback(async (reason: "read" | "background" | "reset" | "manual" = "read") => {
    const quiet = reason === "background";
    if (quiet && askedReads.current > 0) return;
    const read = ++latestRead.current;
    readAt.current = Date.now();
    if (!quiet) {
      askedReads.current += 1;
      setLoading(true);
      setError("");
    }
    try {
      const query = reason === "manual" ? "?refresh=1&manual=1" : reason === "reset" ? "?refresh=1" : "";
      const data = await api<PlanUsageReport>(`/api/plan-usage${query}`,
        quiet ? { background: true, timeoutMs: QUIET_READ_TIMEOUT_MS } : undefined);
      if (read !== latestRead.current) return;
      if (!Array.isArray(data?.providers)) throw new Error(t("planUsage.fetchError"));
      setReport(data);
      if (data.grokPending) {
        void api<PlanUsageReport>("/api/plan-usage?grok=1", { background: true }).then(extra => {
          if (read !== latestRead.current || !Array.isArray(extra?.providers)) return;
          const providers = data.providers.filter(row => row.driver !== "grok");
          setReport({ ...data, grokPending: false, providers: [...providers, ...extra.providers.filter(row => row.driver === "grok")] });
        }).catch(() => undefined);
      }
      setError("");
      setNow(Date.now());
    } catch (cause) {
      if (read !== latestRead.current) return;
      if (quiet && cloudAsleep()) {
        readAt.current = 0;
        return;
      }
      setError(cause instanceof Error && cause.message ? cause.message : t("planUsage.fetchError"));
    } finally {
      if (!quiet && --askedReads.current === 0) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const tick = (back = false) => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const at = Date.now();
      setNow(at);
      if (at - readAt.current >= (back ? SERVER_ANSWER_KEPT_MS : PLAN_USAGE_REFRESH_MS)) void load("background");
    };
    const timer = window.setInterval(() => tick(), 30_000);
    const onBack = () => tick(true);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    return () => {
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
    };
  }, [load]);

  useEffect(() => {
    if (!report) return;
    const due = dueResetDeadlines(report, now, refreshedDeadlines.current);
    if (due.length === 0) return;
    for (const deadline of due) refreshedDeadlines.current.add(deadline);
    void load("reset");
  }, [report, now, load]);

  return { report, loading, error, now, load };
}

/** The budget of a plan with no weekly window, to stand in for the weekly figure. */
export function monthlySpend(report: Pick<PlanUsageReport, "providers"> | null): { provider: PlanProvider; budget: PlanExtra } | null {
  for (const provider of report?.providers ?? []) {
    const budget = provider.ok && !provider.weekly.available ? provider.extra.find((extra) => extra.label === "Monthly spend") : undefined;
    if (budget) return { provider, budget };
  }
  return null;
}

export function busiestWeekly(report: Pick<PlanUsageReport, "providers"> | null): { provider: PlanProvider; used: number } | null {
  let busiest: { provider: PlanProvider; used: number } | null = null;
  for (const provider of report?.providers ?? []) {
    const used = provider.ok && provider.weekly.available ? provider.weekly.usedPercent : null;
    if (used !== null && (!busiest || used > busiest.used)) busiest = { provider, used };
  }
  return busiest;
}

export function PlanUsageSummary() {
  const { report, now } = usePlanUsage();
  if (!report) return null;
  const busiest = busiestWeekly(report);
  const spending = busiest ? null : monthlySpend(report);
  if (spending) {
    const name = providerLabel(spending.provider);
    const used = Math.round(Math.min(100, Math.max(0, spending.budget.usedPercent)));
    return <UsageSummaryCard kind="plan" title={t("settings.simple.billing.monthlySpend", { provider: name })} percent={used} label={`${name}: ${t("planUsage.used", { used })}`}
      note={spending.budget.spend ? formatPlanSpend(spending.budget.spend) : null} />;
  }
  if (!busiest) {
    return <section data-usage-summary="own-ai" className={cn(SIMPLE_CARD, "px-4 py-3.5 text-[14px] leading-5 text-ink-secondary")}>{t("settings.simple.billing.ownAi")}</section>;
  }
  const percent = Math.round(Math.min(100, Math.max(0, busiest.used)));
  const when = formatResetDistance(busiest.provider.weekly.resetsAt, now);
  const name = providerLabel(busiest.provider);
  return (
    <UsageSummaryCard kind="plan" title={t("settings.simple.billing.weekly", { provider: name })} percent={percent} label={`${name}: ${t("planUsage.used", { used: percent })}`}
      note={when ? t("planUsage.resetsIn", { when }) : null} />
  );
}

export function PlanUsage() {
  const { report, loading, error, now, load } = usePlanUsage();
  const settings = useContext(SettingsLook);

  // Settings: an empty state is one quiet row, and Refresh is the section's action.
  if (settings && (!report || report.providers.length === 0)) {
    return (
      <SettingsGroup label={t("settings.spending.aiLimits")} block="plan-usage"
        actions={<button type="button" onClick={() => void load("manual")} disabled={loading} className="settings-quiet flex cursor-pointer items-center gap-1.5">
          {loading ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}{t("planUsage.refresh")}
        </button>}
        footnote={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
        <SettingsRows><SettingsEmptyRow>{loading && !report ? t("planUsage.loading") : t("planUsage.emptyShort")}</SettingsEmptyRow></SettingsRows>
      </SettingsGroup>
    );
  }

  return (
    <Card title={t("planUsage.title")} subtitle={t("planUsage.subtitle")}>
      <div className="mb-3 flex justify-end">
        <button
          type="button"
          onClick={() => void load("manual")}
          disabled={loading}
          aria-label={t("planUsage.refresh")}
          title={t("planUsage.refresh")}
          className="rounded-md p-2 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50"
        >
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </button>
      </div>
      {loading && !report && <p role="status" className="text-[13px] text-ink-secondary">{t("planUsage.loading")}</p>}
      {error && <p role="alert" className="mb-3 text-[13px] text-danger">{error}</p>}
      {report && report.providers.length === 0 && (
        <p className="text-[13px] text-ink-secondary">{t("planUsage.noAccounts")}</p>
      )}
      {report && report.providers.length > 0 && (
        <div className="flex flex-col gap-4">
          {report.providers.map((provider) => {
            const groups = provider.ok ? antigravityGroups(provider) : null;
            return (
              <div key={provider.id} className="border-t border-hairline/30 pt-3 first:border-t-0 first:pt-0">
                <div className="mb-2 flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-[14px] font-medium text-ink">{providerLabel(provider)}</span>
                  {provider.plan && <span className="truncate text-[12px] text-ink-secondary">{provider.plan}</span>}
                </div>
                {provider.ok ? (
                  <div className="flex flex-col gap-2">
                    {groups ? (
                      <div className="flex flex-col gap-3">
                        {groups.map((group) => (
                          <div key={group.name} data-plan-group={group.name} className="flex flex-col gap-2">
                            <div className="truncate text-[13px] font-medium text-ink">{group.name}</div>
                            <AccountWindows weekly={group.weekly} fiveHour={group.fiveHour} now={now} groupName={group.name} />
                          </div>
                        ))}
                      </div>
                    ) : (provider.weekly.available || provider.fiveHour.available || provider.extra.length === 0) && (
                      <AccountWindows weekly={provider.weekly} fiveHour={provider.fiveHour} now={now} />
                    )}
                    {provider.driver === "codex" && provider.codexCredits === true && (
                      <div className="text-[13px] font-medium text-ink">{t("planUsage.creditsAvailable")}</div>
                    )}
                    {provider.extra.map((extra, index) => (
                      <WindowRow
                        key={`${extra.label}-${index}`}
                        label={windowLabel(extra.label)}
                        now={now}
                        detail={extra.spend ? formatPlanSpend(extra.spend) : undefined}
                        window={toPlanWindow(extra)}
                      />
                    ))}
                    {!groups && (provider.models ?? []).length > 0 && (
                      <div className="mt-1 flex flex-col gap-2">
                        <div className="text-[12px] font-medium text-ink-secondary">{t("planUsage.byModel")}</div>
                        {(provider.models ?? []).map((model) => (
                          <div key={model.name} className="flex flex-col gap-1">
                            <div className="truncate text-[13px] font-medium text-ink">{model.name}</div>
                            {model.windows.map((entry, index) => (
                              <WindowRow
                                key={`${model.name}-${entry.label}-${index}`}
                                label={windowLabel(entry.label)}
                                now={now}
                                window={toPlanWindow(entry)}
                              />
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-[13px] text-danger">{providerError(provider)}</p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
