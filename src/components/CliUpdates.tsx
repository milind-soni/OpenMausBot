import { useContext, useState } from "react";
import { Check, Download, Loader2 } from "lucide-react";
import type { CliUpdateRow } from "../../shared/cli-update";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { dismissNotice, noticeSeen } from "@/lib/notices";
import { useStoreSelector } from "@/state/store-select";
import { CommandRow, EngineUpdateNotice } from "./EngineSetup";
import { NoticeCard } from "./NoticeCard";
import { CliUpdatesContext, CliUpdatesProvider } from "./CliUpdateState";

export { CliUpdatesProvider, CLI_UPDATED_SHOWN_MS, CLI_UPDATE_POLL_MS, CLI_UPDATE_REREAD_MS } from "./CliUpdateState";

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
