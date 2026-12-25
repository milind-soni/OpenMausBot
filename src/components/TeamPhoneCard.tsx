import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";

import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { codeUntil, lastSeen } from "@/lib/pairing-time";
import { api } from "@/state/store";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

export const TEAM_PHONE_PAIRING = "/api/team/phone-pairing";
export const TEAM_PHONES = "/api/team/phones";
export const PHONE_ARRIVAL_POLL_MS = 4_000;

interface TeamPhoneCode { code: string; expiresAt: number; url: string | null; hint: string | null }

/** A phone the server lists for this person: their own, or every member's for an admin. */
export interface TeamPhone { id: string; label: string; email: string; lastSeenAt: number; expiresAt: number }

/** A Team Cloud's "Open on your phone", for every member: one code, made for whoever is signed in, and the phones it opened. */
export function TeamPhoneCard({ team, blocked }: { team: string; blocked?: string | null }) {
  const [offer, setOffer] = useState<TeamPhoneCode | null>(null);
  const [phones, setPhones] = useState<TeamPhone[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const fail = (cause: unknown) => setError(t("remote.serverPairing.error", { error: cause instanceof Error ? cause.message : String(cause) }));

  async function loadPhones() {
    try {
      const body = await api(TEAM_PHONES);
      setPhones(Array.isArray(body?.phones) ? body.phones : []);
      setCurrent(typeof body?.current === "string" ? body.current : null);
    } catch (cause) {
      fail(cause);
    }
  }

  useEffect(() => {
    void loadPhones();
  }, []);

  const expired = offer ? offer.expiresAt <= now : false;
  useEffect(() => {
    if (!offer) return;
    const tick = () => { if (typeof document === "undefined" || document.visibilityState !== "hidden") setNow(Date.now()); };
    const timer = setInterval(tick, 15_000);
    const onVisibility = () => { if (document.visibilityState === "visible") setNow(Date.now()); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [offer]);
  useEffect(() => {
    if (!offer || expired) return;
    const tick = () => { if (typeof document === "undefined" || document.visibilityState !== "hidden") void loadPhones(); };
    const timer = setInterval(tick, PHONE_ARRIVAL_POLL_MS);
    const onVisibility = () => { if (document.visibilityState === "visible") void loadPhones(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [offer, expired]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      setOffer(await api(TEAM_PHONE_PAIRING, { method: "POST", body: "{}" }));
      setNow(Date.now());
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setError(null);
    try {
      await api(`${TEAM_PHONES}/${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch (cause) {
      fail(cause);
    }
    await loadPhones();
  }

  return <div className="flex flex-col gap-6">
    <SettingsGroup block="team-phone" footnote={t("teamPhone.stays", { team })}>
      <SettingsRows>
        <SettingRow title={t("teamPhone.title")} subtitle={t("teamPhone.subtitle", { team })}
          message={blocked ? <span role="status" data-team-phone-blocked="">{blocked}</span> : error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
          <button type="button" data-phone-pairing-action onClick={() => void create()} disabled={busy || Boolean(blocked)} title={blocked ?? undefined} className="ui-button ui-button-primary">
            {busy ? t("remote.serverPairing.creating") : t("remote.serverPairing.create")}
          </button>
        </SettingRow>
        {offer && (
          <div data-team-phone-code="" className="flex flex-wrap items-center gap-x-6 gap-y-4 px-4 py-4">
            {expired ? <p className="text-[13px] leading-[18px] text-ink-secondary">{t("remote.serverPairing.expired")}</p> : <>
              {offer.url && (
                <div className="rounded-xl bg-white p-3">
                  <QRCodeSVG value={offer.url} size={160} level="M" bgColor="#ffffff" fgColor="#111111" />
                </div>
              )}
              <div className="flex min-w-[200px] flex-1 flex-col gap-1">
                <div className="select-text text-[20px] font-medium leading-7 tracking-[0.08em] tabular-nums text-ink">{offer.code}</div>
                <p className="text-[13px] leading-[18px] text-ink-secondary">{codeUntil(offer.expiresAt)}</p>
                <p className="text-[13px] leading-[18px] text-ink-secondary">{offer.url ? t("phone.code.notCamera", { app: productName() }) : offer.hint ?? t("remote.serverPairing.noLink")}</p>
              </div>
            </>}
          </div>
        )}
      </SettingsRows>
    </SettingsGroup>
    {phones && phones.length > 0 && (
      <SettingsGroup label={t("remote.serverPairing.devices")} block="team-phones">
        <SettingsRows>
          {phones.map((phone) => {
            const here = phone.id === current;
            return (
              <div key={phone.id} data-team-phone={phone.id}>
                <SettingRow title={phone.label} subtitle={[phone.email, t("remote.serverPairing.seen", { when: lastSeen(phone.lastSeenAt, now) }), here ? t("remote.serverPairing.thisBrowser") : null].filter(Boolean).join(" · ")}>
                  {here ? null : <button type="button" data-team-phone-remove onClick={() => void remove(phone.id)} className="ui-button">{t("teamPhone.remove")}</button>}
                </SettingRow>
              </div>
            );
          })}
        </SettingsRows>
      </SettingsGroup>
    )}
  </div>;
}
