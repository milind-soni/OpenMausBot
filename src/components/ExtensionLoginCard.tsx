import { useEffect, useState } from "react";
import { Puzzle } from "lucide-react";

import { EXTENSION_LOGIN_PATH, type ExtensionLoginWire } from "../../shared/extension-login";
import { t } from "@/lib/i18n";
import { listenLiveFrames } from "@/lib/live-events";
import { api } from "@/state/api";
import { CLI_LOGIN_LAYER } from "./CliLoginCard";
import { NoticeCard, PRIMARY_BUTTON } from "./NoticeCard";

/** The oldest sign-in waiting for a click that has not run out; a renewal never asks. */
export function extensionLoginShown(requests: readonly ExtensionLoginWire[], now: number): ExtensionLoginWire | null {
  return requests.find((request) => !request.renew && request.expiresAt > now) ?? null;
}

function useWaitingExtensionLogins(): [ExtensionLoginWire[], (id: string) => void] {
  const [requests, setRequests] = useState<ExtensionLoginWire[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => void api<{ requests?: ExtensionLoginWire[] }>(EXTENSION_LOGIN_PATH)
      .then((answer) => { if (alive) setRequests(answer.requests ?? []); })
      .catch(() => { if (alive) setRequests([]); });
    load();
    const stop = listenLiveFrames({ onFrame: (frame) => { if (frame.kind === "extension-login") load(); }, onMissedFrames: load });
    return () => { alive = false; stop(); };
  }, []);
  return [requests, (id) => setRequests((current) => current.filter((request) => request.id !== id))];
}

function useClock(until: number | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, until - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [until, now]);
  return now;
}

export function ExtensionLoginPrompt({ connect }: { connect: (id: string) => Promise<{ ok: true } | { ok: false; reason: "gone" | "failed" }> }) {
  const [requests, forget] = useWaitingExtensionLogins();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const now = useClock(extensionLoginShown(requests, Date.now())?.expiresAt);
  const request = extensionLoginShown(requests, now);
  if (!request) return null;
  const answer = async (allow: boolean) => {
    setBusy(true);
    setFailed(null);
    try {
      if (allow) {
        const done = await connect(request.id);
        if (!done.ok && done.reason === "failed") return setFailed(t("extensionLogin.failed"));
      } else {
        await api(`${EXTENSION_LOGIN_PATH}/${encodeURIComponent(request.id)}/deny`, { method: "POST", body: "{}" });
      }
      forget(request.id);
    } catch (error) {
      setFailed(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return <NoticeCard titleId="extension-login-title" notice="extension-login" layer={CLI_LOGIN_LAYER} icon={Puzzle} title={t("extensionLogin.title")}
    dismissLabel={t("extensionLogin.deny")} onDismiss={() => void answer(false)}>
    <p className="mt-1 text-[13px] text-ink-secondary">{t("extensionLogin.body", { device: request.deviceName })}</p>
    <p data-extension-login-code className="my-2 font-mono text-[20px] font-semibold tracking-[0.2em]">{request.code}</p>
    <p className="mb-1 text-[12px] text-ink-secondary">{t("extensionLogin.match")}</p>
    <p className="mb-3 text-[12px] text-ink-secondary">{t("extensionLogin.reach")} · {t("extensionLogin.version", { version: request.extensionVersion })}</p>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={PRIMARY_BUTTON} disabled={busy} onClick={() => void answer(true)}>{busy ? t("extensionLogin.connecting") : t("extensionLogin.connect")}</button>
      <button type="button" className="py-2 text-[12px] text-ink-secondary hover:text-ink" disabled={busy} onClick={() => void answer(false)}>{t("extensionLogin.deny")}</button>
    </div>
    {failed && <p role="alert" className="mt-2 text-[12px] text-danger">{failed}</p>}
  </NoticeCard>;
}

/** MausBot in Chrome waits here for one click. Only this computer's own desktop window can allow it. */
export function ExtensionLoginCard() {
  const connect = typeof window === "undefined" ? undefined : window.ogb?.extensionLogin?.connect;
  return connect ? <ExtensionLoginPrompt connect={connect} /> : null;
}
