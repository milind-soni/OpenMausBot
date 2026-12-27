// The window rail's usage rings, in its foot after Plan & billing: one for each AI that reports its limits, then one for this
// computer's memory, CPU and disk. A ring is the fullest share used, drawn and coloured as the Plan button's dial is. A press opens
// that ring's rows beside the rail, and the view covers the window meanwhile, as for the rail's sheets. Only while this computer is
// the place on screen: the limits and the resources read here are this computer's, never another place's.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Cpu, Gauge, HardDrive, MemoryStick, RefreshCw } from "lucide-react";

import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { limitLine, loadLimits, releaseLimit, reportsUsage, resetTime, usageRows, usageTone, useEngineLimits, windowLabel, type EngineLimit, type UsageRow, type UsageTone } from "@/lib/limit-resets";
import { computerLine, fullest, RESOURCE_LABEL, resourceRows, sizeWords, useSystemResources, type ResourceRow, type SystemResources, type SystemState } from "@/lib/system-resources";
import { meterBand, type MeterBand } from "@/lib/usage-meter";
import { MENU_ENTER } from "./MenuMotion";
import { returnMenuFocus, useMenuPress } from "./menu-press";
import { MENU_SHEET } from "./menu-recipe";
import { ProviderMark } from "./ProviderIcons";
import { buttonClass, UsageDial } from "./rail-foot-recipe";

/** Each limit's driver as the provider marks name it. */
const MARK: Record<EngineLimit["driver"], string> = { claude: "claudeAgent", codex: "codex", antigravity: "antigravityAgent", opencode: "opencodeGo", grok: "grok", grokBuild: "grokBuild" };
const TONE_INK: Record<UsageTone, string> = { fine: "text-ink", near: "text-warning", out: "text-danger" };
const TONE_TRACK: Record<UsageTone, string> = { fine: "bg-ink-tertiary", near: "bg-warning", out: "bg-danger" };
const TONE_BAND: Record<UsageTone, MeterBand> = { fine: "ok", near: "near", out: "full" };
const BAND_INK: Record<MeterBand, string> = { ok: "text-ink", near: "text-warning", full: "text-danger" };
const BAND_TRACK: Record<MeterBand, string> = { ok: "bg-ink-tertiary", near: "bg-warning", full: "bg-danger" };
const RESOURCE_ICON = { memory: MemoryStick, cpu: Cpu, disk: HardDrive } as const;

/** The computer is read again this often while the rail is in sight, and this often while its rows are open. */
const COMPUTER_READ_MS = 15_000, COMPUTER_OPEN_READ_MS = 2_000;
/** The most AI rings the foot holds; past that the fullest AIs, which are the ones to see. */
const MOST_RINGS = 4;
const COMPUTER = "computer";

/** The fullest share of any window the AI reported: whole percent used. */
const fullestUsed = (limit: EngineLimit): number => Math.max(0, ...usageRows(limit).map((row) => 100 - row.left));

/** A row's share used, as a track that fills with use in its `fill` colour. */
function Track({ percent, fill }: { percent: number; fill: string }) {
  return <div aria-hidden="true" className="h-1 overflow-hidden rounded-full bg-ink/[0.08]">
    <div data-rail-usage-track className={cn("h-full rounded-full", fill)} style={{ width: `${percent}%` }} />
  </div>;
}

function Refresh({ busy, onRefresh }: { busy: boolean; onRefresh: () => void }) {
  const label = t("planUsage.refresh");
  return <button type="button" data-rail-usage-refresh aria-label={label} title={label} disabled={busy} aria-busy={busy || undefined} onClick={onRefresh}
    className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50">
    <RefreshCw size={16} aria-hidden="true" />
  </button>;
}

/** One ring in the foot and the rows it opens beside the rail; its owner keeps one ring's rows open at a time. */
function Ring({ kind, open, onOpen, onClose, label, name, percent, band, mark, rows }: {
  kind: string; open: boolean; onOpen: () => void; onClose: () => void; label: string; name: string; percent: number | null; band: MeterBand;
  mark: ReactNode; rows: ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  // The rows take focus when a key opened them; a mouse's press leaves it on the ring, one Tab away from them.
  const keyboard = useRef(false);
  const press = useMenuPress((how) => {
    if (open) onClose();
    else { keyboard.current = how === "keyboard"; onOpen(); }
  });
  const close = () => { onClose(); returnMenuFocus(button.current, press.last.current, sheet.current); };
  useEffect(() => { if (open && keyboard.current) { keyboard.current = false; sheet.current?.focus(); } }, [open]);
  const inside = useRef({ contains: (target: unknown) => [button.current, sheet.current].some((node) => node?.contains(target as Node)) });
  usePopoverDismiss(open, inside, close);
  return (
    <div data-rail-usage={kind} data-open={open ? "" : undefined} className="relative">
      <button ref={button} type="button" aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open} {...press.triggerProps} className={buttonClass(open)}>
        {mark}
        {percent !== null && <UsageDial percent={percent} band={band} size={28} />}
      </button>
      {open && <div ref={sheet} tabIndex={-1} role="dialog" aria-label={name} className={cn("absolute bottom-0 left-full z-50 ml-2 w-72 outline-none", MENU_SHEET, MENU_ENTER)}>
        {rows}
      </div>}
    </div>
  );
}

/** One window of an AI's limit: its name, how much is left and when it clears, and its track. */
function WindowRow({ row, now }: { row: UsageRow; now: number }) {
  const left = row.tone === "out" ? t("limits.windowAtLimit") : t("planUsage.left", { remaining: row.left });
  const resets = row.resetsAt !== null && row.resetsAt > now ? t("limits.resets", { time: resetTime(row.resetsAt, now) }) : null;
  return (
    <div data-rail-usage-row={row.window} className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2 text-[12px] leading-4">
        <span className="shrink-0 text-ink-secondary">{windowLabel(row.window)}</span>
        <span className={cn("ms-auto min-w-0 truncate text-end tabular-nums", TONE_INK[row.tone])}>
          <span className="font-medium">{left}</span>
          {resets && ` · ${resets}`}
        </span>
      </div>
      <Track percent={100 - row.left} fill={TONE_TRACK[row.tone]} />
    </div>
  );
}

/** An AI's every window, grouped by the allowance it measures when it has more than one (Antigravity's model groups), and at the
 * limit how it clears with a fresh check. */
function EngineRows({ limit }: { limit: EngineLimit }) {
  const [busy, setBusy] = useState(false);
  const now = Date.now();
  const groups = usageRows(limit).reduce<UsageRow[][]>((all, row) => {
    const group = all.find((rows) => (rows[0]!.meter ?? "") === (row.meter ?? ""));
    if (group) group.push(row); else all.push([row]);
    return all;
  }, []);
  return (
    <>
      <div className="flex items-center gap-2">
        <ProviderMark driverKind={MARK[limit.driver]} size={16} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-[18px] text-ink">{limit.name}</span>
        <Refresh busy={busy} onRefresh={() => { setBusy(true); void loadLimits(true).finally(() => setBusy(false)); }} />
      </div>
      {groups.map((rows) => <div key={rows[0]!.meter ?? ""} data-rail-usage-meter={rows[0]!.meter} className="flex flex-col gap-2.5">
        {rows[0]!.meter && <div className="text-[12px] font-medium leading-4 text-ink-secondary">{rows[0]!.meter}</div>}
        {rows.map((row) => <WindowRow key={row.window} row={row} now={now} />)}
      </div>)}
      {limit.blocked && (
        <div className="flex items-start justify-between gap-3 border-t-[0.5px] border-ink/10 pt-2.5 text-[12px] leading-4">
          <p className="min-w-0 text-ink-tertiary">{t("limits.clearsOnReply", { engine: limit.name })}</p>
          <span className="flex shrink-0 flex-col items-end gap-1.5">
            <button type="button" data-rail-usage-check disabled={busy} aria-busy={busy || undefined}
              onClick={() => { setBusy(true); void loadLimits(true).finally(() => setBusy(false)); }}
              className="font-medium text-ink underline underline-offset-2 hover:text-ink-secondary disabled:cursor-wait disabled:opacity-60">
              {t("common.checkAgain")}
            </button>
            {limit.held && <button type="button" data-rail-usage-release disabled={busy} aria-busy={busy || undefined}
              onClick={() => { setBusy(true); void releaseLimit(limit.engine).catch(() => {}).finally(() => setBusy(false)); }}
              className="font-medium text-ink underline underline-offset-2 hover:text-ink-secondary disabled:cursor-wait disabled:opacity-60">
              {t("limits.tryAgainNow")}
            </button>}
          </span>
        </div>
      )}
    </>
  );
}

/** What a row of the computer's says under its track: the bytes used of the whole, the cores, or the room left. */
function resourceDetail(row: ResourceRow, answer: SystemResources): string {
  const { memory, cpu, disk } = answer;
  if (row.kind === "memory") return t("railUsage.ofTotal", { used: sizeWords(memory.totalBytes - memory.freeBytes), total: sizeWords(memory.totalBytes) });
  if (row.kind === "cpu") return t(cpu.cores === 1 ? "railUsage.cores.one" : "railUsage.cores.other", { count: cpu.cores });
  return disk
    ? `${t("railUsage.ofTotal", { used: sizeWords(disk.totalBytes - disk.freeBytes), total: sizeWords(disk.totalBytes) })} · ${t("railUsage.free", { free: sizeWords(disk.freeBytes) })}`
    : t("railUsage.diskUnreadable");
}

function ResourceRow({ row, answer }: { row: ResourceRow; answer: SystemResources }) {
  const Icon = RESOURCE_ICON[row.kind];
  const band = row.usedPercent === null ? null : meterBand(row.usedPercent);
  return (
    <div data-rail-usage-resource={row.kind} className="flex flex-col gap-1">
      <div className="flex items-center gap-2 text-[13px] leading-[18px]">
        <Icon size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate text-ink">{t(RESOURCE_LABEL[row.kind])}</span>
        <span data-rail-usage-percent={band ?? undefined} className={cn("shrink-0 truncate text-end font-medium tabular-nums", band ? BAND_INK[band] : "invisible")}>
          {row.usedPercent === null ? t("planUsage.used", { used: 0 }) : t("planUsage.used", { used: row.usedPercent })}
        </span>
      </div>
      <div className="ms-5.5 flex flex-col gap-1">
        <Track percent={row.usedPercent ?? 0} fill={band ? BAND_TRACK[band] : "bg-ink-tertiary"} />
        <div className="text-[12px] leading-4 tabular-nums text-ink-tertiary">{resourceDetail(row, answer)}</div>
      </div>
    </div>
  );
}

function ComputerRows({ state, again }: { state: Extract<SystemState, { status: "ready" }>; again: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <>
      <div className="flex items-center gap-2">
        <Gauge size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-[18px] text-ink">{t("railUsage.computer")}</span>
        <Refresh busy={busy} onRefresh={() => { setBusy(true); void again().finally(() => setBusy(false)); }} />
      </div>
      {resourceRows(state.answer).map((row) => <ResourceRow key={row.kind} row={row} answer={state.answer} />)}
    </>
  );
}

/** The foot's rings, and nothing elsewhere: another place on screen has AIs and resources of its own that this app never reads. */
export function RailUsage({ thisComputer, onMenu }: { thisComputer: boolean; onMenu: (open: boolean) => void }) {
  const reported = useEngineLimits(thisComputer).filter(reportsUsage);
  const [open, setOpen] = useState<string | null>(null);
  const computer = useSystemResources({ enabled: thisComputer, everyMs: open === COMPUTER ? COMPUTER_OPEN_READ_MS : COMPUTER_READ_MS });
  // The rail's view covers the window while any rows are open, as for its sheets (PlacesRail).
  const told = useRef(onMenu);
  told.current = onMenu;
  useEffect(() => { told.current(open !== null); }, [open]);
  if (!thisComputer) return null;
  const rings = reported.length <= MOST_RINGS ? reported : [...reported].sort((left, right) => fullestUsed(right) - fullestUsed(left)).slice(0, MOST_RINGS);
  const now = Date.now();
  const rows = computer.state.status === "ready" ? resourceRows(computer.state.answer) : null;
  const fullestResource = rows ? fullest(rows) : null;
  return (
    <div data-rail-usage-rings className="flex shrink-0 flex-col items-center gap-2">
      {rings.map((limit) => <Ring key={limit.engine} kind={limit.engine} open={open === limit.engine} onOpen={() => setOpen(limit.engine)} onClose={() => setOpen(null)}
        label={limitLine(limit, now, ", ")} name={t("limits.cardTitle", { engine: limit.name })} percent={fullestUsed(limit)} band={TONE_BAND[usageTone(limit)]}
        mark={<ProviderMark driverKind={MARK[limit.driver]} size={16} />} rows={<EngineRows limit={limit} />} />)}
      {rows && fullestResource !== null && computer.state.status === "ready" && <Ring kind={COMPUTER} open={open === COMPUTER} onOpen={() => setOpen(COMPUTER)} onClose={() => setOpen(null)}
        label={computerLine(rows)} name={t("railUsage.computer")} percent={fullestResource} band={meterBand(fullestResource)}
        mark={<Gauge size={16} aria-hidden="true" />} rows={<ComputerRows state={computer.state} again={computer.again} />} />}
    </div>
  );
}
