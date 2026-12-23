import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Download, Loader2 } from "lucide-react";

import type { CliUpdateRow, CliUpdatesAnswer } from "../../shared/cli-update";
import { unlessRefused } from "@/lib/admin-scope";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api, type InstanceInfo } from "@/state/store";
import { dismissNotice, noticeSeen } from "@/lib/notices";
import { useStoreActions, useStoreSelector } from "@/state/store-select";
import { CommandRow, EngineUpdateNotice } from "./EngineSetup";
import { NoticeCard } from "./NoticeCard";

/** How often an update under way is read again. */
export const CLI_UPDATE_POLL_MS = 2_000;
/** How long "Updated to" stays before the row goes away. */
export const CLI_UPDATED_SHOWN_MS = 8_000;
/** How often the list is read again in the background; the server asks npm at most every six hours. */
export const CLI_UPDATE_REREAD_MS = 60 * 60_000;

interface CliUpdates {
  rows: CliUpdateRow[];
  start(key: string): void;
}

const CliUpdatesContext = createContext<CliUpdates | null>(null);

const ROUTE = "/api/updates/clis";

/** Reads the AI apps with a newer release when Settings opens and while one updates; a session without the admin scope
 * is refused once and never asks again. */
export function CliUpdatesProvider({ children }: { children: ReactNode }) {
  const parent = useContext(CliUpdatesContext);
  return parent ? <>{children}</> : <UpdateState>{children}</UpdateState>;
}

function UpdateState({ children }: { children: ReactNode }) {
  const { refreshInstances } = useStoreActions();
  const [rows, setRows] = useState<CliUpdateRow[]>([]);
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const states = useRef(new Map<string, CliUpdateRow["state"]>());
  const clearing = useRef(new Map<string, number>());
  useEffect(() => () => { for (const timer of clearing.current.values()) window.clearTimeout(timer); }, []);

  const revision = useRef(0);
  const pending = useRef(new Set<string>());
  const read = useCallback((fresh: boolean) => {
    const id = ++revision.current;
    void unlessRefused(ROUTE, () => api<CliUpdatesAnswer>(`${ROUTE}${fresh ? "?fresh=1" : ""}`, { background: !fresh }), { clis: [] })
      .then((answer) => {
        if (id === revision.current && !pending.current.size) setRows(Array.isArray(answer?.clis) ? answer.clis : []);
      }, () => {});
  }, []);

  useEffect(() => {
    read(true);
    const timer = window.setInterval(() => read(false), CLI_UPDATE_REREAD_MS);
    return () => window.clearInterval(timer);
  }, [read]);

  const updating = rows.some((row) => row.state === "waiting" || row.state === "updating");
  useEffect(() => {
    if (!updating) return;
    const timer = window.setInterval(() => read(false), CLI_UPDATE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [updating, read]);

  useEffect(() => {
    const running = (state: CliUpdateRow["state"] | undefined) => state === "waiting" || state === "updating";
    let ended = false;
    for (const row of rows) {
      if (running(states.current.get(row.key)) && !running(row.state)) ended = true;
      const shown = `${row.key}@${row.version ?? row.latest}`;
      if (row.state === "updated" && !clearing.current.has(shown)) {
        clearing.current.set(shown, window.setTimeout(() => setGone((now) => new Set(now).add(shown)), CLI_UPDATED_SHOWN_MS));
      }
    }
    for (const [key, before] of states.current) if (running(before) && !rows.some((row) => row.key === key)) ended = true;
    states.current = new Map(rows.map((row) => [row.key, row.state]));
    if (ended) void Promise.resolve(refreshInstances()).catch(() => {});
  }, [rows, refreshInstances]);

  const start = useCallback((key: string) => {
    if (pending.current.has(key)) return;
    pending.current.add(key);
    revision.current++;
    setRows((now) => now.map((row) => row.key === key ? { ...row, state: "waiting" } : row));
    api<{ cli: CliUpdateRow }>(`${ROUTE}/${encodeURIComponent(key)}`, { method: "POST", body: "{}" })
      .then(({ cli }) => setRows((now) => now.map((row) => row.key === key ? cli : row)))
      .catch((cause: unknown) => setRows((now) => now.map((row) => row.key === key
        ? { ...row, state: "failed", reason: cause instanceof Error ? cause.message : String(cause) } : row)))
      .finally(() => { pending.current.delete(key); revision.current++; });
  }, []);

  const shown = rows.filter((row) => !(row.state === "updated" && gone.has(`${row.key}@${row.version ?? row.latest}`)));
  return <CliUpdatesContext.Provider value={{ rows: shown, start }}>{children}</CliUpdatesContext.Provider>;
}

/** The update for the app this AI runs, when one is on offer; never for an organization's read-only AI. */
export function useCliUpdate(instance: Pick<InstanceInfo, "instanceId" | "readOnly">): { row: CliUpdateRow; start(): void } | null {
  const updates = useContext(CliUpdatesContext);
  const row = instance.readOnly ? undefined : updates?.rows.find((one) => one.instanceIds.includes(instance.instanceId));
  return row && updates ? { row, start: () => updates.start(row.key) } : null;
}

/** The short status beside a card's or row's name: "Update available", "Updating…", "Updated to 2.1.300". */
export function cliUpdateStatus(row: CliUpdateRow): string | null {
  if (row.state === "available") return t("engineSetup.cliUpdate.available");
  if (row.state === "waiting") return t("engineSetup.cliUpdate.waitingShort");
  if (row.state === "updating") return t("engines.updating");
  if (row.state === "updated") return t("engines.updatedTo", { version: row.version ?? row.latest });
  return null;
}

/** The card's update line: the Update button, its quiet progress, the result, or the command to run instead. */
export function CliUpdateLine({ row, start, className }: { row: CliUpdateRow; start(): void; className?: string }) {
  const box = cn("rounded-xl border border-hairline/50 px-3 py-2.5", className);
  if (row.state === "waiting" || row.state === "updating") {
    const text = row.state === "updating" ? t("engineSetup.cliUpdate.updating", { name: row.name, version: row.latest })
      : row.waitingFor ? t("engineSetup.cliUpdate.waitingFor", { bot: row.waitingFor }) : t("engineSetup.cliUpdate.waitingShort");
    return <div data-cli-update={row.key} data-state={row.state} role="status" className={cn(box, "flex items-center gap-2 text-[12px] text-ink-secondary")}>
      <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />
      <span className="min-w-0">{text}</span>
    </div>;
  }
  if (row.state === "updated") {
    return <div data-cli-update={row.key} data-state="updated" role="status" className={cn(box, "flex items-center gap-2 text-[12px] text-success")}>
      <Check size={14} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0">{t("engines.updatedTo", { version: row.version ?? row.latest })}</span>
    </div>;
  }
  if (row.state === "failed" || row.manual) {
    return <div data-cli-update={row.key} data-state={row.state === "failed" ? "failed" : "manual"} className={box}>
      <p role={row.state === "failed" ? "alert" : undefined} className="text-[12px] leading-relaxed text-ink-secondary" title={row.reason}>
        {row.state === "failed" ? t("engineSetup.cliUpdate.failed", { name: row.name })
          : `${t("engineSetup.cliUpdate.versions", { latest: row.latest, current: row.current })} ${t("engineSetup.cliUpdate.manual", { name: row.name })}`}
      </p>
      <CommandRow command={row.command} actionLabel={t("engineSetup.openUpdate")} compact />
    </div>;
  }
  return <div data-cli-update={row.key} data-state="available" className={cn(box, "flex items-center gap-3")}>
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-[13px] font-medium text-ink">{t("engineSetup.cliUpdate.available")}</span>
      <span className="text-[12px] text-ink-secondary">{t("engineSetup.cliUpdate.versions", { latest: row.latest, current: row.current })}</span>
    </span>
    <button type="button" onClick={start} className="ui-button ui-button-sm shrink-0" title={row.command}
      aria-label={t("engineSetup.cliUpdate.updateAria", { name: row.name, version: row.latest })}>
      {t("engineSetup.cliUpdate.update")}
    </button>
  </div>;
}

/** One update prompt per card: this app's update when there is one, else the AI's own update notice. */
export function EngineUpdate({ instance, className }: { instance: InstanceInfo; className?: string }) {
  const update = useCliUpdate(instance);
  if (update) return <CliUpdateLine row={update.row} start={update.start} className={className} />;
  return instance.snapshot.update ? <EngineUpdateNotice update={instance.snapshot.update} instance={instance} className={className} quiet /> : null;
}

const noticeOf = (row: CliUpdateRow) => `cli-update:${row.key}:${row.latest}`;

/** The top corner card offering each new release of an AI app the person installed (Claude Code, Codex, Gemini CLI…),
 * one app at a time; Not now hides that app until its next release. */
function CliUpdateNotice() {
  const updates = useContext(CliUpdatesContext);
  const instances = useStoreSelector((s) => s.instances);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string>();
  const eligible = updates?.rows.filter(one => !dismissed.has(noticeOf(one)) && !noticeSeen(undefined, noticeOf(one))
    && one.instanceIds.some(id => instances.some(instance => instance.instanceId === id && !instance.readOnly)));
  const row = eligible?.find(one => one.key === selected) ?? eligible?.[0];
  if (!updates || !row) return null;
  const dismiss = () => {
    dismissNotice(undefined, noticeOf(row));
    setDismissed(current => new Set(current).add(noticeOf(row)));
    setSelected(undefined);
  };
  return <NoticeCard titleId="cli-update-title" notice="cli-update" corner="top-end" icon={Download}
    title={t("cliUpdateNotice.title", { name: row.name })} onDismiss={dismiss} dismissLabel={t("notice.notNow")}>
    <p className="mb-3 mt-1 text-[13px] text-ink-secondary">{t("cliUpdateNotice.body")}</p>
    <CliUpdateLine key={row.key} row={row} start={() => { setSelected(row.key); updates.start(row.key); }} />
  </NoticeCard>;
}

export function CliUpdateCorner() {
  return <CliUpdatesProvider><CliUpdateNotice /></CliUpdatesProvider>;
}
