import { useCallback, useEffect, useState } from "react";
import { Laptop, Link2, UserRound } from "lucide-react";
import { accessRows, type AccessPairing, type AccessRow, type AccessSession } from "@/lib/access-list";
import { t } from "@/lib/i18n";
import { codeUntil, lastSeen } from "@/lib/pairing-time";
import { api } from "@/state/api";
import { SettingsEmptyRow, SettingsGroup, SettingsMark, SettingsRows } from "../SettingsPrimitives";

const LINK_WATCH_MS = 3_000;
const KIND = { own: "devices.access.kind.own", guest: "devices.access.kind.guest" } as const;
const LINK = { own: "devices.access.linkFor.own", guest: "devices.access.linkFor.guest" } as const;

function rowLine(row: AccessRow, now: number): string {
  const parts = row.type === "link"
    ? [t("devices.access.notUsed"), codeUntil(row.expiresAt)]
    : [t(KIND[row.kind]), row.pairedAgainAt ? t("devices.access.pairedAgain", { when: lastSeen(row.pairedAgainAt, now) }) : t("devices.access.lastUsed", { when: lastSeen(row.lastUsed, now) })];
  if (row.homeNetwork) parts.push(t("devices.share.kind.lan"));
  if (row.chatOnly) parts.push(t("remote.serverPairing.scope.client"));
  return parts.join(" · ");
}

/**
 * Who can use this computer, under This computer: each computer and browser signed in with a link, and each link still
 * open, with Remove. `version` changes when the page knows something changed (a link was made or used).
 */
export function AccessList({ version, onChanged, onCreateLink }: { version: number; onChanged: () => void; onCreateLink?: () => void }) {
  const [rows, setRows] = useState<AccessRow[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const read = useCallback(async () => {
    const [sessions, pairings] = await Promise.all([
      api<{ sessions?: AccessSession[]; current?: string | null }>("/api/auth/sessions", { background: true }),
      api<{ pairings?: AccessPairing[] }>("/api/auth/pairing", { background: true }),
    ]);
    setRows(accessRows(sessions.sessions ?? [], pairings.pairings ?? [], sessions.current ?? null));
  }, []);
  useEffect(() => { void read().catch(() => setRows((now) => now ?? [])); }, [read, version]);
  // A link still open becomes its device once used, or leaves once it ends: look again while one is listed.
  const waiting = rows?.some((row) => row.type === "link") ?? false;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void read().catch(() => {}); }, LINK_WATCH_MS);
    return () => window.clearInterval(timer);
  }, [waiting, read]);

  const remove = async (row: AccessRow) => {
    setRemoving(row.id);
    setFailure(null);
    try {
      await api(row.type === "link" ? `/api/auth/pairing/${encodeURIComponent(row.id)}` : `/api/auth/sessions/${encodeURIComponent(row.id)}`, { method: "DELETE" });
      onChanged();
      await read();
    } catch (error) {
      setFailure(t("devices.access.removeFailed", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setRemoving(null);
    }
  };

  if (rows === null) return <span data-settings-block="access" className="contents" />;
  const now = Date.now();
  return (
    <SettingsGroup label={t("devices.access.title")} block="access"
      actions={onCreateLink && <button type="button" data-share-open="" onClick={onCreateLink} className="settings-quiet cursor-pointer">{t("devicesPage.access.createLink")}</button>}>
      {failure && <p role="alert" className="px-4 text-[13px] leading-[18px] text-danger">{failure}</p>}
      <SettingsRows icons>
        {rows.length === 0 ? <SettingsEmptyRow><span data-access-empty="">{t("devices.access.empty")}</span></SettingsEmptyRow>
          : rows.map((row) => {
            const Icon = row.type === "link" ? Link2 : row.kind === "guest" ? UserRound : Laptop;
            const name = row.type === "link" ? t(LINK[row.kind]) : row.name;
            return (
              <div key={`${row.type}:${row.id}`} data-access-row={row.type} data-access-id={row.id} className="flex min-h-11 items-center gap-3 px-4 py-3">
                <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center"><SettingsMark><Icon /></SettingsMark></span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span title={name} className="truncate text-[14px] font-medium leading-5 text-ink">{name}</span>
                  <span data-access-line="" className="text-[13px] leading-[18px] text-ink-secondary">{rowLine(row, now)}</span>
                </span>
                <button type="button" data-access-remove="" data-danger="" disabled={removing === row.id} onClick={() => void remove(row)}
                  aria-label={`${t("remote.devices.removeShort")}: ${name}`} className="ui-button ui-button-sm shrink-0 text-danger!">{t("remote.devices.removeShort")}</button>
              </div>
            );
          })}
      </SettingsRows>
    </SettingsGroup>
  );
}
