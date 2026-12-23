import { useEffect, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { SettingRow } from "./SettingsPrimitives";
import { Select } from "./Select";

interface Usage { usedBytes: number; maxBytes: number; defaultBytes?: number; chosenBytes?: number; setByEnv?: boolean }
interface Cleared extends Usage { removed: number; freedBytes: number; failed: number }

const GB = 1024 * 1024 * 1024;

/** Sizes offered for the store's ceiling; a size set in config.json that is not one of these is added to the list. */
const LIMITS = [1, 2, 4, 8, 16, 32, 64].map((gb) => gb * GB);

/** Whole GB from 1 GB on, whole MB below, or KB below one MB so a small store or a small clear never reads as "0 MB". */
const size = (bytes: number) => {
  if (bytes >= GB) return `${Number((bytes / GB).toFixed(1))} GB`;
  return bytes === 0 || bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.ceil(bytes / 1024)} KB`;
};

/** Settings → Data → Storage: how full the attachments store is, and a clear for when it is. Absent where the server has none
 * (a Team Cloud, or a session that is not the owner's). */
export function AttachmentStorageSettings() {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [result, setResult] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const [savingLimit, setSavingLimit] = useState(false);
  const [limitFailed, setLimitFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api("/api/attachment-storage").then((body) => { if (live) setUsage(body as Usage); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (!usage) return null;

  const clear = async () => {
    setClearing(true);
    setResult(null);
    try {
      const body = await api("/api/attachment-storage", { method: "POST" }) as Cleared;
      setUsage(body);
      const cleared = t("settings.attachments.cleared", { count: body.removed, freed: size(body.freedBytes) });
      setResult(body.failed > 0
        ? { kind: "error", message: `${cleared} ${t("settings.attachments.failed", { count: body.failed })}` }
        : { kind: "success", message: cleared });
    } catch (error) {
      setResult({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setClearing(false);
      setConfirming(false);
    }
  };

  const chooseLimit = async (value: string) => {
    const maxBytes = value === "default" ? null : Number(value);
    if (maxBytes !== null && !Number.isSafeInteger(maxBytes)) return;
    setSavingLimit(true);
    setLimitFailed(false);
    try {
      await api("/api/config", { method: "PUT", body: JSON.stringify({ attachmentsMaxBytes: maxBytes }) });
      setUsage({ ...usage, chosenBytes: maxBytes ?? undefined, maxBytes: maxBytes ?? usage.defaultBytes ?? usage.maxBytes });
      const refreshed = await api("/api/attachment-storage").catch(() => null);
      if (refreshed) setUsage(refreshed as Usage);
    } catch {
      setLimitFailed(true);
    } finally {
      setSavingLimit(false);
    }
  };

  const chosen = usage.setByEnv ? usage.maxBytes : usage.chosenBytes;
  const limits = chosen !== undefined && !LIMITS.includes(chosen) ? [...LIMITS, chosen].sort((a, b) => a - b) : LIMITS;

  return (<>
    <SettingRow
      title={t("settings.attachments.title")}
      subtitle={<>
        <span data-attachments-used className="block">{t("settings.attachments.used", { used: size(usage.usedBytes), max: size(usage.maxBytes) })}</span>
        {confirming && <span className="block">{t("settings.attachments.confirmText")}</span>}
      </>}
      message={result && <p role={result.kind === "error" ? "alert" : "status"} className={cn(result.kind === "error" ? "text-danger" : "text-success")}>
        {result.message}
      </p>}
    >
      <div className="flex flex-wrap gap-2">
        {confirming ? <>
          <button type="button" onClick={() => setConfirming(false)} disabled={clearing} className="ui-button">{t("settings.attachments.cancel")}</button>
          <button type="button" onClick={() => void clear()} disabled={clearing} className="ui-button !bg-danger !text-danger-ink">
            {clearing ? t("settings.attachments.clearing") : t("settings.attachments.confirm")}
          </button>
        </> : <button type="button" disabled={savingLimit} title={t("settings.attachments.help")} onClick={() => { setResult(null); setConfirming(true); }} className="ui-button">{t("settings.attachments.clear")}</button>}
      </div>
    </SettingRow>
    <SettingRow
      title={t("settings.attachments.limitTitle")}
      subtitle={usage.setByEnv ? t("settings.attachments.limitSetByEnv", { max: size(usage.maxBytes) }) : t("settings.attachments.limitHelp")}
      message={limitFailed && <p role="alert" className="text-danger">{t("settings.attachments.limitFailed")}</p>}
    >
      <Select size="sm" className="w-full max-w-[240px]" data-attachments-limit value={chosen === undefined ? "default" : String(chosen)}
        disabled={usage.setByEnv === true || savingLimit || clearing || confirming} aria-label={t("settings.attachments.limitTitle")}
        onChange={(event) => void chooseLimit(event.target.value)}>
        <option value="default">{t("settings.attachments.limitDefault", { max: size(usage.defaultBytes ?? usage.maxBytes) })}</option>
        {limits.map((bytes) => <option key={bytes} value={bytes}>{size(bytes)}</option>)}
      </Select>
    </SettingRow>
  </>);
}
