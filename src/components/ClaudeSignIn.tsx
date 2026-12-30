import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Copy, Loader2, X } from "lucide-react";
import { useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { api, ApiError, type InstanceInfo } from "@/state/store";
import { t } from "@/lib/i18n";
import { openExternalLink } from "@/lib/app-links";
import { useCopyFeedback } from "@/lib/copy-text";
import { cn } from "@/lib/cn";
import { CopySignInLink, opensLinkLater, SignInPlaceNote, useRemoteSignInPlace } from "./SignInPlace";
import { engineSignedIn } from "@/lib/product-events";
import {
  claudeRenewalDue, claudeRenewalText, claudeSignInCommand, claudeSignInEndsText, claudeSignInWay, claudeWayFor, watchTerminalSignIn, type ClaudeSignInWay,
} from "@/lib/claude-sign-in";
import { openKeySettings } from "./keys/key-focus";
import { signInInterrupted, type DeviceSignInStatus } from "./DeviceSignIn";

const SIGN_IN_HOSTS = ["claude.com", "claude.ai", "console.anthropic.com", "platform.claude.com"];
const STATUS_POLL_MS = 4_000;

/**
 * Security: never turn arbitrary process output into a link; only Anthropic's own sign-in pages over https. The server
 * applies the same rule first.
 */
export function claudeSignInLink(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const trusted = SIGN_IN_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
    return url.protocol === "https:" && trusted && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Anthropic's code is long (`code#state`); a short or digits-only one is the login code Claude emails, which belongs on
 * Claude's own page. */
export function looksLikeEmailedCode(value: string): boolean {
  const code = value.trim();
  return code.length > 0 && (code.length < 8 || /^\d{1,8}$/.test(code));
}

/** How this viewer signs Claude in. The desktop app showing another place's page never offers the terminal, whatever
 * the server said: this computer's terminal would sign in this computer, not that place. */
export function useClaudeSignInWay(): ClaudeSignInWay {
  const way = useStoreSelector((state) => claudeSignInWay(state.claudeSignIn));
  return useRemoteSignInPlace() ? "in-app" : way;
}

function ended(phase: "expired" | "failed", message?: string): DeviceSignInStatus {
  return { phase, flowId: null, authorizationUrl: null, expiresAt: null, ...(message ? { message } : {}) };
}

const errorText = (cause: unknown, fallback: string) => cause instanceof Error && cause.message ? cause.message : fallback;

function ApiKeyLink() {
  const dispatch = useStoreDispatch();
  if (typeof window !== "undefined" && window.ogb?.remoteClient?.active === true) return null;
  return (
    <button type="button" data-claude-api-key="" onClick={() => dispatch(openKeySettings("anthropic"))}
      className="cursor-pointer text-[12px] font-medium text-accent-text hover:underline">
      {t("claudeSignIn.apiKey")}
    </button>
  );
}

function CancelButton({ disabled = false, onClick }: { disabled?: boolean; onClick: () => void }) {
  return <button type="button" disabled={disabled} onClick={onClick} className="ui-button ui-button-ghost">{t("common.cancel")}</button>;
}

function CopyCommand({ command }: { command: string }) {
  const { state, copy } = useCopyFeedback(command);
  return (
    <div className="mt-1 flex min-w-0 items-center gap-1.5 rounded-lg border border-hairline/50 bg-app px-2 py-1.5">
      <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-secondary" title={command}>{command}</code>
      <button type="button" onClick={copy} aria-label={t("engineSetup.copyCommand")} title={t("engineSetup.copyCommand")}
        className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[12px] font-medium text-ink-secondary hover:bg-ink/[0.06] hover:text-ink">
        {state === "copied" ? <Check size={12} aria-hidden="true" /> : state === "failed" ? <X size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
        {t(state === "copied" ? "engineSetup.copied" : state === "failed" ? "common.copyFailed" : "engineSetup.copy")}
      </button>
    </div>
  );
}

/** What the sign-in looks like from outside, so a renewal is told apart from the sign-in it replaces. */
const signInMark = (instance: InstanceInfo) =>
  `${instance.snapshot.authenticated === true}|${instance.snapshot.account?.email ?? ""}|${instance.snapshot.account?.signInEndsAt ?? ""}`;

/** At the computer itself: its own terminal runs `claude auth login`, and Anthropic's page finishes it; nothing of the
 * sign-in passes through the app, which only watches for the account to show up. */
function TerminalSignIn({ instance, stepsOnly, onDone, onStart }: { instance: InstanceInfo; stepsOnly: boolean; onDone?: (signedIn: boolean) => void; onStart?: () => void }) {
  const { refreshInstances } = useStoreActions();
  const [waiting, setWaiting] = useState<"opening" | "waiting" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const before = useRef("");
  const command = claudeSignInCommand(instance);
  const mark = signInMark(instance);
  const finished = waiting === "waiting" && instance.snapshot.authenticated === true && mark !== before.current;

  useEffect(() => {
    if (!finished) return;
    setWaiting(null);
    onDone?.(true);
  }, [finished]);

  useEffect(() => {
    if (waiting !== "waiting") return;
    return watchTerminalSignIn(instance.instanceId, api, () => refreshInstances(), () => setWaiting(null));
  }, [waiting, refreshInstances, instance.instanceId]);

  const open = async () => {
    setWaiting("opening");
    setError(null);
    before.current = mark;
    onStart?.();
    try {
      await api(`/api/instances/${encodeURIComponent(instance.instanceId)}/auth/terminal`, { method: "POST", body: JSON.stringify({}) });
      setWaiting("waiting");
    } catch (cause) {
      setError(errorText(cause, t("claudeSignIn.terminal.failed")));
      setWaiting(null);
    }
  };

  return (
    <div data-claude-sign-in="terminal" className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {waiting === "waiting"
          ? <p role="status" className="flex items-center gap-1.5 text-[13px] text-ink-secondary">
              <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />{t("claudeSignIn.terminal.waiting")}
            </p>
          : <button type="button" data-claude-terminal="" disabled={waiting === "opening"} onClick={() => void open()} className="ui-button ui-button-primary">
              {waiting === "opening" ? t("claudeSignIn.terminal.opening") : t("claudeSignIn.terminal.start")}
            </button>}
        {onDone && <CancelButton onClick={() => { setWaiting(null); onDone(false); }} />}
      </div>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {command && <div>
        <p className="text-[12px] text-ink-secondary">{t(instance.claudeAccount?.signInShell === "powershell" ? "engineSetup.powerShell" : "claudeSignIn.terminal.anyTerminal")}</p>
        <CopyCommand command={command} />
      </div>}
      {!stepsOnly && <ApiKeyLink />}
    </div>
  );
}

function SmallPrint({ cloud }: { cloud: boolean }) {
  const [before, after = ""] = t(cloud ? "claudeSignIn.inApp.smallPrintCloud" : "claudeSignIn.inApp.smallPrint").split("{command}");
  return <p className="text-[12px] leading-relaxed text-ink-tertiary">{before}<code className="font-mono">claude auth login</code>{after}</p>;
}

/** Away from the computer: the server runs `claude auth login` there, the person signs in on Claude's page, and the code
 * Claude shows is pasted back. Security: the code goes to that command once; it is never logged, stored or shown again. */
function InAppSignIn({ instance, own, stepsOnly, onDone, onStart }: {
  instance: InstanceInfo; own: boolean; stepsOnly: boolean; onDone?: (signedIn: boolean) => void; onStart?: () => void;
}) {
  const { refreshInstances, refreshModels } = useStoreActions();
  const cloud = useStoreSelector((state) => state.config?.cloudHome === true);
  const instanceId = instance.instanceId;
  const [auth, setAuth] = useState<DeviceSignInStatus | null>(null);
  const [code, setCode] = useState("");
  const [output, setOutput] = useState<readonly string[]>([]);
  const [details, setDetails] = useState(false);
  const [busy, setBusy] = useState<"start" | "finish" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId(), hintId = useId(), detailsId = useId();
  const base = `/api/instances/${encodeURIComponent(instanceId)}/${own ? "own-auth" : "auth"}`;
  const link = claudeSignInLink(auth?.authorizationUrl);
  const flowId = auth?.phase === "waiting" ? auth.flowId : null;
  const remotePlace = useRemoteSignInPlace();

  const succeeded = async () => {
    setAuth({ phase: "succeeded", flowId: null, authorizationUrl: null, expiresAt: null });
    engineSignedIn("claude", "code");
    // The sign-in already succeeded: a failed catalog refresh must not read as a failed sign-in.
    try { await refreshInstances(); } catch {}
    try { await refreshModels(instanceId); } catch {}
    onDone?.(true);
  };

  useEffect(() => {
    if (auth?.phase !== "waiting" || !auth.expiresAt) return;
    const remaining = Date.parse(auth.expiresAt) - Date.now();
    if (!Number.isFinite(remaining)) return;
    const timer = window.setTimeout(() => setAuth(ended("expired")), Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [auth]);

  useEffect(() => {
    if (!flowId) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void api(`${base}/status?flowId=${encodeURIComponent(flowId)}`).then(({ auth: next }: { auth: DeviceSignInStatus }) => {
        if (stopped) return;
        if (Array.isArray(next.output)) setOutput(next.output);
        if (next.phase === "expired") setAuth((current) => current?.flowId === flowId ? ended("expired") : current);
      }).catch(() => {});
    }, STATUS_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [flowId, base]);

  const start = async () => {
    setBusy("start");
    setError(null);
    setCode("");
    setOutput([]);
    onStart?.();
    try {
      const { auth: next }: { auth: DeviceSignInStatus } = await api(`${base}/start`, { method: "POST" });
      if (next.phase === "succeeded") return await succeeded();
      setAuth(next);
      if (Array.isArray(next.output)) setOutput(next.output);
      const opened = claudeSignInLink(next.authorizationUrl);
      if (opened && opensLinkLater()) await openExternalLink(opened).catch(() => {});
    } catch (cause) {
      setError(errorText(cause, t("engineSetup.device.interrupted")));
    } finally {
      setBusy(null);
    }
  };

  // The server ends the flow once Claude Code accepts the code, so a 200 here is the sign-in itself.
  const finish = async () => {
    const sent = code.trim();
    if (!flowId || !sent) return;
    setCode("");
    setBusy("finish");
    setError(null);
    try {
      await api(`${base}/complete`, { method: "POST", body: JSON.stringify({ flowId, code: sent }) });
      await succeeded();
    } catch (cause) {
      const message = errorText(cause, t("engineSetup.device.interrupted"));
      if (signInInterrupted(cause)) return setAuth(ended("failed", t("engineSetup.device.interrupted")));
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) return setAuth(ended("expired"));
      // A code Claude Code refused ends the flow; one it never took (a typo) leaves it open to try again.
      const still = await api(`${base}/status?flowId=${encodeURIComponent(flowId)}`)
        .then(({ auth: next }: { auth: DeviceSignInStatus }) => next.phase === "waiting" ? "waiting" : signInInterrupted(next) ? "gone" : "ended")
        .catch((statusCause: unknown) => signInInterrupted(statusCause) ? "gone" : "ended");
      if (still === "waiting") setError(message);
      else setAuth(ended("failed", still === "gone" ? t("engineSetup.device.interrupted") : message));
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    setBusy("cancel");
    setError(null);
    setCode("");
    if (flowId) {
      try {
        await api(`${base}/cancel`, { method: "POST", body: JSON.stringify({ flowId }) });
      } catch { /* The flow is gone either way. */ }
    }
    setAuth(null);
    setBusy(null);
    onDone?.(false);
  };

  if (auth?.phase === "succeeded") {
    return <p role="status" data-claude-sign-in="in-app" className="mt-3 text-[12px] text-success">{t("engineSetup.claude.connected")}</p>;
  }

  const outcome = auth?.phase === "expired" ? t("claudeSignIn.inApp.expired")
    : auth?.phase === "failed" ? auth.message || t("engineSetup.device.interrupted")
    : flowId && !link ? t("engineSetup.claude.invalidChallenge") : null;
  const emailedCode = looksLikeEmailedCode(code);
  const openLabel = busy === "start" ? t("engineSetup.claude.starting") : t("accounts.claude.openAgain");
  let step1: ReactNode = <button type="button" data-claude-open="" disabled={busy !== null} onClick={() => void start()} className="ui-button ui-button-primary">{openLabel}</button>;
  if (flowId && link) {
    step1 = (
      <a href={link} target="_blank" rel="noopener noreferrer" data-claude-open="" className="ui-button" onClick={(event) => {
        if (window.ogb?.openExternal) { event.preventDefault(); void openExternalLink(link); }
      }}>{openLabel}</a>
    );
  }
  return (
    <div data-claude-sign-in="in-app" className="mt-3 space-y-3">
      {outcome && <p role={flowId ? "alert" : "status"} className={cn("text-[12px]", flowId ? "text-danger" : "text-ink-secondary")}>{outcome}</p>}
      {!outcome && <SignInPlaceNote />}
      <div className="flex flex-wrap items-center gap-2">
        {step1}
        {remotePlace && flowId && link && <CopySignInLink link={link} />}
        {(flowId || onDone) && <CancelButton disabled={busy !== null} onClick={() => void cancel()} />}
      </div>
      {flowId && link && (
        <form data-claude-code="" className="space-y-1.5" onSubmit={(event) => { event.preventDefault(); void finish(); }}>
          <label className="block text-[12px] font-medium text-ink" htmlFor={fieldId}>{t("claudeSignIn.inApp.code")}</label>
          <div className="flex gap-2">
            <input id={fieldId} value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" spellCheck={false} autoFocus
              aria-describedby={emailedCode ? hintId : undefined}
              className="min-w-0 flex-1 rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 font-mono text-[13px] text-ink outline-none focus:border-accent-border" />
            <button type="submit" disabled={busy !== null || code.trim().length < 8 || emailedCode} className="ui-button ui-button-primary shrink-0">
              {busy === "finish" ? t("engineSetup.claude.finishing") : t("claudeSignIn.inApp.finish")}
            </button>
          </div>
          {emailedCode && <p id={hintId} role="status" className="text-[12px] leading-relaxed text-warning">{t("accounts.claude.emailCode")}</p>}
        </form>
      )}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {!stepsOnly && <>
        <SmallPrint cloud={cloud} />
        <div className="flex flex-wrap items-center gap-3">
          {output.length > 0 && (
            <button type="button" aria-expanded={details} aria-controls={detailsId} onClick={() => setDetails((open) => !open)}
              className="flex items-center gap-1 text-[12px] font-medium text-ink-secondary hover:text-ink">
              {t("engineSetup.details")}
              <ChevronDown size={12} aria-hidden="true" className={cn("transition-transform duration-[120ms] motion-reduce:transition-none", details && "rotate-180")} />
            </button>
          )}
          {!own && <ApiKeyLink />}
        </div>
        {output.length > 0 && (
          <pre id={detailsId} hidden={!details} data-claude-output=""
            className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-2.5 py-2 font-mono text-[12px] leading-4 text-ink-secondary">
            {output.join("\n")}
          </pre>
        )}
      </>}
    </div>
  );
}

/** Claude's sign-in for one account: in the computer's own terminal for a person at that computer, otherwise the two
 * steps on this page. A person's own sign-in on a Team Cloud is always the two steps. */
export function ClaudeSignIn({ instance, own = false, stepsOnly = false, onDone, onStart }: {
  instance: InstanceInfo;
  /** The person's own sign-in on a Team Cloud, never the team's. */
  own?: boolean;
  /** Without the small print, what the command prints and the way to an API key. */
  stepsOnly?: boolean;
  onDone?: (signedIn: boolean) => void;
  /** A sign-in is starting. */
  onStart?: () => void;
}) {
  const way = useClaudeSignInWay();
  return own || claudeWayFor(instance, way) === "in-app"
    ? <InAppSignIn instance={instance} own={own} stepsOnly={stepsOnly} onDone={onDone} onStart={onStart} />
    : <TerminalSignIn instance={instance} stepsOnly={stepsOnly} onDone={onDone} onStart={onStart} />;
}

/** When a signed-in Claude account's sign-in ends, and what kind of sign-in it is. */
export function ClaudeSignInFacts({ account, className }: { account: InstanceInfo["snapshot"]["account"]; className?: string }) {
  const ends = account?.method === "token" || account?.method === "api-key" ? null : claudeSignInEndsText(account?.signInEndsAt);
  if (!ends && account?.method !== "token") return null;
  return (
    <div data-claude-facts="" className={cn("space-y-1 text-[12px] leading-relaxed text-ink-secondary", className)}>
      {ends && <p>{ends}</p>}
      {account?.method === "token" && <p>{t("claudeSignIn.token")}</p>}
    </div>
  );
}

/** Shown in the last week before a Claude sign-in ends, and after; Sign in again runs this viewer's sign-in. */
export function ClaudeRenewal({ account, onSignIn, now = Date.now(), className }: {
  account: InstanceInfo["snapshot"]["account"]; onSignIn: () => void; now?: number; className?: string;
}) {
  const days = claudeRenewalDue(account, now);
  if (days === null) return null;
  return (
    <div data-claude-renewal={days} className={cn("flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline/50 px-3 py-2", className)}>
      <p role="status" className="text-[13px] text-ink">{claudeRenewalText(days)}</p>
      <button type="button" onClick={onSignIn} className="ui-button ui-button-sm">{t("claudeSignIn.renewal.action")}</button>
    </div>
  );
}
