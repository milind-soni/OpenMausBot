import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, PlugZap, RefreshCw, X } from "lucide-react";

import { SIGN_IN_WATCH_MS } from "../../shared/connect-link";
import { FIRST_HOUR_OFFER_KEY } from "../../shared/person-wait";
import { api, type Bot, type Message } from "@/state/store";
import { ApiError } from "@/state/api";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { reserveConnectionPage, reusableConnectionUrl, type PendingAuthorization } from "@/lib/connector-oauth";
import { preloadConnectedApps } from "@/lib/connected-apps";
import { accountAliasTaken, requiresAccountAlias } from "@/lib/connector-status";
import { mcpSignInLink } from "@/lib/mcp-sign-in";
import { cn } from "@/lib/cn";
import { useAskPrimary, ASK_QUIET_BUTTON, AskCard, AskSettledLine } from "./AskCard";
import { CardHint } from "./CardHint";
import { ConnectorAlsoUseful } from "./ConnectorAlsoUseful";
import { GithubChatCard } from "./github/GithubChatCard";

const STATUS_CHECK_MS = 4_000;

type ConnectorCardProps = { botId: string; color?: Bot["color"]; threadId: string; message: Message; onSettled?: () => void };

export function ConnectorCard(props: ConnectorCardProps) {
  return props.message.connector?.source === "github" ? <GithubChatCard {...props} /> : <AppConnectorCard {...props} />;
}

function AppConnectorCard({ botId, color, threadId, message, onSettled }: ConnectorCardProps) {
  const connector = message.connector!;
  const gone = connector.dismissed || connector.superseded;
  const isMcp = connector.source === "mcp";
  const signedOut = connector.signedOut === true;
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const primary = useAskPrimary(color);
  const [localError, setLocalError] = useState<string | { key: LocaleKey } | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [authorization, setAuthorization] = useState<(PendingAuthorization & { target: string }) | null>(null);
  const [label, setLabel] = useState("");
  const polling = useRef(false);
  const opening = useRef<ReturnType<typeof reserveConnectionPage> | null>(null);
  const dismissingRef = useRef(false);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  const endpoint = `/api/bots/${encodeURIComponent(botId)}/connector-cards/${encodeURIComponent(message.id)}`;
  const target = `${endpoint}?threadId=${encodeURIComponent(threadId)}`;
  const currentTarget = useRef(target);
  currentTarget.current = target;
  const pendingAuthorization = authorization?.target === target && connector.status !== "failed" && connector.status !== "connected" && !gone
    ? authorization : null;
  const authorizationUrl = reusableConnectionUrl(pendingAuthorization);
  useEffect(() => {
    setBusy(false);
    dismissingRef.current = false;
    setDismissing(false);
    setLocalError(null);
    setRefusal(null);
    setAuthorization(null);
    setLabel("");
    return () => {
      opening.current?.cancel();
      opening.current = null;
    };
  }, [target, gone]);
  const checkStatus = useCallback(async () => {
    const result = await api(`${endpoint}/status?threadId=${encodeURIComponent(threadId)}`);
    return Boolean(result.connected);
  }, [endpoint, threadId]);

  useEffect(() => {
    if (connector.status !== "authorizing" || gone) return;
    let live = true;
    polling.current = true;
    const startedAt = Date.now();
    const check = () => {
      if (!live || !polling.current) return;
      void checkStatus()
        .then((connected) => {
          if (!live) return;
          if (connected) {
            polling.current = false;
            onSettledRef.current?.();
          }
        })
        .catch(() => {});
    };
    const timer = setInterval(() => {
      if (Date.now() - startedAt >= SIGN_IN_WATCH_MS) clearInterval(timer);
      else check();
    }, STATUS_CHECK_MS);
    const onReturn = () => {
      if (document.visibilityState === "visible") check();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      live = false;
      polling.current = false;
      clearInterval(timer);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [checkStatus, gone, connector.status]);

  const waited = useRef(false);
  useEffect(() => {
    if (connector.status === "connected" && waited.current && !isMcp) void preloadConnectedApps(true).catch(() => {});
    waited.current = connector.status === "authorizing";
  }, [connector.status, isMcp]);

  if (gone) return null;

  const connect = async (alias?: string) => {
    if (busy || dismissing || dismissingRef.current || opening.current) return;
    const launch = reserveConnectionPage();
    opening.current = launch;
    const isCurrent = () => opening.current === launch && currentTarget.current === target;
    setBusy(true);
    setLocalError(null);
    setRefusal(null);
    try {
      const reusableUrl = alias ? null : reusableConnectionUrl(pendingAuthorization);
      const createdAt = reusableUrl ? pendingAuthorization!.createdAt : Date.now();
      const result = reusableUrl ? { url: reusableUrl } : await api(`${endpoint}/authorize`, {
          method: "POST",
          body: JSON.stringify(alias ? { threadId, alias } : { threadId }),
        });
      if (!isCurrent() || ("connected" in result && result.connected === true)) return;
      const url = mcpSignInLink(typeof result.url === "string" ? result.url : null);
      if (!url) throw new Error(t("connectors.invalidAuthorizationUrl"));
      setAuthorization({ target, url, createdAt });
      if (!await launch.open(url) && isCurrent()) {
        setLocalError({ key: "connectors.card.popupBlocked" });
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (isMcp && error instanceof ApiError && error.status === 409) setRefusal(error.message);
      else setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      launch.cancel();
      if (isCurrent()) {
        opening.current = null;
        setBusy(false);
      }
    }
  };

  const resume = async () => {
    const targetAtStart = target;
    const settle = onSettled;
    setBusy(true);
    setLocalError(null);
    try {
      await api(`${endpoint}/resume`, { method: "POST", body: JSON.stringify({ threadId }) });
      settle?.();
    } catch (error) {
      if (currentTarget.current === targetAtStart) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentTarget.current === targetAtStart) setBusy(false);
    }
  };

  const dismiss = async () => {
    if (dismissingRef.current) return;
    const targetAtStart = target;
    const settle = onSettled;
    opening.current?.cancel();
    opening.current = null;
    setBusy(false);
    setAuthorization(null);
    dismissingRef.current = true;
    setDismissing(true);
    setLocalError(null);
    try {
      await api(`${endpoint}/dismiss`, { method: "POST", body: JSON.stringify({ threadId }) });
      settle?.();
    } catch (error) {
      if (currentTarget.current === targetAtStart) setLocalError(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentTarget.current === targetAtStart) {
        dismissingRef.current = false;
        setDismissing(false);
      }
    }
  };

  const connected = connector.status === "connected";
  const authorizing = connector.status === "authorizing";
  const error = localError ?? connector.error;
  const stopped = connector.stopped === true;
  const errorText = typeof error === "string" ? error : "";
  const labelNeeded = !authorizing && (requiresAccountAlias(errorText) || accountAliasTaken(errorText));

  if (stopped && !connected) {
    return (
      <AskSettledLine icon={<X size={13} />} ariaLabel={connector.label}>
        <span className="text-ink-secondary">{connector.label}</span>
        <span> · {t("chat.turnStopped")}</span>
      </AskSettledLine>
    );
  }

  if (connected) {
    return (
      <AskSettledLine
        ariaLabel={connector.label}
        action={!connector.resumed && !stopped && !signedOut && (
          <button type="button" onClick={() => void resume()} disabled={busy} className={cn(ASK_QUIET_BUTTON, "text-accent-text")}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            {t("connectors.card.continueTask")}
          </button>
        )}
        detail={error && <p role="alert" className="ms-[19px] mt-1 text-[12px] text-danger">{typeof error === "string" ? error : t(error.key)}</p>}
      >
        <span className="text-ink-secondary" title={signedOut ? undefined : connector.resumed ? t("connectors.card.resumed") : t("connectors.card.paused")}>
          {connector.label}
        </span>
        <span> · {t("connectors.card.connected")}{signedOut ? "" : connector.resumed ? ` · ${t("connectors.card.continuing")}` : stopped ? ` · ${t("chat.turnStopped")}` : ""}</span>
      </AskSettledLine>
    );
  }

  return (
    <AskCard
      tour="connector"
      ariaLabel={connector.label}
      stays={!signedOut && !connector.resumeKey.startsWith(FIRST_HOUR_OFFER_KEY)}
      icon={<PlugZap size={15} />}
      title={isMcp ? t("connectors.card.signInTo", { label: connector.label }) : connector.label}
      explanation={connector.description}
      onDismiss={() => void dismiss()}
      dismissLabel={t("connectors.card.notNow")}
      footer={
        <>
          <span className="me-auto flex min-w-0 items-center gap-1.5 text-[12px] text-ink-tertiary">
            {authorizing && <Loader2 size={12} className="shrink-0 animate-spin" />}
            {t(authorizing ? "connectors.card.waiting" : signedOut ? "connectors.card.signedOut" : "connectors.card.requested")}
          </span>
          <button
            type="button"
            onClick={() => void connect(labelNeeded ? label.trim() : undefined)}
            disabled={busy || dismissing || (labelNeeded && !label.trim())}
            {...primary}
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : authorizing ? <RefreshCw size={14} /> : <PlugZap size={14} />}
            {authorizing
              ? t("connectors.card.openAgain")
              : connector.status === "failed"
                ? t("connectors.card.tryAgain")
                : t(signedOut ? "connectors.action.reconnect" : isMcp ? "connectors.card.signIn" : "connectors.card.connectSecurely")}
          </button>
        </>
      }
    >
      {!signedOut && <CardHint id="spot.connector" />}
      <p className="text-[12px] text-ink-tertiary">{t(isMcp ? "connectors.card.mcpSignInHint" : "connectors.card.signInHint")}</p>
      {refusal && <p role="status" className="mt-1.5 text-[12px] text-ink-secondary">{refusal}</p>}
      {labelNeeded ? (
        <form
          className="mt-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (label.trim()) void connect(label.trim());
          }}
        >
          <p role="alert" className="text-[12px] text-danger">
            {t(requiresAccountAlias(errorText) ? "connectors.aliasNeeded" : "connectors.aliasTaken")}
          </p>
          <input
            value={label}
            maxLength={64}
            onChange={(event) => setLabel(event.target.value)}
            placeholder={t("connectors.aliasPlaceholder")}
            aria-label={t("connectors.aliasAriaAnother", { service: connector.label })}
            className="mt-1.5 h-8 w-full rounded-full bg-inset px-3 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none focus:ring-1 focus:ring-accent"
          />
        </form>
      ) : error && <p role="alert" className="mt-1.5 text-[12px] text-danger">{typeof error === "string" ? error : t(error.key)}</p>}
      {authorizationUrl && (
        <a href={authorizationUrl} target="_blank" rel="noopener noreferrer" onClick={(event) => {
          if (!reusableConnectionUrl(pendingAuthorization)) {
            event.preventDefault();
            void connect();
          }
        }} className="mt-1.5 inline-block text-[12px] text-accent-text underline underline-offset-2">
          {t("connectors.openAuthorizationPage")}
        </a>
      )}
      {!isMcp && !signedOut && <ConnectorAlsoUseful botId={botId} slug={connector.slug} />}
    </AskCard>
  );
}
