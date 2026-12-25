import { useEffect, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { useCopyFeedback } from "@/lib/copy-text";
import { downloadKeys } from "@/lib/customers";
import { t } from "@/lib/i18n";
import { platformKeysText, type PlatformKeys } from "../../../shared/platform-keys";
import { SettingsDialog } from "../settings/SettingsDialog";

/** One bot's keys: the same text the command line writes to its file, to download or copy. */
function KeysFile({ keys, name, onSaved }: { keys: PlatformKeys; name: string | null; onSaved: () => void }) {
  const text = platformKeysText(keys);
  const { state, copy } = useCopyFeedback(text);
  const [downloaded, setDownloaded] = useState(false);
  useEffect(() => { if (state === "copied") onSaved(); }, [state, onSaved]);
  return (
    <div data-customer-keys={keys.botId} className="flex flex-col gap-2">
      {name && <div className="text-[13px] font-medium leading-[18px] text-ink">{name}</div>}
      <pre className="max-h-60 select-text overflow-y-auto whitespace-pre-wrap break-all rounded-lg bg-ink/[0.05] px-3 py-2 font-mono text-[12px] leading-4 text-ink">{text.trimEnd()}</pre>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" data-autofocus="" data-keys-download="" className="ui-button ui-button-primary ui-button-sm" onClick={() => { downloadKeys(keys); setDownloaded(true); onSaved(); }}>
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

/** New keys, shown this once. Closing before every one was downloaded or copied says so first. */
export function KeysDialog({ customer, keys, nameOf, onClose }: { customer: string; keys: readonly PlatformKeys[]; nameOf: (botId: string) => string; onClose: () => void }) {
  const [saved, setSaved] = useState<ReadonlySet<string>>(new Set());
  const [leaving, setLeaving] = useState(false);
  const all = keys.every((one) => saved.has(one.botId));
  const close = () => { if (all || leaving) onClose(); else setLeaving(true); };
  return (
    <SettingsDialog title={t("customers.keys.title", { customer })} onClose={close}
      footer={<button type="button" data-keys-done="" className="ui-button" onClick={close}>{t(!all && leaving ? "customers.keys.closeAnyway" : "common.done")}</button>}>
      <p role={leaving && !all ? "alert" : undefined} data-keys-once="" className={leaving && !all ? "text-[13px] leading-[18px] text-warning" : "text-[13px] leading-[18px] text-ink-secondary"}>
        {t(leaving && !all ? "customers.keys.unsaved" : "customers.keys.once")}
      </p>
      {keys.map((one) => <KeysFile key={one.botId} keys={one} name={keys.length > 1 ? nameOf(one.botId) : null} onSaved={() => { setLeaving(false); setSaved((now) => now.has(one.botId) ? now : new Set(now).add(one.botId)); }} />)}
    </SettingsDialog>
  );
}
