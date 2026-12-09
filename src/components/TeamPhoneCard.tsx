import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";

import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { codeUntil, lastSeen } from "@/lib/pairing-time";
import { api } from "@/state/store";
import { Card } from "./SettingsPrimitives";

export const TEAM_PHONE_PAIRING = "/api/team/phone-pairing";
export const TEAM_PHONES = "/api/team/phones";
export const PHONE_ARRIVAL_POLL_MS = 4_000;

interface TeamPhoneCode { code: string; expiresAt: number; url: string | null; hint: string | null }

/** A phone the server lists for this person: their own, or every member's for an admin. */
export interface TeamPhone { id: string; label: string; email: string; lastSeenAt: number; expiresAt: number }

function phoneRow(phone: Pick<TeamPhone, "label" | "email">): string {
  return `${phone.label} · ${phone.email}`;
}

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

  return (
    <Card title={t("teamPhone.title")} subtitle={t("teamPhone.subtitle", { team })}>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" data-phone-pairing-action onClick={() => void create()} disabled={busy || Boolean(blocked)} title={blocked ?? undefined} className="ui-button ui-button-primary">
          {busy ? t("remote.serverPairing.creating") : t("remote.serverPairing.create")}
        </button>
      </div>
      {blocked ? <p role="status" data-team-phone-blocked className="mt-3 text-[13px] text-ink-secondary">{blocked}</p> : null}
      {offer ? (
        <div data-team-phone-code className="mt-4 rounded-lg border border-hairline/40 bg-inset p-4">
          {expired ? <p className="text-[13px] text-ink-secondary">{t("remote.serverPairing.expired")}</p> : (
            <div className="flex flex-wrap items-start gap-5">
              {offer.url ? (
                <div className="rounded-md bg-white p-2">
                  <QRCodeSVG value={offer.url} size={160} level="M" bgColor="#ffffff" fgColor="#111111" />
                </div>
              ) : null}
              <div className="min-w-[200px] flex-1">
                <div className="font-mono text-[18px] tracking-[0.14em] text-ink">{offer.code}</div>
                <div className="mt-1 text-[13px] text-ink-secondary">{codeUntil(offer.expiresAt)}</div>
                {offer.url ? <p className="mt-2 text-[12px] text-ink-tertiary">{t("phone.code.notCamera", { app: productName() })}</p> : <p className="mt-3 text-[13px] text-ink-secondary">{offer.hint ?? t("remote.serverPairing.noLink")}</p>}
              </div>
            </div>
          )}
        </div>
      ) : null}
      <p className="mt-3 text-[13px] text-ink-secondary">{t("teamPhone.stays", { team })}</p>
      {phones ? (
        <div data-team-phones>
          <div className="mt-5 text-[13px] font-medium text-ink">{t("remote.serverPairing.devices")}</div>
          {phones.length === 0 ? (
            <p className="mt-1 text-[13px] text-ink-secondary">{t("remote.serverPairing.noDevices")}</p>
          ) : (
            <ul className="mt-1 divide-y divide-hairline/40">
              {phones.map((phone) => (
                <li key={phone.id} data-team-phone={phone.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
                  <span className="text-ink">
                    {phoneRow(phone)}
                    <span className="text-ink-secondary">
                      {" · "}
                      {t("remote.serverPairing.seen", { when: lastSeen(phone.lastSeenAt, now) })}
                      {phone.id === current ? ` · ${t("remote.serverPairing.thisBrowser")}` : ""}
                    </span>
                  </span>
                  {phone.id === current ? null : (
                    <button type="button" data-team-phone-remove onClick={() => void remove(phone.id)} className="ui-button">
                      {t("teamPhone.remove")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
    </Card>
  );
}
