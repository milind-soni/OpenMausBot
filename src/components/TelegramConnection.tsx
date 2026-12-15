import { useEffect, useRef, useState } from "react";
import { Check, ExternalLink, Loader2 } from "lucide-react";
import { api, openThread } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useShowThreads } from "@/lib/thread-preferences";
import { ApiError } from "@/state/api";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { TelegramIssue, TelegramStatus } from "../../shared/telegram";
import { EMAIL_FIELD, EMAIL_PILL } from "./EmailMailbox";
import { ServiceIcon } from "./ServiceIcon";

const errors: Record<TelegramIssue, LocaleKey> = {
  token: "telegram.tokenError", webhook: "telegram.webhook", network: "telegram.network",
  conflict: "telegram.conflict", blocked: "telegram.blocked", delivery: "telegram.delivery",
  code: "telegram.codeError", expired: "telegram.expired", storage: "telegram.storage", unavailable: "telegram.unavailable",
};
const path = "/api/telegram";
const primary = "ui-button ui-button-sm ui-button-primary";
const ghost = "ui-button ui-button-sm ui-button-ghost";

export function useTelegram(enabled: boolean, refresh: number) {
  const [status, setStatus] = useState<TelegramStatus>();
  const version = useRef(0);
  const expiry = status?.expiresAt;
  useEffect(() => {
    if (!enabled) return;
    const read = ++version.current;
    void api<TelegramStatus>(path, { background: true }).then(next => {
      if (read === version.current && next?.state) setStatus(next);
    }).catch(error => {
      if (read === version.current && error instanceof ApiError && error.status === 403) setStatus(undefined);
    });
    return () => { version.current++; };
  }, [enabled, refresh]);
  useEffect(() => {
    if (!expiry) return;
    const timer = setTimeout(() => setStatus(current => current?.expiresAt === expiry ? { state: "off", issue: "expired" } : current), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [expiry]);
  return {
    status: enabled && status?.state !== "unavailable" ? status : undefined,
    update(next: TelegramStatus) { version.current++; setStatus(next); },
  };
}

export function TelegramConnection({ status, update, openUrl }: {
  status: TelegramStatus;
  update(next: TelegramStatus): void;
  openUrl(url: string): Promise<void>;
}) {
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<LocaleKey>();
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const pairing = status.state === "pairing";
  const connected = status.state === "connected";
  useEffect(() => { setValue(""); setError(undefined); }, [status.state]);
  const setup = pairing || (editing && !connected);
  const issue = error ?? (!editing && status.issue && errors[status.issue]);
  const canSubmit = !busy && (pairing ? /^\d{6}$/.test(value) : !!value.trim());
  const open = (url: string) => void openUrl(url).catch(() => setError("connectors.popupBlockedContinue"));
  async function act(action: "connect" | "pair" | "test" | "disconnect") {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setSent(false);
    const body = action === "connect" ? { action, token: value.trim() } : action === "pair" ? { action, code: value } : { action };
    setValue("");
    try {
      update(await api<TelegramStatus>(path, action === "disconnect" ? { method: "DELETE" } : { method: "POST", body: JSON.stringify(body) }));
      setSent(action === "test");
      setEditing(false);
    } catch (cause) {
      const reason = cause instanceof ApiError ? cause.body?.error : undefined;
      if (reason === "expired") update({ state: "off", issue: "expired" });
      else setError(typeof reason === "string" && Object.hasOwn(errors, reason) ? errors[reason as TelegramIssue] : "telegram.network");
    } finally { setBusy(false); }
  }
  return (
    <div data-native-card="telegram" className="col-span-full min-w-0 rounded-xl px-2 py-2 text-[13px] leading-5 text-ink-secondary">
      <div className="flex items-center gap-3">
        <ServiceIcon card={{ slug: "telegram", label: "Telegram", domain: "telegram.org", logo: null }} className="size-10 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2">
            <span className="text-[14px] font-medium text-ink">Telegram</span>
            {connected && !issue && <span className="inline-flex items-center gap-1 text-[12px] text-success"><Check size={13} />{t("apps.connected")}</span>}
            {busy && <Loader2 size={14} className="animate-spin" />}
          </div>
          <p className="break-words">{connected ? t("telegram.linked", { user: status.account!, bot: status.username! }) : t("telegram.description")}</p>
        </div>
        {!setup && !connected && <button type="button" className={EMAIL_PILL} onClick={() => setEditing(true)}>{t("connectors.action.connect")}</button>}
      </div>
      {setup && (
        <form className="mt-3 flex max-w-xl flex-col gap-3 rounded-xl bg-control/50 p-4 sm:ms-[52px]" onSubmit={event => {
          event.preventDefault();
          if (canSubmit) void act(pairing ? "pair" : "connect");
        }}>
          <div>
            <h4 className="font-medium text-ink">{t(pairing ? "telegram.verify" : "telegram.create")}</h4>
            <p className="mt-1">{pairing ? t("telegram.instructions", { bot: status.username! }) : t("telegram.setup")}</p>
            <button type="button" className="mt-2 inline-flex items-center gap-1 font-medium text-accent-text hover:underline" onClick={() => open(pairing ? status.startUrl! : "https://t.me/BotFather")}>
              {t(pairing ? "telegram.open" : "telegram.botFather")}<ExternalLink size={13} />
            </button>
          </div>
          <label className="flex flex-col gap-1 font-medium text-ink">
            {t(pairing ? "telegram.code" : "telegram.token")}
            <input key={status.state} className={EMAIL_FIELD} disabled={busy} type={pairing ? "text" : "password"} spellCheck={false}
              inputMode={pairing ? "numeric" : "text"} autoComplete={pairing ? "one-time-code" : "off"} maxLength={pairing ? 6 : 100}
              value={value} onChange={event => setValue(event.target.value)} />
          </label>
          <p>{t("telegram.trust")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={primary} disabled={!canSubmit}>{t(pairing ? "telegram.finish" : "telegram.continue")}</button>
            <button type="button" className={ghost} disabled={busy} onClick={() => {
              if (pairing) void act("disconnect");
              else { setEditing(false); setValue(""); setError(undefined); }
            }}>{t("common.cancel")}</button>
          </div>
        </form>
      )}
      {connected && (
        <div className="mt-2 flex flex-wrap items-center gap-2 sm:ms-[52px]">
          <button type="button" className={EMAIL_PILL} onClick={() => open("https://t.me/" + status.username)}>{t("telegram.open")}<ExternalLink size={13} /></button>
          {status.botId && status.threadId && <button type="button" className={ghost} onClick={() => {
            store.dispatch({ type: "togglePlugins", open: false });
            openThread(store.dispatch, { botId: status.botId!, threadId: status.threadId! }, store.state(), showThreads);
          }}>{t("telegram.conversation")}</button>}
          <button type="button" className={ghost} disabled={busy} onClick={() => void act("test")}>{t("telegram.test")}</button>
          <button type="button" className={ghost} disabled={busy} onClick={() => void act("disconnect")}>{t("connectors.disconnect")}</button>
          {sent && <span role="status" className="text-success">{t("telegram.sent")}</span>}
        </div>
      )}
      {issue && <p role="alert" className="mt-2 text-danger sm:ms-[52px]">{t(issue)}</p>}
    </div>
  );
}
