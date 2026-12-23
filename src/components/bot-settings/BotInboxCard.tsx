import { useEffect, useState } from "react";
import { Copy } from "lucide-react";

import { cn } from "@/lib/cn";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { api, type Bot } from "@/state/store";
import { BOT_INBOX_KEY_PLACEHOLDER, botInboxCurl } from "../../../shared/bot-inbox";
import { Switch } from "../SettingsPrimitives";

export type BotInboxEntryStatus = "unread" | "read" | "replied" | "done";

export interface BotInboxEntryView {
  id: string;
  sender: string;
  text: string;
  at: number;
  status: BotInboxEntryStatus;
  reply?: { text: string; at: number; by: "bot" | "owner" };
}

export interface BotInboxView {
  enabled: boolean;
  address: string;
  url: string;
  allowSenders: string[];
  notify: boolean;
  automationId?: string;
  canManage: boolean;
  unread: number;
  entries: BotInboxEntryView[];
  key?: string;
}

const buttonCls = "rounded-lg bg-control px-3 py-1.5 text-[13px] text-ink hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50";
const inputCls = "mt-1 w-full rounded-lg border border-hairline bg-card px-2 py-1.5 text-[13px] text-ink disabled:opacity-50";

function statusWord(status: BotInboxEntryStatus): string {
  return status === "unread" ? t("botInbox.status.unread")
    : status === "read" ? t("botInbox.status.read")
      : status === "replied" ? t("botInbox.status.replied")
        : t("botInbox.status.done");
}

export function BotInboxCard(props: { bot: Bot; className?: string }) {
  const { bot, className } = props;
  const [view, setView] = useState<BotInboxView | null>(null);
  const [freshKey, setFreshKey] = useState<string | null>(null);
  const [confirmingNewKey, setConfirmingNewKey] = useState(false);
  const [senders, setSenders] = useState("");
  const [automation, setAutomation] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const path = `/api/bots/${bot.id}/bot-inbox`;

  const applyView = (next: BotInboxView) => {
    setView(next);
    setSenders(next.allowSenders.join(", "));
    setAutomation(next.automationId ?? "");
  };

  useEffect(() => {
    let cancelled = false;
    setView(null);
    setFreshKey(null);
    setError(null);
    api<BotInboxView>(path).then((loaded) => { if (!cancelled) applyView(loaded); }).catch(() => { if (!cancelled) setError(t("botInbox.loadError")); });
    return () => { cancelled = true; };
  }, [path]);

  const change = async (request: () => Promise<BotInboxView>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setSaved(false);
    setConfirmingNewKey(false);
    try {
      const { key, ...next } = await request();
      applyView(next);
      setFreshKey(key ?? null);
      return true;
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : t("botInbox.error"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggle = () => change(() => api<BotInboxView>(path, { method: "POST", body: JSON.stringify({ enabled: !view?.enabled }) }));
  const newKey = () => change(() => api<BotInboxView>(`${path}/new-key`, { method: "POST" }));
  const toggleNotify = () => change(() => api<BotInboxView>(path, { method: "PATCH", body: JSON.stringify({ notify: !view?.notify }) }));
  const save = async () => {
    const ok = await change(() => api<BotInboxView>(path, {
      method: "PATCH",
      body: JSON.stringify({ allowSenders: senders.split(",").map((sender) => sender.trim()).filter(Boolean), automationId: automation.trim() || null }),
    }));
    if (ok) setSaved(true);
  };
  const copy = async () => {
    if (!view) return;
    const result = await copyText(botInboxCurl(view.url, freshKey ?? BOT_INBOX_KEY_PLACEHOLDER));
    setCopied(result === "copied" ? "copied" : "failed");
    window.setTimeout(() => setCopied(null), 1500);
  };
  const canManage = view?.canManage ?? false;
  const curl = view ? botInboxCurl(view.url, freshKey ?? BOT_INBOX_KEY_PLACEHOLDER) : "";

  return (
    <div className={cn("rounded-xl bg-card p-4", className)} data-testid="bot-inbox">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[15px] font-medium text-ink">{t("botInbox.title")}</div>
          <div className="mt-0.5 text-[14px] text-ink">{t("botInbox.switch")}</div>
          <div className="mt-0.5 text-[13px] text-ink-secondary">{!canManage && view ? t("botInbox.notAllowed", { name: bot.name }) : t("botInbox.hint", { name: bot.name })}</div>
        </div>
        <Switch
          aria-label={t("botInbox.switch")}
          checked={view?.enabled === true}
          disabled={!view || !canManage || busy}
          onClick={() => void toggle()}
          data-testid="bot-inbox-switch"
        />
      </div>
      {view?.enabled && canManage && (
        <div className="mt-3 flex flex-col gap-2">
          <div className="rounded-lg bg-inset px-3 py-2">
            <div className="text-[12px] text-ink-secondary">{t("botInbox.address")}</div>
            <div className="font-mono text-[13px] text-ink" data-testid="bot-inbox-address">{view.address}</div>
            <div className="mt-1 text-[12px] text-ink-secondary">{t("botInbox.addressHint")}</div>
          </div>
          <div className="text-[12px] text-ink-secondary">{t("botInbox.endpoint")}</div>
          <pre data-testid="bot-inbox-curl" className="whitespace-pre-wrap break-all rounded-lg bg-inset px-3 py-2 font-mono text-[12px] leading-[1.5] text-ink">{curl}</pre>
          <div className="flex justify-end">
            <button type="button" onClick={() => void copy()} className={cn(buttonCls, "inline-flex items-center gap-1.5")} data-testid="bot-inbox-copy">
              <Copy size={13} aria-hidden="true" />
              {copied === "copied" ? t("botInbox.copied") : copied === "failed" ? t("botInbox.copyFailed") : t("botInbox.copy")}
            </button>
          </div>
          <div className={cn("text-[12px]", freshKey ? "text-warning" : "text-ink-secondary")} data-testid="bot-inbox-key-note">
            {freshKey ? t("botInbox.keyOnce") : t("botInbox.keyHidden")}
          </div>
          {canManage && view.enabled && (
            confirmingNewKey ? (
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-secondary">
                <span>{t("botInbox.newKeyConfirm")}</span>
                <button type="button" onClick={() => void newKey()} disabled={busy} className={buttonCls} data-testid="bot-inbox-replace">{t("botInbox.replace")}</button>
                <button type="button" onClick={() => setConfirmingNewKey(false)} className={buttonCls}>{t("common.cancel")}</button>
              </div>
            ) : (
              <div className="flex justify-end">
                <button type="button" onClick={() => setConfirmingNewKey(true)} disabled={busy} className={buttonCls} data-testid="bot-inbox-new-key">{t("botInbox.newKey")}</button>
              </div>
            )
          )}
          {canManage && (
            <div className="flex flex-col gap-2 rounded-lg bg-inset px-3 py-2">
              <label className="text-[13px] text-ink">
                {t("botInbox.senders")}
                <input
                  value={senders}
                  onChange={(event) => { setSenders(event.target.value); setSaved(false); }}
                  disabled={busy}
                  placeholder="advisor, ops"
                  className={inputCls}
                  data-testid="bot-inbox-senders"
                />
              </label>
              <div className="text-[12px] text-ink-secondary">{t("botInbox.sendersHint")}</div>
              <div className="flex items-start justify-between gap-4">
                <div className="text-[13px] text-ink">{t("botInbox.notify")}</div>
                <Switch
                  aria-label={t("botInbox.notify")}
                  checked={view.notify}
                  disabled={busy}
                  onClick={() => void toggleNotify()}
                  data-testid="bot-inbox-notify"
                />
              </div>
              <label className="text-[13px] text-ink">
                {t("botInbox.automation")}
                <input
                  value={automation}
                  onChange={(event) => { setAutomation(event.target.value); setSaved(false); }}
                  disabled={busy}
                  placeholder="automation id"
                  className={inputCls}
                  data-testid="bot-inbox-automation"
                />
              </label>
              <div className="text-[12px] text-ink-secondary">{t("botInbox.automationHint")}</div>
              <div className="flex items-center justify-end gap-2">
                {saved && <span className="text-[12px] text-ink-secondary" data-testid="bot-inbox-saved">{t("botInbox.saved")}</span>}
                <button type="button" onClick={() => void save()} disabled={busy} className={buttonCls} data-testid="bot-inbox-save">{t("botInbox.save")}</button>
              </div>
            </div>
          )}
        </div>
      )}
      {view && canManage && view.entries.length > 0 && (
        <div className="mt-3" data-testid="bot-inbox-entries">
          <div className="flex items-center justify-between text-[12px] text-ink-secondary">
            <span>{t("botInbox.entries")}</span>
            <span>{t("botInbox.unread", { count: view.unread })}</span>
          </div>
          <ul className="mt-1.5 flex flex-col gap-1">
            {view.entries.slice(0, 8).map((entry) => (
              <li key={entry.id} className="rounded-lg bg-inset px-3 py-2 text-[12px]" data-testid="bot-inbox-entry">
                <div className="flex justify-between gap-2 text-ink-secondary">
                  <span>{entry.sender}</span>
                  <span>{statusWord(entry.status)}</span>
                </div>
                <div className="mt-0.5 whitespace-pre-wrap break-words text-ink">{entry.text}</div>
                {entry.reply && <div className="mt-1 text-ink-secondary">{t("botInbox.reply")}: {entry.reply.text}</div>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <div className="mt-2 text-[12px] text-danger">{error}</div>}
    </div>
  );
}
