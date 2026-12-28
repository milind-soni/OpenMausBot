import { useEffect, useId, useRef, useState } from "react";
import { useStoreActions } from "@/state/store-select";
import { Check, Copy, ExternalLink, Loader2, LogIn, X } from "lucide-react";
import { api, ApiError, type InstanceInfo } from "@/state/store";
import { intlLocale, t } from "@/lib/i18n";
import { openExternalLink } from "@/lib/app-links";
import { useCopyFeedback } from "@/lib/copy-text";
import { CopySignInLink, SignInPlaceNote, useRemoteSignInPlace } from "./SignInPlace";
import { engineSignedIn } from "@/lib/product-events";
import type { LocaleKey } from "@/locales";
import { deviceSignInHasCode, deviceSignInLink, deviceSignInPastedBack, isDeviceSignInCode, type DeviceSignInProvider } from "../../shared/device-sign-in";
import { signInOutcome, type SignInOutcome } from "../../shared/sign-in-outcome";
import { CodexMark } from "./ProviderIcons";
import { PaidPlanNotice } from "./PaidPlanNotice";

export interface DeviceSignInStatus {
  phase: "waiting" | "succeeded" | "failed" | "expired" | "cancelled";
  flowId: string | null;
  authorizationUrl: string | null;
  userCode?: string;
  expiresAt: string | null;
  message?: string;
  /** Why it ended, as a fixed code (shared/sign-in-outcome.ts); older servers send none. */
  reason?: SignInOutcome;
  /** The sign-in command's own words so far, never anything the person typed or pasted. */
  output?: string[];
}

export function signInReason(source: unknown): SignInOutcome | null {
  if (source instanceof ApiError) return signInOutcome(source.body?.reason);
  return source && typeof source === "object" ? signInOutcome((source as { reason?: unknown }).reason) : null;
}

/** The server no longer has this sign-in, as after the Cloud restarted: its `interrupted` reason, or from a server that
 * sends no reason, a 404/410. */
export function signInInterrupted(source: unknown): boolean {
  const reason = signInReason(source);
  if (reason) return reason === "interrupted";
  return source instanceof ApiError && [404, 410].includes(source.status);
}

export function deviceSignInProvider(driverKind: string): DeviceSignInProvider {
  switch (driverKind) {
    case "grokBuild": return "grokBuild";
    case "grokAgent": return "grok";
    case "kimiAgent": return "kimi";
    case "minimaxCodeAgent": return "minimax";
    case "copilotAgent": return "copilot";
    case "devinAgent": return "devin";
    default: return "codex";
  }
}

/** The engine signs in through this panel: with a code to enter on its page, a link alone, or something to paste back. */
export function deviceSignInOffered(instance: Pick<InstanceInfo, "driverKind" | "authentication">): boolean {
  const method = instance.authentication?.method;
  return method === "device-code" || (method === "paste-code" && deviceSignInPastedBack(deviceSignInProvider(instance.driverKind)));
}

export const DEVICE_SIGN_IN_COPY: Record<DeviceSignInProvider, Record<"description" | "start" | "enterCode" | "open" | "security" | "connected" | "connectedAccount" | "failed" | "invalidChallenge", LocaleKey>> = {
  codex: {
    description: "engineSetup.device.description",
    start: "engineSetup.device.start",
    enterCode: "engineSetup.device.enterCode",
    open: "engineSetup.device.openChatGPT",
    security: "engineSetup.device.security",
    connected: "engineSetup.device.connected",
    connectedAccount: "engineSetup.device.connectedAccount",
    failed: "engineSetup.device.failed",
    invalidChallenge: "engineSetup.device.invalidChallenge",
  },
  grok: {
    description: "engineSetup.grok.description",
    start: "engineSetup.grok.start",
    enterCode: "engineSetup.grok.enterCode",
    open: "engineSetup.grok.open",
    security: "engineSetup.grok.security",
    connected: "engineSetup.grok.connected",
    connectedAccount: "engineSetup.grok.connectedAccount",
    failed: "engineSetup.grok.failed",
    invalidChallenge: "engineSetup.grok.invalidChallenge",
  },
  kimi: {
    description: "engineSetup.kimi.description",
    start: "engineSetup.kimi.start",
    enterCode: "engineSetup.kimi.enterCode",
    open: "engineSetup.kimi.open",
    security: "engineSetup.kimi.security",
    connected: "engineSetup.kimi.connected",
    connectedAccount: "engineSetup.kimi.connectedAccount",
    failed: "engineSetup.kimi.failed",
    invalidChallenge: "engineSetup.kimi.invalidChallenge",
  },
  minimax: {
    description: "engineSetup.minimaxCode.description",
    start: "engineSetup.minimaxCode.start",
    enterCode: "engineSetup.minimaxCode.enterCode",
    open: "engineSetup.minimaxCode.open",
    security: "engineSetup.minimaxCode.security",
    connected: "engineSetup.minimaxCode.connected",
    connectedAccount: "engineSetup.minimaxCode.connectedAccount",
    failed: "engineSetup.minimaxCode.failed",
    invalidChallenge: "engineSetup.minimaxCode.invalidChallenge",
  },
  copilot: {
    description: "engineSetup.copilot.description",
    start: "engineSetup.copilot.start",
    enterCode: "engineSetup.copilot.enterCode",
    open: "engineSetup.copilot.open",
    security: "engineSetup.copilot.security",
    connected: "engineSetup.copilot.connected",
    connectedAccount: "engineSetup.copilot.connectedAccount",
    failed: "engineSetup.copilot.failed",
    invalidChallenge: "engineSetup.copilot.invalidChallenge",
  },
  grokBuild: {
    description: "engineSetup.grokBuild.description",
    start: "engineSetup.grokBuild.start",
    // The SDK's login shows no code: its link alone finishes the sign-in.
    enterCode: "engineSetup.grokBuild.open",
    open: "engineSetup.grokBuild.open",
    security: "engineSetup.grokBuild.security",
    connected: "engineSetup.grokBuild.connected",
    connectedAccount: "engineSetup.grokBuild.connectedAccount",
    failed: "engineSetup.grokBuild.failed",
    invalidChallenge: "engineSetup.grokBuild.invalidChallenge",
  },
  devin: {
    description: "engineSetup.devin.description",
    start: "engineSetup.devin.start",
    // Devin's page is opened, not given a code: what it ends on is pasted back below.
    enterCode: "engineSetup.devin.pasteBack",
    open: "engineSetup.devin.open",
    security: "engineSetup.devin.security",
    connected: "engineSetup.devin.connected",
    connectedAccount: "engineSetup.devin.connectedAccount",
    failed: "engineSetup.devin.failed",
    invalidChallenge: "engineSetup.devin.invalidChallenge",
  },
};

export function deviceFlowUnavailable(cause: unknown): boolean {
  return cause instanceof ApiError && [401, 403, 404, 410].includes(cause.status);
}

function endedFlow(phase: "expired" | "failed", browserPkce = false): DeviceSignInStatus {
  return { phase, flowId: null, authorizationUrl: null, expiresAt: null, ...(phase === "failed" ? { message: t(browserPkce ? "engineSetup.chatgpt.flowEnded" : "engineSetup.device.flowEnded") } : {}) };
}

export function unavailableFlow(cause: unknown, browserPkce = false): DeviceSignInStatus {
  return signInInterrupted(cause)
    ? { phase: "failed", flowId: null, authorizationUrl: null, expiresAt: null, reason: "interrupted", message: t("engineSetup.device.interrupted") }
    : endedFlow("failed", browserPkce);
}

/** Security: never turn arbitrary process output into a sign-in link; the server validates this address too. */
export function codexDeviceLink(value: string | null): string | null {
  return deviceSignInLink("codex", value);
}

export function chatgptPlanLink(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === "https://auth.openai.com" && url.pathname === "/api/accounts/authorize" &&
      !url.username && !url.password && !url.hash ? url.href : null;
  } catch { return null; }
}

const chatgptButton = "flex w-full items-center justify-center gap-2 rounded-lg border border-black/20 bg-white px-3 py-2 text-[13px] font-semibold text-black hover:opacity-85 disabled:opacity-50";

/** Takes what the provider's page ended on: null once the sign-in is settled, or why it was never tried. */
type PasteBackHandler = (pasted: string) => Promise<string | null>;

/** Security: a sign-in token may be good for as long as the account is, so it is typed like a key, sent once, and never
 * shown again. */
function PasteBack({ provider, busy, onSubmit }: { provider: DeviceSignInProvider; busy: boolean; onSubmit: PasteBackHandler }) {
  const [pasted, setPasted] = useState("");
  const [refused, setRefused] = useState<string | null>(null);
  const id = useId();
  return (
    <form data-paste-back="" className="space-y-1.5" onSubmit={(event) => {
      event.preventDefault();
      const text = pasted.trim();
      if (!text || busy) return;
      setPasted("");
      setRefused(null);
      void onSubmit(text).then(setRefused);
    }}>
      <label htmlFor={id} className="block text-[12px] text-ink-secondary">{t(DEVICE_SIGN_IN_COPY[provider].enterCode)}</label>
      <div className="flex gap-2">
        <input id={id} type="password" value={pasted} onChange={(event) => setPasted(event.target.value)} autoComplete="off" spellCheck={false}
          className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 font-mono text-[13px] text-ink outline-none focus:border-accent-border" />
        <button type="submit" disabled={busy || !pasted.trim()} className="ui-button ui-button-primary shrink-0">
          {t(busy ? "engineSetup.pasteBack.checking" : "claudeSignIn.inApp.finish")}
        </button>
      </div>
      {refused && <p role="alert" className="text-[12px] text-danger">{refused}</p>}
    </form>
  );
}

export function DeviceSignInProgress({ auth, browserPkce = false, provider = "codex", stepsOnly = false, onPasted, busy = false }: {
  auth: DeviceSignInStatus; browserPkce?: boolean; provider?: DeviceSignInProvider; stepsOnly?: boolean;
  onPasted?: PasteBackHandler;
  busy?: boolean;
}) {
  const { state: codeCopy, copy: copyCode } = useCopyFeedback(auth.userCode ?? "");
  // On another place's page the provider's page opens in this computer's browser; the link can go to another one.
  const remotePlace = useRemoteSignInPlace();
  const copy = DEVICE_SIGN_IN_COPY[provider];
  const link = browserPkce ? chatgptPlanLink(auth.authorizationUrl) : deviceSignInLink(provider, auth.authorizationUrl, auth.userCode);
  const copyLabel = t(codeCopy === "failed" ? "common.copyFailed" : "engineSetup.device.copyCode");

  if (auth.phase !== "waiting" && signInReason(auth) === "plan_required") return <div role="status"><PaidPlanNotice provider={provider} method="login" /></div>;
  if (auth.phase !== "waiting") {
    const label = auth.phase === "succeeded" ? t(copy.connected)
      : auth.phase === "cancelled" ? t(browserPkce ? "engineSetup.chatgpt.cancelled" : "engineSetup.device.cancelled")
      : auth.phase === "expired" || signInReason(auth) === "expired" ? t(browserPkce ? "engineSetup.chatgpt.expired" : "engineSetup.device.expired")
      : signInInterrupted(auth) ? t("engineSetup.device.interrupted")
      : auth.message || t(browserPkce ? "engineSetup.chatgpt.failed" : copy.failed);
    return <p role="status" className={auth.phase === "succeeded" ? "text-[12px] text-success" : "text-[12px] text-ink-secondary"}>{label}</p>;
  }

  const codeShown = !browserPkce && deviceSignInHasCode(provider);
  if (!link || (codeShown && !isDeviceSignInCode(provider, auth.userCode))) {
    return <p role="alert" className="text-[12px] text-danger">{t(browserPkce ? "engineSetup.chatgpt.invalidChallenge" : copy.invalidChallenge)}</p>;
  }

  // ChatGPT accounts can have device code sign-in off; say where to turn it on before the code is used.
  const enableStep = provider === "codex" && codeShown;
  return (
    <div className="space-y-2 rounded-lg border border-hairline/50 bg-app p-3">
      {enableStep && <p data-device-enable-step className="text-[12px] leading-relaxed text-ink">1. {t("engineSetup.device.enableNote")}</p>}
      {codeShown && <><p className="text-[12px] text-ink-secondary">{enableStep && "2. "}{t(copy.enterCode)}</p>
      <div className="flex items-center justify-between gap-2 rounded-lg bg-inset px-3 py-2">
        <code className="select-all font-mono text-lg font-semibold tracking-widest text-ink">{auth.userCode}</code>
        <button
          type="button"
          aria-label={copyLabel}
          title={copyLabel}
          onClick={copyCode}
          className="rounded-md p-2 text-ink-secondary hover:bg-control hover:text-ink"
        >
          {codeCopy === "copied" ? <Check size={15} className="text-success" /> : codeCopy === "failed" ? <X size={15} className="text-danger" /> : <Copy size={15} />}
        </button>
      </div></>}
      <a href={link} target="_blank" rel="noopener noreferrer" onClick={(event) => {
        if (window.ogb?.openExternal) { event.preventDefault(); void openExternalLink(link); }
      }} className={browserPkce ? chatgptButton : "flex items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-[13px] font-semibold text-white hover:brightness-110"}>
        {browserPkce && <CodexMark size={16} className="fill-current" />}
        {t(browserPkce ? "engineSetup.chatgpt.start" : copy.open)} <ExternalLink size={13} />
      </a>
      {remotePlace && <CopySignInLink link={link} />}
      {onPasted && deviceSignInPastedBack(provider) ? <PasteBack provider={provider} busy={busy} onSubmit={onPasted} /> : (
        <p role="status" className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
          <Loader2 size={12} className="animate-spin" /> {t("engineSetup.device.waiting")}
        </p>
      )}
      {auth.expiresAt && Number.isFinite(Date.parse(auth.expiresAt)) && (
        <p className="text-[11px] text-ink-secondary">{t(!codeShown ? "engineSetup.chatgpt.expires" : "engineSetup.device.expires", { time: new Date(auth.expiresAt).toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" }) })}</p>
      )}
      {!stepsOnly && <p className="text-[11px] leading-relaxed text-ink-secondary">{t(browserPkce ? "engineSetup.chatgpt.security" : copy.security)}</p>}
    </div>
  );
}

/** `autoStart` begins at once; `onDone` hears the outcome so an account list can close the panel. */
export function DeviceSignIn({ instanceId, browserPkce = false, provider = "codex", autoStart = false, stepsOnly = false, onDone, onStart }: {
  instanceId: string;
  browserPkce?: boolean;
  provider?: DeviceSignInProvider;
  autoStart?: boolean;
  /** Without the small print. */
  stepsOnly?: boolean;
  onDone?: (signedIn: boolean) => void;
  /** A sign-in is starting. */
  onStart?: () => void;
}) {
  const { refreshInstances, refreshModels } = useStoreActions();
  const [auth, setAuth] = useState<DeviceSignInStatus | null>(null);
  const [busy, setBusy] = useState(autoStart);
  const started = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/instances/${encodeURIComponent(instanceId)}/auth`;
  const copy = DEVICE_SIGN_IN_COPY[provider];
  const failed = t(browserPkce ? "engineSetup.chatgpt.failed" : copy.failed);

  // The sign-in already succeeded: a failed catalog refresh must not read as a failed sign-in.
  const refresh = async () => {
    engineSignedIn(provider === "grokBuild" ? "grok_build" : provider === "minimax" ? "minimax_code" : provider,
      browserPkce ? "browser" : deviceSignInPastedBack(provider) ? "code" : "device_code");
    try { await refreshInstances(); } catch {}
    try { await refreshModels(instanceId); } catch {}
    onDone?.(true);
  };

  useEffect(() => {
    if (busy || auth?.phase !== "waiting" || !auth.flowId) return;
    const controller = new AbortController();
    const remaining = auth.expiresAt ? Date.parse(auth.expiresAt) - Date.now() : Number.NaN;
    const expiryTimer = Number.isFinite(remaining)
      ? window.setTimeout(() => { controller.abort(); setAuth(endedFlow("expired")); setError(null); }, Math.max(0, remaining))
      : null;
    const timer = window.setTimeout(() => {
      void api(`${base}/status?flowId=${encodeURIComponent(auth.flowId!)}`, { signal: controller.signal })
        .then(async ({ auth: next }: { auth: DeviceSignInStatus }) => {
          if (controller.signal.aborted) return;
          setAuth(next);
          setError(null);
          if (next.phase === "succeeded") await refresh();
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          if (deviceFlowUnavailable(cause)) {
            setAuth(unavailableFlow(cause, browserPkce));
            setError(null);
            return;
          }
          setError(cause instanceof Error ? cause.message : failed);
          setAuth({ ...auth });
        });
    }, 2000);
    return () => {
      window.clearTimeout(timer);
      if (expiryTimer !== null) window.clearTimeout(expiryTimer);
      controller.abort();
    };
  }, [auth, base, browserPkce, busy, failed, instanceId, refreshInstances, refreshModels, onDone]);

  const start = async () => {
    setBusy(true);
    setError(null);
    onStart?.();
    try {
      const { auth: next }: { auth: DeviceSignInStatus } = await api(`${base}/start`, { method: "POST" });
      setAuth(next);
      if (next.phase === "succeeded") await refresh();
      else if (browserPkce && next.phase === "waiting") {
        const link = chatgptPlanLink(next.authorizationUrl);
        if (link) await openExternalLink(link);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : failed);
    } finally { setBusy(false); }
  };

  // The server answers once the login command has taken what was pasted, so a 200 is the sign-in itself.
  const finish: PasteBackHandler = async (pasted) => {
    if (!auth?.flowId) return null;
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/complete`, { method: "POST", body: JSON.stringify({ flowId: auth.flowId, code: pasted }) });
      setAuth({ phase: "succeeded", flowId: null, authorizationUrl: null, expiresAt: null });
      await refresh();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : failed;
      // Only something that is no token at all leaves the sign-in open for another try.
      if (signInReason(cause) === "wrong_code") return message;
      if (deviceFlowUnavailable(cause)) setAuth(unavailableFlow(cause));
      else setAuth({ phase: "failed", flowId: null, authorizationUrl: null, expiresAt: null, message });
    } finally { setBusy(false); }
    return null;
  };

  const cancel = async () => {
    if (!auth?.flowId) return;
    setBusy(true);
    setError(null);
    try {
      await api(`${base}/cancel`, { method: "POST", body: JSON.stringify({ flowId: auth.flowId }) });
      setAuth({ phase: "cancelled", flowId: null, authorizationUrl: null, expiresAt: null });
      onDone?.(false);
    } catch (cause) {
      if (deviceFlowUnavailable(cause)) setAuth(unavailableFlow(cause, browserPkce));
      else setError(cause instanceof Error ? cause.message : failed);
    } finally { setBusy(false); }
  };

  useEffect(() => {
    if (!autoStart || started.current) return;
    started.current = true;
    void start();
  }, [autoStart]);

  const startLabel = busy ? t(browserPkce ? "engineSetup.chatgpt.starting" : "engineSetup.device.starting")
    : auth || error ? t("engineSetup.device.tryAgain")
    : t(browserPkce ? "engineSetup.chatgpt.start" : copy.start);

  return (
    <div className="mt-3 space-y-2" data-device-sign-in={provider} data-chatgpt-plan-sign-in={browserPkce || undefined}>
      {!browserPkce && auth?.phase !== "succeeded" && <SignInPlaceNote />}
      {auth && <DeviceSignInProgress auth={auth} browserPkce={browserPkce} provider={provider} stepsOnly={stepsOnly} busy={busy} onPasted={finish} />}
      {auth?.phase === "waiting" ? (
        <button type="button" disabled={busy} onClick={() => void cancel()} className="w-full rounded-lg bg-control px-3 py-2 text-[12px] font-medium text-ink disabled:opacity-50">
          {busy ? t("engineSetup.device.cancelling") : t("engineSetup.device.cancel")}
        </button>
      ) : auth?.phase !== "succeeded" && (
        <button type="button" disabled={busy} onClick={() => void start()} className={browserPkce ? chatgptButton : "flex w-full items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-[13px] font-semibold text-white hover:brightness-110 disabled:opacity-50"}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : browserPkce ? <CodexMark size={16} className="fill-current" /> : <LogIn size={14} />}
          {startLabel}
        </button>
      )}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {!browserPkce && provider === "codex" && (auth || !stepsOnly) && auth?.phase !== "waiting" && auth?.phase !== "succeeded" && (
        <p data-device-enable-note className="text-[12px] leading-relaxed text-ink-secondary">{t("engineSetup.device.enableNote")}</p>
      )}
    </div>
  );
}
