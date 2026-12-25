import { useEffect, useRef, useState } from "react";
import { Check, ExternalLink, Loader2 } from "lucide-react";
import { api, openThread } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useShowThreads } from "@/lib/thread-preferences";
import { ApiError } from "@/state/api";
import { useCopyFeedback } from "@/lib/copy-text";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { TelegramIssue, TelegramStatus } from "../../shared/telegram";
import { EMAIL_FIELD, EMAIL_PILL } from "./EmailMailbox";
import { Select } from "./Select";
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
  const [read, setRead] = useState(false);
  const version = useRef(0);
  const expiry = status?.expiresAt ?? status?.groupExpiresAt;
  useEffect(() => {
    if (!enabled) return;
    const asked = ++version.current;
    void api<TelegramStatus>(path, { background: true }).then(next => {
      if (asked === version.current && next?.state) setStatus(next);
    }).catch(error => {
      if (asked === version.current && error instanceof ApiError && error.status === 403) setStatus(undefined);
    }).finally(() => { if (asked === version.current) setRead(true); });
    return () => { version.current++; };
  }, [enabled, refresh]);
  useEffect(() => {
    if (!expiry) return;
    const timer = setTimeout(() => {
      const read = ++version.current;
      void api<TelegramStatus>(path, { background: true }).then(next => {
        if (read === version.current) setStatus(next);
      }).catch(() => {});
    }, Math.max(0, expiry - Date.now() + 100));
    return () => clearTimeout(timer);
  }, [expiry]);
  return {
    /** Whether the server has said how it stands, or could not. */
    known: read || status !== undefined,
    status: enabled && status?.state !== "unavailable" ? status : undefined,
    update(next: TelegramStatus) { version.current++; setStatus(next); },
  };
}

export function TelegramConnection({ status, update, openUrl, onClose }: {
  /** Shows only the steps and the controls, under a row that says this is Telegram and was opened to connect it. */
  onClose?: () => void;
  status: TelegramStatus;
  update(next: TelegramStatus): void;
  openUrl(url: string): Promise<void>;
}) {
  const store = useStoreRef(), bare = onClose !== undefined;
  const showThreads = useShowThreads();
  const [editing, setEditing] = useState(bare && status.state === "off");
  const [value, setValue] = useState("");
  const [error, setError] = useState<LocaleKey>();
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState("");
  const [confirm, setConfirm] = useState(false);
  const { state: copied, copy } = useCopyFeedback(status.groupCommand ?? "");
  const choices = status.groupBots ?? [];
  const botId = choices.find(bot => bot.id === chosen)?.id ?? choices[0]?.id;
  const pairing = status.state === "pairing";
  const connected = status.state === "connected";
  useEffect(() => { setValue(""); setError(undefined); }, [status.state]);
  const setup = pairing || (editing && !connected);
  const issue = error ?? (!editing && status.issue && errors[status.issue]);
  const canSubmit = !busy && (pairing ? /^\d{6}$/.test(value) : !!value.trim());
  const open = (url: string) => void openUrl(url).catch(() => setError("connectors.popupBlockedContinue"));
  async function act(action: "connect" | "pair" | "test" | "disconnect" | "join" | "group" | "cancelGroup" | "removeGroup" | "refresh" | "removeBot", key?: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setSent(false);
    setConfirm(false);
    const body = action === "connect" ? { action, token: value.trim() } : action === "pair" ? { action, code: value } : action === "group" ? { action, botId } : { action, key };
    setValue("");
    try {
      update(await api<TelegramStatus>(path, action === "refresh" ? {} : action === "disconnect" ? { method: "DELETE" } : { method: "POST", body: JSON.stringify(body) }));
      setSent(action === "test");
      setEditing(false);
    } catch (cause) {
      const reason = cause instanceof ApiError ? cause.body?.error : undefined;
      if (reason === "expired") {
        const next = await api<TelegramStatus>(path).catch(() => undefined);
        if (next) update({ ...next, issue: "expired" });
        else setError("telegram.network");
      }
      else setError(typeof reason === "string" && Object.hasOwn(errors, reason) ? errors[reason as TelegramIssue] : "telegram.network");
    } finally { setBusy(false); }
  }
  const inset = bare ? "" : "sm:ms-[52px]";
  return (
    <div data-native-card="telegram" className={cn("col-span-full min-w-0 rounded-xl text-[13px] leading-5 text-ink-secondary", !bare && "px-2 py-2")}>
      {bare && status.state === "join" && <button type="button" className={primary} disabled={busy} onClick={() => void act("join")}>{t("connectors.action.connect")}</button>}
      {!bare && <div className="flex items-center gap-3">
        <ServiceIcon card={{ slug: "telegram", label: "Telegram", domain: "telegram.org", logo: null }} className="size-10 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2">
            <span className="text-[14px] font-medium text-ink">Telegram</span>
            {connected && !issue && <span className="inline-flex items-center gap-1 text-[12px] text-success"><Check size={13} />{t("apps.connected")}</span>}
            {busy && <Loader2 size={14} className="animate-spin" />}
          </div>
          <p className="break-words">{connected ? t("telegram.linked", { user: status.account!, bot: status.username! }) : t("telegram.description")}</p>
        </div>
        {!setup && !connected && <button type="button" className={EMAIL_PILL} disabled={busy} onClick={() => status.state === "join" ? void act("join") : setEditing(true)}>{t("connectors.action.connect")}</button>}
      </div>}
      {setup && (
        <form className={cn("flex max-w-xl flex-col gap-3", bare ? "mt-1" : "mt-3 rounded-xl bg-control/50 p-4", inset)} onSubmit={event => {
          event.preventDefault();
          if (canSubmit) void act(pairing ? "pair" : "connect");
        }}>
          <div>
            <h4 className="font-medium text-ink">{t(pairing ? status.team ? "telegram.teamVerify" : "telegram.verify" : "telegram.create")}</h4>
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
          <p>{t(status.team ? "telegram.teamTrust" : "telegram.trust")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={primary} disabled={!canSubmit}>{t(pairing ? "telegram.finish" : "telegram.continue")}</button>
            <button type="button" className={ghost} disabled={busy} onClick={() => {
              if (pairing) void act("disconnect");
              else { setEditing(false); setValue(""); setError(undefined); onClose?.(); }
            }}>{t("common.cancel")}</button>
          </div>
        </form>
      )}
      {connected && (
        <div className={cn("mt-2 flex flex-wrap items-center gap-2", inset)}>
          <button type="button" className={EMAIL_PILL} onClick={() => open("https://t.me/" + status.username)}>{t("telegram.open")}<ExternalLink size={13} /></button>
          {status.botId && status.threadId && <button type="button" className={ghost} onClick={() => {
            store.dispatch({ type: "togglePlugins", open: false });
            openThread(store.dispatch, { botId: status.botId!, threadId: status.threadId! }, store.state(), showThreads);
          }}>{t("telegram.conversation")}</button>}
          <button type="button" className={ghost} disabled={busy} onClick={() => void act("test")}>{t("telegram.test")}</button>
          <button type="button" className={ghost} disabled={busy} onClick={() => void act("disconnect")}>{t(status.team ? "telegram.unlink" : "connectors.disconnect")}</button>
          {sent && <span role="status" className="text-success">{t("telegram.sent")}</span>}
        </div>
      )}
      {connected && <div className={cn("mt-3 space-y-3", inset)}>
        <p>{t(status.canHear ? "telegram.hearing" : "telegram.noHearing")} {status.canSpeak && t(status.spoken ? "telegram.spoken" : "telegram.speak")}</p>
        {status.groupBots && <div className="rounded-xl bg-control/50 p-3">
          <h4 className="font-medium text-ink">{t("telegram.groups")}</h4>
          <p className="mt-1">{t(status.team ? "telegram.teamGroups" : "telegram.personalGroups")}</p>
          {(status.groups ?? []).map(group => (
            <div key={group.key} className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words font-medium text-ink">{group.title}{group.topic && " · " + t("telegram.topic", { id: group.topic })} · {choices.find(bot => bot.id === group.botId)?.name ?? t("telegram.unavailableBot")}</span>
              <button type="button" className={ghost} disabled={busy} onClick={() => void act("removeGroup", group.key)}>{t("telegram.removeGroup")}</button>
            </div>
          ))}
          {status.groupCommand ? (
            <div className="mt-3 space-y-2">
              <p>{t("telegram.groupSteps", { bot: status.username! })}</p>
              <code className="block select-all break-all rounded-lg bg-inset px-3 py-2 text-[12px] text-ink">{status.groupCommand}</code>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={EMAIL_PILL} onClick={copy}>{t(copied === "copied" ? "telegram.copied" : copied === "failed" ? "common.copyFailed" : "common.copy")}</button>
                <button type="button" className={ghost} disabled={busy} onClick={() => void act("refresh")}>{t("telegram.refresh")}</button>
                <button type="button" className={ghost} disabled={busy} onClick={() => void act("cancelGroup")}>{t("common.cancel")}</button>
              </div>
            </div>
          ) : botId ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {status.team && <Select size="sm" className="w-full max-w-xs" disabled={busy} aria-label={t("telegram.groupBot")} value={botId} onChange={event => setChosen(event.target.value)}>
                {choices.map(bot => <option value={bot.id} key={bot.id}>{bot.name}</option>)}
              </Select>}
              <button type="button" className={EMAIL_PILL} disabled={busy} onClick={() => void act("group")}>{t("telegram.addGroup")}</button>
            </div>
          ) : <p className="mt-2">{t("telegram.needShared")}</p>}
        </div>}
      </div>}
      {status.manager && (connected || status.state === "join") && <div className={cn("mt-3 flex flex-wrap items-center gap-2", inset)}>
        {confirm && <p>{t("telegram.removeWarning")}</p>}
        <button type="button" className={ghost} disabled={busy} onClick={() => confirm ? void act("removeBot") : setConfirm(true)}>{t("telegram.removeBot")}</button>
        {confirm && <button type="button" className={ghost} onClick={() => setConfirm(false)}>{t("common.cancel")}</button>}
      </div>}
      {issue && <p role="alert" className={cn("mt-2 text-danger", inset)}>{t(issue)}</p>}
    </div>
  );
}
