import { useCallback, useEffect, useRef, useState } from "react";
import { useStoreActions } from "@/state/store-select";
import { ArrowUp, Check, Copy, LoaderCircle } from "lucide-react";
import { claudeSignInLink, useClaudeSignInWay } from "@/components/ClaudeSignIn";
import { chatgptPlanLink, deviceSignInProvider, type DeviceSignInStatus } from "@/components/DeviceSignIn";
import { engineReady } from "@/components/EngineLibrary";
import { downloadLine, needsSignIn, useInstallStep } from "@/components/EngineSetup";
import { openExternalLink } from "@/lib/app-links";
import type { ConnectAiPlace } from "@/lib/analytics-allowlist";
import { connectAiStep, useConnectAiPlace, useConnectAiSteps } from "@/lib/connect-ai-events";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { plainSignIn } from "@/lib/onboarding";
import { claudeSignInOffered, watchTerminalSignIn, claudeWayFor, type ClaudeSignInWay } from "@/lib/claude-sign-in";
import { engineSignedIn } from "@/lib/product-events";
import { api, ApiError, type InstanceInfo } from "@/state/store";
import { deviceSignInLink, isDeviceSignInCode } from "../../../shared/device-sign-in";

const POLL_MS = 2_000;
const POLL_MAX_MS = 30_000;
const POLL_STALLS = 3;
const POLL_TIMEOUT_MS = 10_000;
export const PILL = "ui-button ui-button-pill ui-button-lg ui-button-primary w-[288px] max-w-full";
const QUIET_PILL = "ui-button ui-button-pill ui-button-lg w-[288px] max-w-full";

type Slot =
  | { kind: "start" }
  | { kind: "busy" }
  | { kind: "installing" }
  | { kind: "terminal" }
  | { kind: "waiting"; flowId: string; link: string | null }
  | { kind: "paste"; flowId: string }
  | { kind: "code"; flowId: string; code: string; link: string | null };

/** How the first screen's pill connects `instance`: in place for a website sign-in or an install the app does itself,
 * else through the Connect an AI dialog. */
export function pillWay(instance: InstanceInfo | undefined, way: ClaudeSignInWay = "in-app"): "install" | "sign-in" | "dialog" {
  if (instance && needsSignIn(instance) && claudeTerminal(instance, way)) return "sign-in";
  if (!instance || !plainSignIn(instance)) return "dialog";
  if (!needsSignIn(instance)) return "install";
  // A sign-in that may need its redirect pasted back, or a pairing link the pill cannot show, has no room in the pill.
  return instance.authentication?.method === "callback-url" || instance.authentication?.method === "browser-url" ? "dialog" : "sign-in";
}

function claudeTerminal(instance: InstanceInfo | undefined, way: ClaudeSignInWay): boolean {
  return Boolean(instance && claudeSignInOffered(instance, way) && claudeWayFor(instance, way) === "terminal");
}

/** One AI connected from the first screen's pill: installed (when the app installs it), signed in on the provider's
 * page, and the code pasted or shown in the same place. A finished sign-in refreshes the AIs, where the welcome's test
 * message takes over (`onSignedIn`). `place` names the first-run flow for usage analytics. */
export function useSignInPill(instance: InstanceInfo | undefined, place: ConnectAiPlace | null = null, onSignedIn?: (instanceId: string) => void) {
  const { refreshInstances, refreshModels } = useStoreActions();
  const way = useClaudeSignInWay();
  const terminal = claudeTerminal(instance, way);
  const signedIn = instance?.snapshot.authenticated === true;
  const [slot, setSlot] = useState<Slot>({ kind: "start" });
  const [error, setError] = useState<string | null>(null);
  const id = instance?.instanceId ?? "";
  const method = instance?.authentication?.method;
  const provider = deviceSignInProvider(instance?.driverKind ?? "");
  const base = `/api/instances/${encodeURIComponent(id)}`;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const done = useCallback(async (counted = true) => {
    if (counted) engineSignedIn(method === "paste-code" ? "claude" : provider,
      method === "browser-pkce" ? "browser" : method === "paste-code" ? "code" : "device_code");
    try { await refreshInstances(); } catch {}
    try { await refreshModels(id); } catch {}
    if (!live.current) return;
    setSlot({ kind: "start" });
    onSignedIn?.(id);
  }, [id, provider, method, refreshInstances, refreshModels, onSignedIn]);

  const fail = (cause: unknown) => {
    if (!live.current) return;
    setError(cause instanceof Error ? cause.message : t("engineSetup.device.failed"));
    setSlot({ kind: "start" });
  };

  const installing = downloadLine(useInstallStep(instance, slot.kind === "installing")) ?? t("engineSetup.serverInstalling");
  const install = async () => {
    setSlot({ kind: instance?.install?.server?.standalone ? "installing" : "busy" });
    setError(null);
    try {
      await api(`${base}/install`, { method: "POST" });
      try { await refreshInstances(); } catch {}
      try { await refreshModels(id); } catch {}
      if (live.current) setSlot({ kind: "start" });
    } catch (cause) { fail(cause); }
  };

  const start = async () => {
    setSlot({ kind: "busy" });
    setError(null);
    if (place) connectAiStep("sign_in_started", place, { driverKind: instance?.driverKind ?? "" });
    try {
      if (terminal) {
        try {
          await api(`${base}/auth/terminal`, { method: "POST", body: JSON.stringify({}) });
          // The CLI already reports the refused login as signed in, so its status can't say when the new one is done.
          return setSlot({ kind: signedIn ? "start" : "terminal" });
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 500 || method !== "paste-code") throw error;
        }
      }
      const { auth }: { auth: DeviceSignInStatus } = await api(`${base}/auth/start`, { method: "POST" });
      if (auth.phase === "succeeded") return void await done();
      if (auth.phase !== "waiting" || !auth.flowId) throw new Error(auth.message ?? t("engineSetup.device.failed"));
      if (method === "paste-code") {
        const link = claudeSignInLink(auth.authorizationUrl);
        if (link) await openExternalLink(link).catch(() => {});
        setSlot({ kind: "paste", flowId: auth.flowId });
      } else if (method === "browser-pkce") {
        const link = chatgptPlanLink(auth.authorizationUrl);
        if (link) await openExternalLink(link).catch(() => {});
        setSlot({ kind: "waiting", flowId: auth.flowId, link });
      } else {
        const code = isDeviceSignInCode(provider, auth.userCode) ? auth.userCode! : "";
        const link = deviceSignInLink(provider, auth.authorizationUrl, auth.userCode);
        if (link) await openExternalLink(link).catch(() => {});
        setSlot(code ? { kind: "code", flowId: auth.flowId, code, link } : { kind: "waiting", flowId: auth.flowId, link });
      }
    } catch (cause) { fail(cause); }
  };

  const submit = async (code: string) => {
    if (slot.kind !== "paste" || !code.trim()) return;
    const flowId = slot.flowId;
    setSlot({ kind: "busy" });
    setError(null);
    try {
      await api(`${base}/auth/complete`, { method: "POST", body: JSON.stringify({ flowId, code: code.trim() }) });
      await done();
    } catch (cause) {
      fail(cause);
    }
  };

  const inTerminal = slot.kind === "terminal";
  useEffect(() => {
    if (!inTerminal) return;
    if (signedIn) return void done(false);
    return watchTerminalSignIn(id, api, () => refreshInstances(), () => setSlot({ kind: "start" }));
  }, [inTerminal, signedIn, done, refreshInstances, id]);

  const polling = slot.kind === "waiting" || slot.kind === "code" ? slot.flowId : null;
  useEffect(() => {
    if (!polling) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let stalls = 0;
    let cancelled = false;
    const schedule = () => {
      if (cancelled) return;
      timer = window.setTimeout(check, Math.min(POLL_MS * 2 ** stalls, POLL_MAX_MS));
    };
    const check = () => {
      void api(`${base}/auth/status?flowId=${encodeURIComponent(polling)}`, { signal: controller.signal, timeoutMs: POLL_TIMEOUT_MS })
        .then(({ auth }: { auth: DeviceSignInStatus }) => {
          if (cancelled) return;
          if (auth.phase === "succeeded") return void done();
          if (auth.phase !== "waiting") return fail(new Error(auth.message ?? t("engineSetup.device.failed")));
          stalls = 0;
          if (isDeviceSignInCode(provider, auth.userCode)) {
            const code = auth.userCode;
            setSlot((current) => current.kind === "code" && current.flowId === polling && current.code !== code
              ? { ...current, code, link: deviceSignInLink(provider, auth.authorizationUrl, code) } : current);
          }
          schedule();
        })
        .catch((cause) => {
          if (cancelled || controller.signal.aborted) return;
          // The server named a real problem (a flow that is gone, a dead session): show its words at once. A
          // request that never came back or a dropped connection only counts as a miss and slows the poll down.
          if (cause instanceof ApiError && cause.status < 500) return fail(cause);
          stalls += 1;
          if (stalls >= POLL_STALLS) fail(new Error(t("engineSetup.device.unreachable")));
          else schedule();
        });
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      controller.abort();
    };
  }, [polling, base, done, provider]);

  return { slot, error, installing, install, start, submit, way };
}

type PillState = ReturnType<typeof useSignInPill>;

function CodeSlot({ code }: { code: string }) {
  const { state, copy } = useCopyFeedback(code);
  return (
    <div data-sign-in="code" className="flex h-9 w-[288px] max-w-full items-center justify-between rounded-[18px] border-[0.5px] border-ink/10 bg-composer pl-4 pr-1">
      <span className="font-mono text-[15px] tracking-[0.08em] text-ink">{code}</span>
      <button type="button" onClick={copy} aria-label={t("engineSetup.copy")} title={t("engineSetup.copy")}
        className="flex size-7 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.06] hover:text-ink">
        {state === "copied" ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  );
}

function PasteSlot({ name, onSubmit }: { name: string; onSubmit: (code: string) => void }) {
  const [code, setCode] = useState("");
  return (
    <form data-sign-in="paste" className="relative w-[288px] max-w-full" onSubmit={(event) => { event.preventDefault(); onSubmit(code); }}>
      <input autoFocus value={code} onChange={(event) => setCode(event.target.value)} aria-label={t("onboarding.meet.paste", { name })}
        placeholder={t("onboarding.meet.paste", { name })}
        className="h-9 w-full rounded-[18px] border-[0.5px] border-ink/10 bg-composer pl-4 pr-10 text-[14px] leading-5 text-ink placeholder:text-ink-tertiary" />
      <button type="submit" disabled={!code.trim()} aria-label={t("onboarding.meet.pasteSubmit")} title={t("onboarding.meet.pasteSubmit")}
        className="absolute right-1 top-1 flex size-7 items-center justify-center rounded-full bg-ink text-app disabled:opacity-40">
        <ArrowUp size={14} strokeWidth={2} />
      </button>
    </form>
  );
}

/** The first screen's 288×36 slot while an AI is still to connect: its one button, the field for the code a provider
 * shows, or the code to enter on the provider's page. A `quiet` pill is one of the choices under the first, and one
 * that already works (OpenCode's free backup) is used as it is once picked. */
export function SignInPill({ pill, instance, name = instance?.displayName ?? "", quiet = false, setUp = false, failed = false, waiting, onDialog, onPick }: {
  pill: PillState;
  instance: InstanceInfo | undefined;
  name?: string;
  quiet?: boolean;
  /** Its command-line app isn't here yet: the pill says Set up, not Install or Connect. */
  setUp?: boolean;
  /** Its last try failed and the reason is on screen: an install offers to try again. */
  failed?: boolean;
  /** The test message after a sign-in is under way: the pill waits with it. */
  waiting: boolean;
  onDialog: () => void;
  /** The person picked this AI. */
  onPick?: () => void;
}) {
  const { slot, installing, install, start, submit, way } = pill;
  const step = useConnectAiSteps(useConnectAiPlace());
  const look = quiet ? QUIET_PILL : PILL;
  if (waiting || slot.kind === "busy" || slot.kind === "installing" || slot.kind === "waiting" || slot.kind === "terminal") {
    const link = slot.kind === "waiting" ? slot.link : null;
    return (
      <button type="button" data-sign-in="waiting" className={look} aria-disabled={!link}
        onClick={() => link && void openExternalLink(link).catch(() => {})}>
        <LoaderCircle size={14} aria-hidden="true" className="shrink-0 animate-spin" />
        {slot.kind === "terminal" && !waiting ? t("claudeSignIn.terminal.waiting")
          : slot.kind === "installing" && !waiting ? installing : t("onboarding.meet.waiting", { name })}
      </button>
    );
  }
  if (slot.kind === "paste") return <PasteSlot name={name} onSubmit={(code) => void submit(code)} />;
  if (slot.kind === "code") return <CodeSlot code={slot.code} />;
  const action = instance && engineReady(instance) ? "use" : pillWay(instance, way);
  const label = action === "use" && instance?.driverKind !== "opencodeGo" ? t("onboarding.meet.continueWith", { name })
    : setUp && (action === "install" || action === "dialog") ? t("onboarding.meet.setUp", { name })
    : action === "install" ? failed ? t("common.tryAgain") : t("onboarding.meet.install", { name })
    : action === "sign-in" ? t("onboarding.meet.signIn", { name })
    : instance ? t("onboarding.meet.connectNamed", { name }) : t("onboarding.meet.connectAi");
  return (
    <button type="button" data-primary={quiet ? undefined : ""} data-sign-in={action} className={look}
      onClick={() => {
        step("chosen", { driverKind: instance?.driverKind ?? "" });
        onPick?.();
        if (action === "install") void install();
        else if (action === "sign-in") void start();
        else if (action === "dialog") onDialog();
      }}>
      {label}
    </button>
  );
}
