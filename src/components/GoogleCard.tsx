import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ExternalLink, Loader2, MoreHorizontal } from "lucide-react";

import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { openExternalLink } from "@/lib/app-links";
import { reserveConnectionPage } from "@/lib/connector-oauth";
import { completeMcpSignIn, mcpSignInLink, runMcpSignIn, type McpSignInStatus } from "@/lib/mcp-sign-in";
import { GOOGLE_MCP_DOCS_URL, GOOGLE_SERVICES, type GoogleConnectionStatus, type GoogleServiceId } from "../../shared/google-mcp";
import { Switch } from "./SettingsPrimitives";
import { SidebarPopoverMenu } from "./SidebarPopoverMenu";

const pill = "inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover disabled:opacity-40";
const field = "h-8 w-full min-w-0 rounded-lg bg-inset px-2.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none focus:ring-1 focus:ring-accent/50";
const link = "text-[12px] text-accent-text underline underline-offset-2";
const API = "/api/mcp/google";
const LABEL = new Map(GOOGLE_SERVICES.map((service) => [service.id, service.label]));
const SETUP_STEPS: LocaleKey[] = ["google.ownApp.step1", "google.ownApp.step2", "google.ownApp.step3", "google.ownApp.step4", "google.ownApp.step5"];
export const GOOGLE_CARD_SEARCH = "google gmail calendar drive docs sheets slides tasks chat contacts email";

/** What to do when Google refuses every call: the person's own app needs its AI-agent box; MausBot's own is ours to fix. */
const agentAppAdvice = (app: GoogleConnectionStatus["app"]) => t(app.source === "built-in" ? "google.agentAppBuiltIn" : "google.agentApp");

/** OpenMausBot's own mark for the Google card: no Google artwork is bundled. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 40 40" className="size-10 shrink-0 rounded-[8px]" aria-hidden="true">
      <rect width="40" height="40" rx="10" fill="#f1f3f4" />
      <path d="M27.6 19.1H20v3.3h4.4c-.4 2-2.2 3.4-4.4 3.4a4.8 4.8 0 1 1 3.1-8.5l2.4-2.4A8.2 8.2 0 1 0 20 28.2c4.3 0 7.9-3 7.9-8.2 0-.3 0-.6-.3-.9z" fill="#5f6368" />
    </svg>
  );
}

/** Google's own services, through Google's own MCP servers, with one Google sign-in. Each service that is on is an MCP
 * server bots use like any other; the switches pick which ones, and Connect signs in once for all of them. */
export function GoogleCard({ refreshKey = 0, onConnection, onOpenEmail }: {
  refreshKey?: number;
  /** true once connected, false otherwise, null until the server has answered */
  onConnection?: (connected: boolean | null) => void;
  /** Shows the Email card: Gmail works there with an app password, with no Google Cloud project. */
  onOpenEmail?: () => void;
}) {
  const [status, setStatus] = useState<GoogleConnectionStatus | null>(null);
  const [hidden, setHidden] = useState(false);
  const [picked, setPicked] = useState<Set<GoogleServiceId>>(new Set());
  const [busy, setBusy] = useState<"sign-in" | "save" | "disconnect" | null>(null);
  const [flow, setFlow] = useState<McpSignInStatus | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [ownOpen, setOwnOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const mounted = useRef(true);
  const signIn = useRef<{ controller: AbortController; complete?: (result: McpSignInStatus) => void } | null>(null);

  const load = useCallback(async (): Promise<GoogleConnectionStatus | null> => {
    try {
      const next = await api(API) as GoogleConnectionStatus;
      if (!mounted.current) return null;
      setStatus(next);
      setReadOnly(!!next.readOnly);
      setPicked(new Set(next.services.filter((service) => service.on).map((service) => service.id)));
      return next;
    } catch (cause) {
      // 403: only the owner or an admin manages it; 409: not offered on a Team Cloud.
      const code = (cause as { status?: number }).status;
      if (mounted.current && (code === 403 || code === 409)) setHidden(true);
      return null;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      signIn.current?.controller.abort();
      signIn.current = null;
    };
  }, [load, refreshKey]);

  const connected = status?.account === "signed-in";
  useEffect(() => { onConnection?.(status ? connected : null); }, [status, connected, onConnection]);

  const ownApp = status?.app.source === "own" ? status.app : null;
  const needsApp = status?.app.source === "none";
  const formFilled = clientId.trim() !== "" && (clientSecret.trim() !== "" || ownApp?.clientId === clientId.trim());
  const appBody = () => (ownOpen || needsApp) && formFilled
    ? { app: { clientId: clientId.trim(), clientSecret: clientSecret.trim() || true } }
    : {};

  /** Save the switches (and the app, when its form is filled), then sign in for whatever still needs it. */
  /** `builtIn`: go back to MausBot's own Google app, clearing the person's. */
  const save = async (services: Set<GoogleServiceId>, withSignIn: boolean, builtIn = false) => {
    if (busy || signIn.current) return;
    // Reserve the tab during the click, before a request uses up the browser's user activation.
    const launch = withSignIn ? reserveConnectionPage() : null;
    const controller = new AbortController();
    signIn.current = { controller };
    setBusy(withSignIn ? "sign-in" : "save");
    setError(null);
    setCallbackUrl("");
    try {
      const choice = !builtIn && status?.readOnly !== undefined ? { readOnly } : {};
      const saved = await api(API, { method: "PUT", body: JSON.stringify({ services: [...services], ...choice, ...(builtIn ? { app: null } : appBody()) }) }) as GoogleConnectionStatus;
      if (choice.readOnly && !saved.readOnly) throw new Error(t("google.readOnlyUnavailable"));
      if (!mounted.current) return;
      setStatus(saved);
      if (saved.revokeFailed) setError(t("google.revokeFailed"));
      const waiting = saved.services.find((service) => service.on && !service.signedIn);
      if (!withSignIn || !waiting) return;
      const result = await runMcpSignIn(waiting.name, {
        api, signal: controller.signal,
        open: async (url) => { if (!await launch!.open(url) && mounted.current && !controller.signal.aborted) setError(t("connectors.popupBlockedContinue")); },
        onStarted: (started, complete) => { if (signIn.current?.controller === controller) signIn.current.complete = complete; if (mounted.current) setFlow(started); },
      });
      if (controller.signal.aborted || !mounted.current) return;
      if (result.phase !== "succeeded") {
        if (result.phase !== "cancelled") setError(result.message || t("mcp.auth.failed"));
        return;
      }
      setFlow({ ...result, phase: "succeeded" });
      // The person may untick some of what Google asks for: those services stay off until they allow them.
      const after = await load();
      const withheld = after?.services.filter((service) => service.on && !service.signedIn) ?? [];
      if (withheld.length && mounted.current) setError(t("google.notAllowed", { services: withheld.map((service) => LABEL.get(service.id) ?? service.id).join(", ") }));
      if (!after?.services.some((service) => service.on && service.signedIn)) return;
      const checked = await api(`${API}/check`, { method: "POST" }) as { ok: boolean; problem?: string; error?: string };
      if (!checked.ok && mounted.current) setError(checked.problem === "agent-app" ? agentAppAdvice(after.app) : checked.error || t("mcp.auth.failed"));
      if (checked.ok && mounted.current) { setOwnOpen(false); setClientSecret(""); }
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      launch?.cancel();
      if (signIn.current?.controller === controller) signIn.current = null;
      if (mounted.current) {
        setFlow(null);
        setBusy(null);
        await load();
      }
    }
  };

  /** Before Connect a switch only picks; once connected it saves at once, and turning one on asks Google for its scopes. */
  const toggle = (id: GoogleServiceId) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id); else next.add(id);
    // The last service going off ends the Google sign-in, as Disconnect does: ask the same.
    if (connected && next.size === 0 && !window.confirm(t("google.disconnectConfirm"))) return;
    setPicked(next);
    // While the own-app form is open a switch only picks: Save sends the switches with the app.
    if (connected && !ownOpen) void save(next, next.has(id));
  };

  const completePasted = async () => {
    const current = signIn.current;
    const waiting = status?.services.find((service) => service.on && !service.signedIn);
    if (!current || !flow?.flowId || !callbackUrl.trim() || !waiting) return;
    try {
      current.complete?.(await completeMcpSignIn(waiting.name, flow.flowId, callbackUrl, api));
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const disconnect = async () => {
    if (busy || !window.confirm(t("google.disconnectConfirm"))) return;
    setBusy("disconnect");
    setError(null);
    try {
      const next = await api(API, { method: "DELETE" }) as GoogleConnectionStatus;
      setStatus(next);
      setReadOnly(!!next.readOnly);
      if (next.revokeFailed) setError(t("google.revokeFailed"));
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  /** `service`: one only the person's own app offers, picked for it, so Save has something to sign in for. */
  const openOwnApp = (service?: GoogleServiceId) => {
    setOwnOpen(true); setClientId(ownApp?.clientId ?? ""); setClientSecret(""); setError(null);
    if (service) setPicked((current) => new Set([...current, service]));
  };
  const builtInOffers = status?.builtInOffers;
  const useBuiltIn = () => void save(new Set([...picked].filter((id) => builtInOffers?.includes(id))), true, true);

  if (hidden) return null;
  const waiting = busy === "sign-in";
  const anyOn = status?.services.some((service) => service.on) ?? false;
  const description = !status ? t("google.description")
    : connected ? (status.email ? t("google.connectedAs", { email: status.email }) : t("google.connected"))
      : anyOn ? t("google.needsSignIn")
        : t("google.description");
  const canConnect = picked.size > 0 && (!(needsApp || ownOpen) || formFilled) && busy === null;
  const menu = (connected || anyOn) && (
    <SidebarPopoverMenu
      placement="below"
      ariaLabel={t("google.menu")}
      triggerClassName="shrink-0"
      items={[{ key: "disconnect", label: t("connectors.disconnect"), disabled: busy !== null, onSelect: () => void disconnect() }]}
      renderTrigger={() => (
        <span className="inline-flex size-7 items-center justify-center rounded-full bg-control/80 text-ink hover:bg-raised-hover">
          {busy === "disconnect" ? <Loader2 size={14} className="animate-spin" /> : <MoreHorizontal size={15} aria-hidden="true" />}
        </span>
      )}
    />
  );
  const showOwnForm = needsApp || ownOpen;

  return (
    <div data-app-tile="google" data-google-state={status?.account ?? "loading"} className="flex min-w-0 flex-col rounded-xl px-2 py-2 transition-colors hover:bg-raised/40">
      <div className="flex items-center gap-3">
        <GoogleMark />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-ink">Google</span>
            {connected && !status?.problem && <Check size={13} strokeWidth={2.5} className="shrink-0 text-success" aria-label={t("apps.connected")} />}
          </div>
          <p className="truncate text-[13px] leading-[18px] text-ink-secondary" title={description}>{description}</p>
        </div>
        {waiting ? (
          <button type="button" onClick={() => signIn.current?.controller.abort()} className={pill}>{t("mcp.auth.cancel")}</button>
        ) : status === null ? (
          <button type="button" disabled className={pill} aria-label={t("common.checking")}><Loader2 size={14} className="animate-spin" /></button>
        ) : connected ? menu : (
          <div className="flex shrink-0 items-center gap-1.5">
            <button type="button" disabled={!canConnect} onClick={() => void save(picked, true)} className={pill}>
              {t(anyOn ? "connectors.action.reconnect" : "connectors.action.connect")}
            </button>
            {menu}
          </div>
        )}
      </div>
      <div className="ps-[52px]">
        {status && (
          <ul aria-label={t("google.services")} className="mt-2 flex flex-col">
            {status.services.map((service) => {
              const label = LABEL.get(service.id) ?? service.id;
              const on = picked.has(service.id);
              // While the person's own app is being set up, it offers every service.
              const offered = !service.taken && (!service.ownAppOnly || showOwnForm);
              const note = service.taken ? t("google.service.taken") : !offered ? null : service.on && !service.signedIn ? t("google.service.needsSignIn")
                : service.limited ? t(service.id === "chat" ? "google.service.limitedChat" : service.id === "drive" ? "google.service.limitedDrive" : "google.service.limitedLinks") : null;
              const email = service.id === "gmail" && onOpenEmail;
              return (
                <li key={service.id} data-google-service={service.id} className="flex flex-col py-0.5">
                  <div className="flex min-h-8 items-center gap-3">
                    <span className="min-w-0 flex-1 truncate text-[13px] text-ink" title={note ?? undefined}>
                      {label}
                      {note && <span className="ms-2 text-[12px] text-ink-secondary">{note}</span>}
                    </span>
                    <Switch compact checked={on && offered} disabled={busy !== null || !offered} aria-label={label} onClick={() => toggle(service.id)} />
                  </div>
                  {service.ownAppOnly && !service.taken && !showOwnForm && (
                    <p data-google-own-app-only className="pb-1 text-[12px] leading-relaxed text-ink-secondary">
                      {email && <><button type="button" onClick={onOpenEmail} className={link}>{t("google.service.gmailEmail")}</button>{" "}</>}
                      <button type="button" onClick={() => openOwnApp(service.id)} className={link}>{t(email ? "google.service.gmailOwn" : "google.service.ownAppOnly")}</button>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {status?.readOnly !== undefined && (ownApp || showOwnForm) && (
          <div className="mt-1 flex min-h-8 items-center gap-3">
            <div className="min-w-0 flex-1 text-[13px] text-ink">
              {t("google.readOnly")}
              {status.hasGrant && <p className="text-[12px] text-ink-secondary">{t(readOnly ? "google.readOnlyLocked" : "google.standardLocked")}</p>}
            </div>
            <Switch compact aria-label={t("google.readOnly")} checked={readOnly} disabled={busy !== null || status.hasGrant} onClick={() => setReadOnly(!readOnly)} />
          </div>
        )}
        {waiting && (
          <div role="status" className="mt-1.5 flex flex-col gap-1.5 text-[12px] text-ink-secondary">
            <p className="flex items-center gap-2">
              <Loader2 size={12} className="shrink-0 animate-spin" aria-hidden="true" />
              <span>{t(flow?.phase === "succeeded" ? "google.checking" : "google.finishInBrowser")}</span>
              {flow?.authorizationUrl && mcpSignInLink(flow.authorizationUrl) && (
                <button type="button" onClick={() => void openExternalLink(flow.authorizationUrl!).catch(() => setError(t("mcp.auth.openFailed")))} className={link}>
                  {t("mcp.auth.openAgain")}
                </button>
              )}
            </p>
            {flow?.flowId && flow.pasteBack && flow.phase === "waiting" && (
              <form data-google-paste className="flex flex-col gap-1.5" onSubmit={(event) => { event.preventDefault(); void completePasted(); }}>
                <span className="leading-relaxed text-ink">{t("mcp.auth.pasteBackHint")}</span>
                <input type="text" value={callbackUrl} onChange={(event) => setCallbackUrl(event.target.value)} autoComplete="off" spellCheck={false}
                  aria-label={t("mcp.auth.callbackUrl")} placeholder="http://127.0.0.1:…/mcp-oauth/callback?…" className={field} />
                <button type="submit" disabled={!callbackUrl.trim()} className={pill}>{t("mcp.auth.complete")}</button>
              </form>
            )}
          </div>
        )}
        {(error || (status?.problem === "agent-app" && !waiting)) && <p role="alert" className="mt-1.5 text-[12px] leading-relaxed text-danger">{error || agentAppAdvice(status!.app)}</p>}
        {status && !waiting && (showOwnForm ? (
          <form data-google-own-app className="mt-2 flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void save(picked, true); }}>
            {status.builtInUnavailable && <p data-google-built-in-unavailable className="text-[12px] leading-relaxed text-ink-secondary">{t("google.builtInUnavailable")}</p>}
            <p className="text-[12px] leading-relaxed text-ink">{t(needsApp ? "google.ownApp.needed" : "google.ownApp.intro")}</p>
            <ol className="list-decimal space-y-0.5 ps-4 text-[12px] leading-relaxed text-ink-secondary">
              {SETUP_STEPS.map((key) => <li key={key}>{t(key)}</li>)}
            </ol>
            <p className="text-[12px] leading-relaxed text-ink-secondary">
              {t("google.ownApp.redirect")} <code data-google-redirect className="break-all rounded bg-inset px-1 py-0.5 text-ink">{status.redirectUri}</code>
            </p>
            <a href={GOOGLE_MCP_DOCS_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[12px] font-medium text-accent-text hover:underline">
              {t("google.ownApp.guide")}
              <ExternalLink size={11} aria-hidden="true" />
            </a>
            <input type="text" autoComplete="off" spellCheck={false} aria-label={t("google.ownApp.clientId")} placeholder={t("google.ownApp.clientId")}
              value={clientId} onChange={(event) => { setError(null); setClientId(event.target.value); }} className={field} />
            <input type="password" autoComplete="off" spellCheck={false} aria-label={t("google.ownApp.clientSecret")}
              placeholder={ownApp?.clientId && ownApp.clientId === clientId.trim() ? t("google.ownApp.secretSaved") : t("google.ownApp.clientSecret")}
              value={clientSecret} onChange={(event) => { setError(null); setClientSecret(event.target.value); }} className={field} />
            {!needsApp && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <button type="submit" disabled={!formFilled || picked.size === 0 || busy !== null} className={pill}>{t("google.ownApp.save")}</button>
                <button type="button" onClick={() => { setOwnOpen(false); setReadOnly(!!status.readOnly); }} className="text-[12px] text-ink-secondary underline underline-offset-2 hover:text-ink">{t("common.cancel")}</button>
              </div>
            )}
          </form>
        ) : (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[12px] text-ink-secondary">
            {ownApp && <span className="truncate" title={ownApp.clientId}>{t("google.ownApp.using", { clientId: ownApp.clientId })}</span>}
            <button type="button" onClick={() => openOwnApp()} className={link}>
              {t(ownApp ? "google.ownApp.change" : "google.ownApp.use")}
            </button>
            {ownApp && builtInOffers && !readOnly && (
              <button type="button" disabled={busy !== null} onClick={useBuiltIn} className={link}>{t("google.ownApp.useBuiltIn")}</button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
