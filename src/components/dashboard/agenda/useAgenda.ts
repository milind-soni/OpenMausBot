import { useEffect, useState } from "react";
import { dashboardDay } from "../../../../shared/dashboard-date";
import type { DashboardAgendaDay } from "../../../../shared/dashboard-calendar";
import { relayLink, type ServerLink } from "@/lib/relay-server";
import { ApiError, api } from "@/state/api";
import { useDashboardCalendar } from "../calendar/CalendarController";

type AgendaSnapshot = { key: string; link: ServerLink | null; days: DashboardAgendaDay[]; updatedAt: Date };
let lastSnapshot: AgendaSnapshot | null = null;


export function useAgenda() {
  const calendar = useDashboardCalendar();
  const [snapshot, setSnapshot] = useState<AgendaSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const [, setClockTick] = useState(0);
  const { deviceZone, timeZone } = calendar;
  const today = dashboardDay(new Date(), timeZone);
  const ids = calendar.selection?.selectedCalendarIds.join("\0") ?? "";
  const scope = calendar.selection?.cacheScope;
  const key = ids ? JSON.stringify([scope ?? null, ids.split("\0").sort(), timeZone, today]) : "";
  const link = relayLink();
  const enabled = calendar.connection === "ready" && !calendar.saving && !calendar.saveError && Boolean(ids);
  const matches = (value: AgendaSnapshot | null) => value && key && value.key === key && value.link === link ? value : null;
  const current = enabled ? matches(snapshot) ?? (scope ? matches(lastSnapshot) : null) : null;

  useEffect(() => {
    setError(false);
    setLoading(false);
    if (!enabled) return;
    let active = true;
    let pending: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (background = false) => {
      if (!active || pending || (background && document.visibilityState === "hidden")) return;
      clearTimeout(timer);
      pending = new AbortController();
      const cached = scope ? matches(lastSnapshot) : null;
      if (!cached && !background) setLoading(true);
      const query = new URLSearchParams();
      setClockTick((value) => value + 1);
      query.set("timeZone", deviceZone);
      ids.split("\0").forEach((id) => query.append("calendarId", id));
      try {
        const result = await api<DashboardAgendaDay[]>(`/api/dashboard/calendar-agenda?${query}`, { background: background || Boolean(cached), signal: pending.signal });
        if (!active) return;
        const next = { key, link, days: result, updatedAt: new Date() };
        if (scope && key) lastSnapshot = next;
        setSnapshot(next);
        setError(false);
      } catch (failure) {
        if (active) {
          if (failure instanceof ApiError && (failure.status === 401 || failure.status === 403 || failure.body?.stage === "calendar_validation" || ["reconnect_required", "calendar_access_denied", "calendar_not_found"].includes(String(failure.body?.code)))) {
            lastSnapshot = null;
            setSnapshot(null);
          }
          setError(true);
        }
      } finally {
        pending = null;
        if (active) {
          setLoading(false);
          timer = setTimeout(() => void refresh(true), 300_000);
        }
      }
    };
    void refresh();
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(true); };
    const onOnline = () => void refresh(true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      active = false;
      pending?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, calendar.revision, deviceZone, ids, key, link, reload, scope]);
  return { timeZone, days: current?.days ?? [], updatedAt: current?.updatedAt ?? null, hasSnapshot: Boolean(current), loading: loading || (enabled && !current && !error), error, retry: () => setReload((value) => value + 1) };
}
