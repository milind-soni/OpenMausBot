import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, Check, Loader2 } from "lucide-react";

import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { ICLOUD_APP_PASSWORD_URL, type ICloudCalendarConnectAnswer, type ICloudCalendarStatus } from "../../shared/icloud-calendar";
import { EMAIL_FIELD, EMAIL_LINK, EMAIL_PILL } from "./EmailMailbox";

/** The person's iCloud calendars, for bots to read and add events to: an Apple ID and an app-specific password, checked by listing the
 * calendars before anything is kept. The password never comes back from the server. */
export function ICloudCalendarCard({ refreshKey = 0, onConnection }: {
  refreshKey?: number;
  /** true once connected, false otherwise, null until the server has answered */
  onConnection?: (connected: boolean | null) => void;
}) {
  const [status, setStatus] = useState<ICloudCalendarStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [appleId, setAppleId] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Bumped by connect and disconnect, so a status read that started before one of them can't overwrite its answer.
  const changes = useRef(0);
  const reads = useRef(0);
  /** When the account the "Connected" line is about was connected. */
  const doneFor = useRef<string | null>(null);

  const load = useCallback(async () => {
    const seen = changes.current, read = ++reads.current;
    try {
      const next = await api("/api/icloud-calendar") as ICloudCalendarStatus;
      if (changes.current !== seen || reads.current !== read) return;
      if (next.state !== "connected" || next.account?.connectedAt !== doneFor.current) setDone(null);
      setStatus(next);
      setLoadFailed(false);
    } catch { if (changes.current === seen && reads.current === read) setLoadFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load, refreshKey]);
  useEffect(() => { onConnection?.(status ? status.state === "connected" : null); }, [status, onConnection]);

  const canConnect = !busy && appleId.trim() !== "" && password !== "";
  const connect = async () => {
    if (!canConnect) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const answer = await api("/api/icloud-calendar", { method: "POST", body: JSON.stringify({ appleId: appleId.trim(), password }) }) as ICloudCalendarConnectAnswer;
      if (!answer.ok) { setError(answer.error); return; }
      setPassword("");
      setOpen(false);
      setDone(t("icloudCalendar.connected", { count: answer.calendars.length }));
      doneFor.current = answer.account.connectedAt;
      changes.current += 1;
      setStatus({ state: "connected", account: answer.account });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setDone(null);
    setError(null);
    setBusy(true);
    try {
      const next = await api("/api/icloud-calendar", { method: "DELETE" }) as ICloudCalendarStatus;
      changes.current += 1;
      setStatus(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (status?.state === "unavailable") return null;
  const account = status?.state === "connected" ? status.account : undefined;
  const description = account?.appleId ?? t("icloudCalendar.description");

  return (
    <div data-app-tile="icloudcalendar" data-icloud-calendar-state={status?.state ?? "loading"} className="flex min-w-0 flex-col rounded-xl px-2 py-2 transition-colors hover:bg-raised/40">
      <div className="flex items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-[8px] bg-[#e5484d] text-white" aria-hidden="true"><CalendarDays size={20} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-ink">{t("icloudCalendar.title")}</span>
            {account && <Check size={13} strokeWidth={2.5} className="shrink-0 text-success" aria-label={t("apps.connected")} />}
          </div>
          <p className="truncate text-[13px] leading-[18px] text-ink-secondary" title={description}>{description}</p>
        </div>
        {status === null ? (
          loadFailed
            ? <button type="button" onClick={() => void load()} className={EMAIL_PILL}>{t("connectors.action.retry")}</button>
            : <button type="button" disabled className={EMAIL_PILL} aria-label={t("common.checking")}><Loader2 size={14} className="animate-spin" /></button>
        ) : account
          ? <button type="button" disabled={busy} onClick={() => void disconnect()} className={EMAIL_PILL}>{t("connectors.disconnect")}</button>
          : <button type="button" disabled={busy} onClick={() => { setOpen(!open); setError(null); }} className={EMAIL_PILL} aria-expanded={open}>{open ? t("common.cancel") : t("connectors.action.connect")}</button>}
      </div>
      <div className="flex flex-col gap-2 ps-[52px]">
        {done && <p role="status" className="mt-1.5 text-[12px] text-ink-secondary">{done}</p>}
        {status !== null && loadFailed && (
          <p role="alert" className="mt-1.5 text-[12px] text-danger">
            {t("icloudCalendar.loadFailed")} <button type="button" onClick={() => void load()} className={EMAIL_LINK}>{t("connectors.action.retry")}</button>
          </p>
        )}
        {account?.problem && <p role="alert" className="mt-1.5 text-[12px] text-danger">{account.problem}</p>}
        {error && <p role="alert" className="mt-1.5 text-[12px] text-danger">{error}</p>}
        {open && !account && (
          <form data-icloud-calendar-form className="mt-2 flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void connect(); }}>
            <input type="text" autoComplete="username" spellCheck={false} dir="ltr" aria-label={t("icloudCalendar.appleId")} placeholder={t("icloudCalendar.appleId")} value={appleId} onChange={(event) => setAppleId(event.target.value)} className={EMAIL_FIELD} />
            <input type="password" autoComplete="new-password" spellCheck={false} dir="ltr" aria-label={t("icloudCalendar.password")} placeholder={t("icloudCalendar.password")} value={password} onChange={(event) => setPassword(event.target.value)} className={EMAIL_FIELD} />
            <a href={ICLOUD_APP_PASSWORD_URL} target="_blank" rel="noopener noreferrer" className={EMAIL_LINK}>{t("icloudCalendar.passwordHelp")}</a>
            <button type="submit" disabled={!canConnect} className={`${EMAIL_PILL} self-start`}>
              {busy ? <Loader2 size={14} className="animate-spin" aria-label={t("common.checking")} /> : t("connectors.action.connect")}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
