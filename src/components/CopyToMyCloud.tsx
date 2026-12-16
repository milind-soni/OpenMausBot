// Copy my bots to My Cloud, in the desktop app, on this computer's page only: the offer that asks once ("Not now" is
// kept for good), the line that says how the copy goes and what is left to do after it, and the button in Settings.
// Main runs the copy (electron/cloud-copy.mjs); nothing on this computer changes.
import { useEffect, useState } from "react";
import { Cloud, Copy, Loader2 } from "lucide-react";
import type { CloudCopyBridge, CloudCopyPreview, CloudCopyState, CloudCopyView } from "../../shared/cloud-copy";
import { copyLine, copyPreviewLine, copyResultLines } from "@/lib/cloud-copy";
import { ipcErrorText } from "@/lib/cloud-send";
import { activeLocale, t } from "@/lib/i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const failedText = (cause: unknown) => ipcErrorText(cause) ?? t("cloudCopy.offer.failed");

/** What a copy carries and leaves, before the person says yes. `asked`: main's own offer, whose "Not now" is kept. */
export function CopyOffer({ bridge, asked, onClose }: { bridge: CloudCopyBridge; asked: boolean; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<CloudCopyPreview | null>(null);
  useEffect(() => {
    let alive = true;
    void bridge.copyPreview?.().then((next) => { if (alive) setPreview(next); }).catch(() => {});
    return () => { alive = false; };
  }, [bridge]);
  const counts = copyPreviewLine(preview);
  const copy = () => {
    if (!bridge.copyStart) return;
    setBusy(true);
    setError(null);
    void bridge.copyStart().then(onClose, (cause: unknown) => setError(failedText(cause))).finally(() => setBusy(false));
  };
  const no = () => {
    if (asked) void bridge.copyDecline?.().catch(() => {});
    onClose();
  };
  return <ConfirmDialog open tone="neutral" icon={<Cloud size={18} />} title={t("cloudCopy.offer.title")}
    body={<span className="flex flex-col gap-2" data-copy-offer={asked ? "asked" : "settings"}>
      <span>{t("cloudCopy.offer.line")}</span>
      {counts && <span data-copy-preview="">{counts}</span>}
      <span>{t("cloudCopy.offer.automations")}</span>
      <span>{t("cloudCopy.offer.signIns")}</span>
      {asked && <span className="text-ink-tertiary">{t("cloudCopy.offer.later")}</span>}
      {error && <span role="alert" className="text-danger">{error}</span>}
    </span>}
    confirmLabel={t("cloudCopy.offer.copy")} cancelLabel={asked ? t("notice.notNow") : undefined} pending={busy} onCancel={no} onConfirm={copy} />;
}

/** How the copy goes, over this computer's page: on its way, stopped (Try again), or done with what is left to do. */
export function CopyLine({ copy, bridge }: { copy: CloudCopyView; bridge: CloudCopyBridge }) {
  const line = copyLine(copy);
  if (!line) return null;
  const link = "font-medium text-accent-text underline underline-offset-2 hover:text-ink";
  return <div role="status" data-cloud-send-strip={line.kind} data-copy-line={copy.phase} className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
    {line.kind === "sending" ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : <Copy size={14} aria-hidden="true" />}
    <span dir="auto" data-cloud-send-strip-line>{line.text}</span>
    {line.extra.map((extra) => <span key={extra} dir="auto" data-copy-line-extra="">{extra}</span>)}
    {line.kind === "done" && bridge.openMyCloud && <button type="button" className={link} onClick={() => { void bridge.openMyCloud!().catch(() => {}); }}>{t("cloudSend.botMove.open")}</button>}
    {line.kind === "failed" && bridge.copyStart && <button type="button" className={link} onClick={() => { void bridge.copyStart!().catch(() => {}); }}>{t("cloudSend.strip.retry")}</button>}
    {line.kind !== "sending" && <button type="button" className="hover:text-ink" onClick={() => { void bridge.copySeen?.().catch(() => {}); }}>{t("cloudSend.strip.close")}</button>}
  </div>;
}

/** Settings → Import & export: the button, and the last copy's outcome with every automation that is on here by name. */
export function CloudCopySettings({ bridge }: { bridge: CloudCopyBridge | undefined }) {
  const read = bridge?.copyState;
  const [state, setState] = useState<CloudCopyState | null>(null);
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!bridge || !read) return;
    let alive = true;
    const look = () => { void read().then((next) => { if (alive) setState(next); }).catch(() => {}); };
    look();
    const unsubscribe = bridge.onNotice(look);
    return () => { alive = false; unsubscribe(); };
  }, [bridge, read]);
  if (!bridge || !state || (!state.available && !state.running && !state.last && !state.held)) return null;
  const last = state.last;
  const when = last ? new Intl.DateTimeFormat(activeLocale(), { dateStyle: "medium", timeStyle: "short" }).format(last.at) : "";
  return <SettingsGroup label={t("cloudCopy.settings.group")} block="copy">
    <SettingsRows>
      <div data-cloud-copy={state.running ? "copying" : last ? (last.ok ? "done" : "failed") : "idle"} className="contents">
        <SettingRow title={t("cloudCopy.settings.title")} subtitle={t("cloudCopy.settings.line")}
          message={<>
            {state.running && <span role="status" className="block">{t("cloudCopy.line.copying")}</span>}
            {state.held && <span role="status" className="block" data-cloud-copy-held="">{t("cloudCopy.settings.held", { setting: t("cloudAccount.keepHere.title") })}</span>}
            {!state.running && last?.ok && <span role="status" className="block" data-cloud-copy-last="">{t("cloudCopy.settings.last", { date: when })}</span>}
            {!state.running && last?.ok && copyResultLines(last).map((line) => <span key={line} className="block" dir="auto" data-cloud-copy-result="">{line}</span>)}
            {!state.running && last && !last.ok && <span role="alert" className="block text-danger">{last.error ? t("cloudCopy.line.failed", { error: last.error }) : t("cloudCopy.line.failedPlain")}</span>}
          </>}>
          {/* Off only with a reason beside it (copying, or held with its sentence); with none, the row keeps the last outcome and no button. */}
          {(state.available || state.running || state.held) && <button type="button" className="ui-button" data-cloud-copy-start="" disabled={!state.available || state.running} onClick={() => setAsking(true)}>{t("cloudCopy.settings.button")}</button>}
        </SettingRow>
      </div>
    </SettingsRows>
    {asking && <CopyOffer bridge={bridge} asked={false} onClose={() => setAsking(false)} />}
  </SettingsGroup>;
}
