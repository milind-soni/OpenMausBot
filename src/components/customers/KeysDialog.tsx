import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Check, Copy, Download } from "lucide-react";
import { useCopyFeedback } from "@/lib/copy-text";
import { downloadKeys, withPlainNames } from "@/lib/customers";
import { t } from "@/lib/i18n";
import type { CustomerChanged } from "../../../shared/customers";
import { platformKeysText, type PlatformKeys } from "../../../shared/platform-keys";
import { SettingsDialog } from "../settings/SettingsDialog";

/** One bot's keys: the same text the command line writes to its file, to download or copy. */
function KeysFile({ keys, name, onSaved }: { keys: PlatformKeys; name: string | null; onSaved: (botId: string) => void }) {
  const { botId } = keys, text = platformKeysText(keys);
  const { state, copy } = useCopyFeedback(text);
  const [downloaded, setDownloaded] = useState(false);
  useEffect(() => { if (state === "copied") onSaved(botId); }, [state, onSaved, botId]);
  return (
    <div data-customer-keys={botId} className="flex flex-col gap-2">
      {name && <div className="text-[13px] font-medium leading-[18px] text-ink">{name}</div>}
      <pre className="max-h-60 select-text overflow-y-auto whitespace-pre-wrap break-all rounded-lg bg-ink/[0.05] px-3 py-2 font-mono text-[12px] leading-4 text-ink">{text.trimEnd()}</pre>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" data-autofocus="" data-keys-download="" className="ui-button ui-button-primary ui-button-sm" onClick={() => { downloadKeys(keys); setDownloaded(true); onSaved(botId); }}>
          {downloaded ? <Check size={14} aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}{t(downloaded ? "customers.keys.downloaded" : "customers.keys.download")}
        </button>
        <button type="button" data-keys-copy="" className="ui-button ui-button-sm" onClick={copy}>
          {state === "copied" ? <Check size={14} aria-hidden="true" className="text-success" /> : <Copy size={14} aria-hidden="true" />}
          {t(state === "copied" ? "botApi.copied" : state === "failed" ? "common.copyFailed" : "common.copy")}
        </button>
      </div>
    </div>
  );
}

/** New keys, shown this once. While one of them was neither downloaded nor copied, only the button that says so closes them. */
function KeysDialog({ customer, keys, nameOf, onClose }: { customer: string; keys: readonly PlatformKeys[]; nameOf: (botId: string) => string; onClose: () => void }) {
  const [saved, setSaved] = useState<ReadonlySet<string>>(new Set());
  const [leaving, setLeaving] = useState(false);
  const all = keys.every((one) => saved.has(one.botId));
  const save = useCallback((botId: string) => { setLeaving(false); setSaved((now) => new Set(now).add(botId)); }, []);
  const close = () => { if (all) onClose(); else setLeaving(true); };
  useEffect(() => {
    // Only a browser asks: the desktop app's window would not close, and the app not quit, without a word.
    if (all || window.ogb) return;
    const stay = (event: BeforeUnloadEvent) => { event.preventDefault(); setLeaving(true); };
    window.addEventListener("beforeunload", stay);
    return () => window.removeEventListener("beforeunload", stay);
  }, [all]);
  return (
    <SettingsDialog title={t("customers.keys.title", { customer })} returnTo="[data-settings-sub-back], [data-settings-back]" onClose={close} footer={<>
      {leaving && !all && <button type="button" data-keys-close-anyway="" className="ui-button" onClick={onClose}>{t("customers.keys.closeAnyway")}</button>}
      <button type="button" data-keys-done="" className="ui-button" onClick={close}>{t("common.done")}</button>
    </>}>
      <p role={leaving && !all ? "alert" : undefined} data-keys-once="" className={leaving && !all ? "text-[13px] leading-[18px] text-warning" : "text-[13px] leading-[18px] text-ink-secondary"}>
        {t(leaving && !all ? "customers.keys.unsaved" : "customers.keys.once")}
      </p>
      {keys.map((one) => <KeysFile key={one.botId} keys={one} name={keys.length > 1 ? nameOf(one.botId) : null} onSaved={save} />)}
    </SettingsDialog>
  );
}

/** Shows the new keys in an answer, if it has any. They get a React root of their own: whatever happens to the page that
 * asked for them, and to the app behind it, they stay until the person closes them. */
export function showNewKeys(customer: string, { keys, view }: CustomerChanged): void {
  if (!keys.length) return;
  const named = withPlainNames(view);
  const bots = named.shown ? named.customers.flatMap((one) => one.bots) : [];
  const root = createRoot(document.createElement("div"));
  root.render(<KeysDialog customer={customer} keys={keys} nameOf={(botId) => bots.find((bot) => bot.botId === botId)?.name ?? botId} onClose={() => root.unmount()} />);
}
