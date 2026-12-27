import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChartNoAxesCombined, ChevronRight, Cpu, Eye, EyeOff, Gauge, HardDrive, MemoryStick, RefreshCw } from "lucide-react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useRailLimits } from "@/lib/use-rail-limits";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useStorageReport } from "@/lib/use-storage-report";
import { api } from "@/state/api";
import type { InstanceInfo } from "@/state/store";
import { asAdmin } from "@/lib/admin-scope";
import { storageBand } from "@/lib/storage-report";
import { Switch } from "./SettingsPrimitives";
import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";
import { limitLine, reportsUsage, resetTime, usageRows, usageTone, windowLabel, type EngineLimit, type UsageRow, type UsageTone } from "@/lib/limit-resets";
import { computerLine, fullest, RESOURCE_LABEL, resourceRows, sizeWords, useSystemResources, type ResourceRow, type SystemResources, type SystemState } from "@/lib/system-resources";
import type { MeterBand } from "@/lib/usage-meter";
import { MENU_ENTER } from "./MenuMotion";
import { useMenuPress } from "./menu-press";
import { MENU_SHEET } from "./menu-recipe";
import { ProviderMark } from "./ProviderIcons";
import { buttonClass, UsageDial } from "./rail-foot-recipe";

const MARK: Record<EngineLimit["driver"], string> = { claude: "claudeAgent", codex: "codex", antigravity: "antigravityAgent", opencode: "opencodeGo", grok: "grok", grokBuild: "grokBuild" };
const TONE_INK: Record<UsageTone, string> = { fine: "text-ink", near: "text-warning", out: "text-danger" };
const TONE_TRACK: Record<UsageTone, string> = { fine: "bg-success", near: "bg-warning", out: "bg-danger" };
const TONE_BAND: Record<UsageTone, MeterBand> = { fine: "ok", near: "near", out: "full" };
const BAND_INK: Record<MeterBand, string> = { ok: "text-ink", near: "text-warning", full: "text-danger" };
const BAND_TRACK: Record<MeterBand, string> = { ok: "bg-ink-tertiary", near: "bg-warning", full: "bg-danger" };
const RESOURCE_ICON = { memory: MemoryStick, cpu: Cpu, disk: HardDrive } as const;

const COMPUTER_READ_MS = 15_000, COMPUTER_OPEN_READ_MS = 2_000;
const MOST_RINGS = 4;
const COMPUTER = Symbol("computer");
const PIN_KEY = "rail.computer.pinned";
const ICON_BUTTON = "flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

function readPin() {
  try { return localStorage.getItem(PIN_KEY) === "yes"; } catch { return false; }
}

function Account({ engine, run }: { engine: string; run: string }) {
  const [email, setEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const label = t(email === null ? "railUsage.showEmail" : "railUsage.hideEmail");
  const toggle = async () => {
    if (email !== null) { setEmail(null); return; }
    setBusy(true);
    const data = await asAdmin("/api/instances", () => api<{ instances: InstanceInfo[] }>("/api/instances?rail=1&run=" + encodeURIComponent(run)), null).catch(() => null);
    const account = data?.instances?.find((item) => item.instanceId === engine)?.snapshot;
    setEmail(account?.authenticated && account.account?.email ? account.account.email : t("railUsage.noEmail"));
    setBusy(false);
  };
  return <>
    <span role="status" className="min-w-0 flex-1 truncate text-[12px] text-ink-secondary" title={email ?? undefined}>{email}</span>
    <button type="button" aria-label={label} title={label} disabled={busy} onClick={() => void toggle()} className={ICON_BUTTON}>
      {email === null ? <Eye size={15} aria-hidden="true" /> : <EyeOff size={15} aria-hidden="true" />}
    </button>
  </>;
}

const fullestUsed = (limit: EngineLimit): number => Math.max(0, ...usageRows(limit).map((row) => 100 - row.left));

function Track({ percent, fill }: { percent: number; fill: string }) {
  return <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-ink/[0.08]">
    <div data-rail-usage-track className={cn("h-full rounded-full", fill)} style={{ width: `${percent}%` }} />
  </div>;
}

function Refresh({ busy, onRefresh }: { busy: boolean; onRefresh: () => void }) {
  const label = t("planUsage.refresh");
  return <button type="button" data-rail-usage-refresh aria-label={label} title={label} disabled={busy} aria-busy={busy || undefined} onClick={onRefresh}
    className={ICON_BUTTON}>
    <RefreshCw size={16} aria-hidden="true" />
  </button>;
}

function UsageSheet({ name, onClose, children }: { name: string; onClose: () => void; children: ReactNode }) {
  const sheet = useRef<HTMLDivElement>(null);
  useModalDialog(sheet, onClose);
  return <div ref={sheet} tabIndex={-1} role="dialog" aria-label={name}
    onBlur={(event) => { if (!event.relatedTarget && event.target.matches(":disabled")) event.currentTarget.focus(); }}
    className={cn(MENU_SHEET, MENU_ENTER, "absolute bottom-0 left-full z-50 ml-2 max-h-[calc(100dvh-16rem)] w-72 gap-3 overflow-y-auto p-3 outline-none focus-visible:ring-2 focus-visible:ring-focus")}>
    {children}
  </div>;
}

function Ring({ kind, open, onOpen, onClose, label, name, dial, mark, rows, auto }: {
  kind: string; open: boolean; onOpen: () => void; onClose: () => void; label: string; name: string; dial: ReactNode; auto?: boolean;
  mark: ReactNode; rows: ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const press = useMenuPress(() => {
    if (open) onClose();
    else { button.current?.focus(); onOpen(); }
  }, { focusesMenu: true, open });
  usePopoverDismiss(open, root, onClose, { layer: false });
  return (
    <div ref={root} data-rail-usage={kind} data-open={open ? "" : undefined} className={cn("relative", auto && !open && "invisible group-hover/shortcuts:visible group-focus-within/shortcuts:visible")}>
      <button ref={button} type="button" aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} {...press.triggerProps} className={buttonClass(open)}>
        {mark}
        {dial}
      </button>
      {open && <UsageSheet name={name} onClose={onClose}>{rows}</UsageSheet>}
    </div>
  );
}

function timeLeft(ms: number) {
  const minutes = Math.ceil(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const unit = (value: number, unit: string) => new Intl.NumberFormat(intlLocale(), { style: "unit", unit, unitDisplay: "narrow" }).format(value);
  if (hours >= 24) return [unit(Math.floor(hours / 24), "day"), hours % 24 && unit(hours % 24, "hour")].filter(Boolean).join(" ");
  return hours ? [unit(hours, "hour"), minutes % 60 && unit(minutes % 60, "minute")].filter(Boolean).join(" ") : unit(minutes, "minute");
}

function WindowRow({ row, now, codex, grouped }: { row: UsageRow; now: number; codex: boolean; grouped: boolean }) {
  const left = row.tone === "out" ? t("limits.windowAtLimit") : t("planUsage.left", { remaining: row.left });
  const resets = row.resetsAt !== null && row.resetsAt > now ? row.resetsAt : null;
  const track = <Track percent={row.left} fill={codex && row.tone === "fine" ? "bg-accent" : TONE_TRACK[row.tone]} />;
  const reset = resets && <span className="text-ink-secondary" title={t("limits.resets", { time: resetTime(resets, now) })}>
    {grouped ? timeLeft(resets - now) : t("railUsage.resetsIn", { time: timeLeft(resets - now) })}
  </span>;
  return (
    <div data-rail-usage-row={row.window} className="flex flex-col gap-1.5 text-[12px] leading-4 tabular-nums">
      <div className="flex items-center gap-2">
        <span className={cn("text-ink-secondary", grouped && "w-11 shrink-0")}>{windowLabel(row.window)}</span>
        {grouped && <div className="min-w-6 flex-1">{track}</div>}
        <span className={cn("font-semibold", !grouped && "text-[14px]", TONE_INK[row.tone])}>{left}</span>
        {reset && <span className="ms-auto text-end">{reset}</span>}
      </div>
      {!grouped && track}
    </div>
  );
}

function EngineRows({ limit, run, onUsage, onRefresh, onRelease }: {
  limit: EngineLimit; run: string; onUsage: () => void; onRefresh: () => Promise<void>; onRelease: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [releaseFailed, setReleaseFailed] = useState(false);
  const release = async () => {
    setBusy(true);
    setReleaseFailed(false);
    try { await onRelease(); }
    catch { setReleaseFailed(true); }
    finally { setBusy(false); }
  };
  const refresh = () => { setBusy(true); void onRefresh().finally(() => setBusy(false)); };
  const now = Date.now();
  const groups = usageRows(limit).reduce<UsageRow[][]>((all, row) => {
    const group = all.find((rows) => (rows[0]!.meter ?? "") === (row.meter ?? ""));
    if (group) group.push(row); else all.push([row]);
    return all;
  }, []);
  return (
    <>
      <div className="flex items-center gap-1">
        <ProviderMark driverKind={MARK[limit.driver]} size={16} />
        <span className="max-w-[46%] truncate text-[13px] font-semibold leading-[18px] text-ink" title={limit.name}>{limit.name}</span>
        <Account engine={limit.engine} run={run} />
        <Refresh busy={busy} onRefresh={refresh} />
        <button type="button" aria-label={t("usage.title")} title={t("usage.title")} className={ICON_BUTTON} onClick={onUsage}>
          <ChartNoAxesCombined size={16} aria-hidden="true" />
        </button>
      </div>
      {groups.map((rows) => <div key={rows[0]!.meter ?? ""} data-rail-usage-meter={rows[0]!.meter} className="flex flex-col gap-2.5">
        {rows[0]!.meter && <div className="text-[13px] font-semibold leading-[18px] text-ink">{rows[0]!.meter}</div>}
        {rows.map((row) => <WindowRow key={row.window} row={row} now={now} grouped={Boolean(row.meter)} codex={limit.driver === "codex"} />)}
      </div>)}
      {limit.held && releaseFailed && <p role="alert" className="text-[12px] text-danger">{t("railUsage.releaseFailed", { engine: limit.name })}</p>}
      {limit.blocked && (
        <div className="flex items-start justify-between gap-3 border-t-[0.5px] border-ink/10 pt-2.5 text-[12px] leading-4">
          <p className="min-w-0 text-ink-tertiary">{t("limits.clearsOnReply", { engine: limit.name })}</p>
          <span className="flex shrink-0 flex-col items-end gap-1.5">
            <button type="button" data-rail-usage-check disabled={busy} aria-busy={busy || undefined}
              onClick={refresh}
              className="font-medium text-ink underline underline-offset-2 hover:text-ink-secondary disabled:cursor-wait disabled:opacity-60">
              {t("common.checkAgain")}
            </button>
            {limit.held && <button type="button" data-rail-usage-release disabled={busy} aria-busy={busy || undefined}
              onClick={() => void release()}
              className="font-medium text-ink underline underline-offset-2 hover:text-ink-secondary disabled:cursor-wait disabled:opacity-60">
              {t("limits.tryAgainNow")}
            </button>}
          </span>
        </div>
      )}
    </>
  );
}

function resourceDetail(row: ResourceRow, answer: SystemResources): string {
  const { memory, cpu, disk } = answer;
  if (row.kind === "memory") return t("railUsage.ofTotal", { used: sizeWords(memory.totalBytes - memory.freeBytes), total: sizeWords(memory.totalBytes) });
  if (row.kind === "cpu") return t(cpu.cores === 1 ? "railUsage.cores.one" : "railUsage.cores.other", { count: cpu.cores });
  return disk
    ? `${t("railUsage.ofTotal", { used: sizeWords(disk.totalBytes - disk.freeBytes), total: sizeWords(disk.totalBytes) })} · ${t("railUsage.free", { free: sizeWords(disk.freeBytes) })}`
    : t("railUsage.diskUnreadable");
}

function ResourceRow({ row, answer, onStorage }: { row: ResourceRow; answer: SystemResources; onStorage?: () => void }) {
  const Icon = RESOURCE_ICON[row.kind];
  const band = row.usedPercent === null ? null : storageBand(row.usedPercent);
  return (
    <div data-rail-usage-resource={row.kind} className="flex flex-col gap-1">
      <div className="relative flex items-center gap-2 text-[13px] leading-[18px]">
        <Icon size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate text-ink">{t(RESOURCE_LABEL[row.kind])}</span>
        <span data-rail-usage-percent={band ?? undefined} className={cn("shrink-0 truncate text-end font-medium tabular-nums", band ? BAND_INK[band] : "invisible")}>
          {row.usedPercent === null ? t("planUsage.used", { used: 0 }) : t("planUsage.used", { used: row.usedPercent })}
        </span>
        {row.kind === "disk" && onStorage && <button type="button" aria-label={t("settings.page.storage")} title={t("settings.page.storage")} onClick={onStorage}
          className="text-ink-secondary hover:text-ink after:absolute after:inset-x-0 after:-inset-y-1">
          <ChevronRight size={14} aria-hidden="true" />
        </button>}
      </div>
      <div className="flex flex-col gap-1">
        <Track percent={row.usedPercent ?? 0} fill={band ? BAND_TRACK[band] : "bg-ink-tertiary"} />
        <div className="text-[12px] leading-4 tabular-nums text-ink-tertiary">{resourceDetail(row, answer)}</div>
      </div>
    </div>
  );
}

function ComputerRows({ state, again, pinned, onToggle, onStorage }: {
  state: Extract<SystemState, { status: "ready" }>; again: () => Promise<void>; pinned: boolean; onToggle: () => void; onStorage: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const admin = useOwnerOrAdmin();
  const storage = useStorageReport({ enabled: admin === true && !window.ogb?.remoteClient?.active });
  return (
    <>
      <div className="flex items-center gap-2">
        <Gauge size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-[18px] text-ink">{t("railUsage.computer")}</span>
        <Refresh busy={busy} onRefresh={() => { setBusy(true); void again().finally(() => setBusy(false)); }} />
      </div>
      {resourceRows(state.answer).map((row) => <ResourceRow key={row.kind} row={row} answer={state.answer} onStorage={storage.status === "ready" ? onStorage : undefined} />)}
      <div className="flex items-center justify-between gap-2 border-t border-hairline/60 pt-3 text-[13px] text-ink">
        {t("railUsage.pin")}
        <Switch compact checked={pinned} aria-label={t("railUsage.pin")} onClick={onToggle} />
      </div>
    </>
  );
}

function EngineDial({ limit }: { limit: EngineLimit }) {
  const rows = usageRows(limit);
  const band = TONE_BAND[usageTone(limit)];
  const inner = rows.filter((row) => row.window === "5-hour");
  const dual = inner.length > 0 && inner.length < rows.length;
  const outer = dual ? rows.filter((row) => row.window !== "5-hour") : rows;
  const arc = (windows: UsageRow[], inset: number) => {
    const left = Math.min(...windows.map((row) => row.left));
    const ink = limit.driver === "codex" ? "text-accent" : "text-success";
    return <UsageDial size={28} inset={inset} percent={left} band={band} ink={left <= 10 ? "text-warning" : ink} />;
  };
  return <>{arc(outer, 0)}{dual && arc(inner, 3)}</>;
}

export function RailUsage({ computerId, onMenu }: { computerId: string | null; onMenu: (open: boolean) => void }) {
  const advanced = useAdvancedMode();
  return computerId ? <LocalUsage key={computerId + ":" + advanced} advanced={advanced} onMenu={onMenu} /> : null;
}

function LocalUsage({ advanced, onMenu }: { advanced: boolean; onMenu: (open: boolean) => void }) {
  const { report, refresh, release } = useRailLimits(advanced);
  const reported = report?.engines.filter(reportsUsage) ?? [];
  const [open, setOpen] = useState<string | typeof COMPUTER | null>(null);
  const [pinned, setPinned] = useState(readPin);
  const computer = useSystemResources({ enabled: true, everyMs: open === COMPUTER ? COMPUTER_OPEN_READ_MS : COMPUTER_READ_MS });
  const rings = reported.length <= MOST_RINGS ? reported : [...reported].sort((left, right) => fullestUsed(right) - fullestUsed(left)).slice(0, MOST_RINGS);
  const rows = computer.state.status === "ready" ? resourceRows(computer.state.answer) : [];
  const most = fullest(rows);
  const ringId = (limit: EngineLimit) => report?.workspaceRun + ":" + limit.engine;
  const visible = open === COMPUTER ? most !== null : rings.some((limit) => ringId(limit) === open);
  useEffect(() => {
    if (!visible) { setOpen(null); return; }
    onMenu(true);
    return () => onMenu(false);
  }, [visible, onMenu]);
  if (most === null && !rings.length) return null;
  const close = () => setOpen(null);
  const settings = (section: "usage" | "storage") => {
    close();
    void window.ogb?.rail?.act?.(section)?.catch(() => {});
  };
  const toggle = () => {
    setPinned(!pinned);
    try { localStorage.setItem(PIN_KEY, pinned ? "no" : "yes"); } catch { /* Session only when storage is blocked. */ }
  };
  const now = Date.now();
  return (
    <div data-rail-usage-rings className="flex shrink-0 flex-col items-center gap-2">
      {most !== null && computer.state.status === "ready" && <Ring kind="computer" open={open === COMPUTER} onOpen={() => setOpen(COMPUTER)} onClose={close}
        label={computerLine(rows)} name={t("railUsage.computer")} auto={!pinned && storageBand(most) === "ok"}
        dial={<UsageDial size={28} percent={most} band={storageBand(most)} />} mark={<Gauge size={16} aria-hidden="true" />}
        rows={<ComputerRows state={computer.state} again={computer.again} pinned={pinned} onToggle={toggle} onStorage={() => settings("storage")} />} />}
      {report && rings.map((limit) => <Ring key={ringId(limit)} kind={limit.engine} open={open === ringId(limit)} onOpen={() => setOpen(ringId(limit))} onClose={close}
        label={limitLine(limit, now, ", ")} name={t("limits.cardTitle", { engine: limit.name })} dial={<EngineDial limit={limit} />}
        mark={<ProviderMark driverKind={MARK[limit.driver]} size={14} />} rows={<EngineRows limit={limit} run={report.workspaceRun} onUsage={() => settings("usage")}
          onRefresh={() => refresh(report.workspaceRun)} onRelease={() => release(report.workspaceRun, limit.engine)} />} />)}
    </div>
  );
}
