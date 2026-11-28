import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { appCatalogMemory } from "@/lib/app-catalog-cache";
import { connectorStatusMemory, preloadConnectedApps } from "@/lib/connected-apps";
import { accountToReconnect, hasActiveConnection } from "@/lib/connector-status";
import { ApiError, api } from "@/state/api";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { AppDocument } from "../../../shared/app";
import {
  RPC_HOST_REFUSED,
  type AppRpcMethod,
  type PageRpcMethod,
  type PluginRpcMethod,
} from "../../../shared/app-frame/bridge";
import type { UiPluginInstallResponse } from "../../../shared/ui-plugins";
import { AppTileView, type AppTileActions } from "../AppTile";
import { AppFrame, type AppFrameHandle } from "../app/AppFrame";
import { OFFLINE_ERROR, type AppRpcOutcome } from "../app/app-api";
import type { ToolkitCard } from "../ServiceIcon";

interface PluginLoadError {
  code?: string;
  message: string;
}

function parseLoadError(error: unknown, fallback: string): PluginLoadError {
  if (error instanceof ApiError) {
    const code = typeof error.body?.code === "string" ? error.body.code : undefined;
    const message = typeof error.body?.error === "string" && error.body.error.trim()
      ? error.body.error
      : error.message || fallback;
    return { ...(code ? { code } : {}), message };
  }
  return { message: fallback };
}

function fallbackCardFor(slug: string): ToolkitCard {
  const fromCatalog = appCatalogMemory()?.cards.find((card) => card.slug === slug);
  if (fromCatalog) return fromCatalog;
  return {
    slug,
    label: slug.charAt(0).toUpperCase() + slug.slice(1),
    blurb: "",
    logo: null,
    domain: slug === "notion" ? "notion.so" : null,
  };
}

export function PluginPage({ botId, pluginId }: { botId: string; pluginId: string }) {
  const dispatch = useStoreDispatch();
  const pluginsOpen = useStoreSelector((state) => state.pluginsOpen);
  const frameHandle = useRef<AppFrameHandle | null>(null);

  const [doc, setDoc] = useState<AppDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<PluginLoadError | null>(null);
  const [connectorState, setConnectorState] = useState<{
    key: string;
    checked: boolean;
    missing: { slug: string; reconnect: boolean } | null;
  }>({ key: "", checked: false, missing: null });
  const [reloadTick, setReloadTick] = useState(0);

  const inspectConnectors = useCallback(
    (
      required: readonly string[],
      services: Record<string, { connected?: boolean; accounts?: Array<{ status: string }> }> | undefined,
    ) => {
      if (!services) return null;
      for (const slug of required) {
        const entry = services[slug];
        if (!hasActiveConnection(entry as never)) {
          return { slug, reconnect: Boolean(accountToReconnect(entry as never)) };
        }
      }
      return null;
    },
    [],
  );

  const loadDocument = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const nextDoc = await api<AppDocument>(
        `/api/ui-plugins/${encodeURIComponent(pluginId)}/document?botId=${encodeURIComponent(botId)}`,
        { signal },
      );
      if (signal?.aborted) return;
      const required = nextDoc.can.pluginConnectors ?? [];
      const key = `${pluginId}:${required.join("\0")}`;
      if (required.length === 0) {
        setConnectorState({ key, checked: true, missing: null });
      } else {
        const cached = connectorStatusMemory();
        if (cached?.authoritative) {
          setConnectorState({
            key,
            checked: true,
            missing: inspectConnectors(required, cached.services as never),
          });
        } else {
          setConnectorState({ key, checked: false, missing: null });
        }
      }
      setDoc(nextDoc);
    } catch (err) {
      if (signal?.aborted) return;
      setDoc(null);
      setError(parseLoadError(err, "Couldn’t load this interface plugin."));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [botId, pluginId, inspectConnectors]);

  useEffect(() => {
    const controller = new AbortController();
    void loadDocument(controller.signal);
    return () => controller.abort();
  }, [loadDocument, reloadTick]);

  const requiredConnectors = useMemo(() => doc?.can.pluginConnectors ?? [], [doc]);
  const connectorsKey = `${pluginId}:${requiredConnectors.join("\0")}`;

  useEffect(() => {
    if (requiredConnectors.length === 0 || pluginsOpen) {
      return;
    }

    let active = true;
    void preloadConnectedApps(true).then(({ services, authoritative, refused }) => {
      if (!active) return;
      if (!authoritative || refused) {
        setConnectorState({ key: connectorsKey, checked: true, missing: null });
        return;
      }
      setConnectorState({
        key: connectorsKey,
        checked: true,
        missing: inspectConnectors(requiredConnectors, services as never),
      });
    });
    return () => {
      active = false;
    };
  }, [requiredConnectors, connectorsKey, pluginsOpen, inspectConnectors]);

  const installAndReload = async () => {
    setInstalling(true);
    setError(null);
    try {
      await api<UiPluginInstallResponse>(`/api/ui-plugins/${encodeURIComponent(pluginId)}/install`, {
        method: "POST",
      });
      setReloadTick((n) => n + 1);
    } catch (err) {
      setError(parseLoadError(err, "Couldn’t install this interface plugin."));
    } finally {
      setInstalling(false);
    }
  };

  const callPluginRpc = useCallback(
    async (
      method: AppRpcMethod | PageRpcMethod | PluginRpcMethod,
      params: Record<string, unknown>,
    ): Promise<AppRpcOutcome> => {
      try {
        const result = await api<unknown>(
          `/api/bots/${encodeURIComponent(botId)}/ui-plugins/${encodeURIComponent(pluginId)}/rpc`,
          {
            method: "POST",
            body: JSON.stringify({ method, params }),
          },
        );
        return { ok: true, result };
      } catch (err) {
        if (!(err instanceof ApiError)) return { ok: false, status: 0, error: OFFLINE_ERROR };
        const body = err.body && typeof err.body === "object" ? err.body : {};
        const given = body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : null;
        const code = given && typeof given.code === "number" && Number.isInteger(given.code) ? given.code : RPC_HOST_REFUSED;
        return {
          ok: false,
          status: err.status,
          error: {
            code,
            message: err.message || "The plugin host refused this.",
            ...(given && given.data !== undefined ? { data: given.data } : {}),
          },
        };
      }
    },
    [botId, pluginId],
  );

  const openApps = () => dispatch({ type: "togglePlugins", open: true, surface: "apps" });
  const doNothing = () => undefined;
  const tileActions: AppTileActions = {
    connect: openApps,
    openUrl: openApps,
    toggleAlias: openApps,
    setAliasDraft: doNothing,
    aliasRequired: doNothing,
    changeBots: doNothing,
    disconnect: doNothing,
    openBotApps: doNothing,
  };

  const connectorsChecked = requiredConnectors.length === 0 || (connectorState.key === connectorsKey && connectorState.checked);
  const missingConnector = connectorState.key === connectorsKey ? connectorState.missing : null;

  if ((loading && !doc) || (doc && !connectorsChecked)) {
    return (
      <div data-ui-interface-layout={`plugin:${pluginId}`} className="flex h-full w-full items-start justify-center px-5 pt-18">
        <div role="status" className="flex items-center gap-2.5 rounded-xl border border-hairline bg-card px-4 py-3 text-[13px] text-ink-secondary">
          <Loader2 size={15} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
          <span>Loading interface…</span>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div data-ui-interface-layout={`plugin:${pluginId}`} className="flex h-full w-full items-start justify-center px-5 pt-18">
        <div role="alert" className="flex max-w-md flex-col gap-3 rounded-xl border border-hairline bg-card p-5">
          <p className="text-[15px] font-medium text-ink">{error.message}</p>
          <div className="flex flex-wrap items-center gap-2">
            {error.code === "plugin_not_installed" && (
              <button
                type="button"
                disabled={installing}
                className="ui-button ui-button-md ui-button-pill"
                onClick={() => void installAndReload()}
              >
                {installing ? "Installing…" : "Install"}
              </button>
            )}
            <button
              type="button"
              disabled={installing}
              className="ui-button ui-button-md ui-button-pill"
              onClick={() => setReloadTick((n) => n + 1)}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (missingConnector) {
    const card = fallbackCardFor(missingConnector.slug);
    return (
      <div data-ui-interface-layout={`plugin:${pluginId}`} className="flex h-full w-full items-start justify-center px-5 pt-18">
        <div data-ui-plugin-connect={missingConnector.slug} className="flex w-full max-w-md flex-col gap-3">
          {missingConnector.reconnect ? (
            <div role="status" className="flex flex-col gap-3 rounded-xl border border-hairline bg-card p-5">
              <p className="text-[15px] font-medium text-ink">{card.label} needs to be reconnected</p>
              <p className="text-[13px] leading-[18px] text-ink-secondary">
                Reconnect {card.label} in Apps to use this interface.
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button type="button" className="ui-button ui-button-md ui-button-pill" onClick={openApps}>
                  Open Apps
                </button>
              </div>
            </div>
          ) : (
            <AppTileView
              card={card}
              serviceStatus={{ connected: false }}
              pendingUrl={undefined}
              aliasDraft={null}
              busy={false}
              configured
              inventoryPhase="ready"
              mode={appCatalogMemory()?.mode ?? "managed"}
              policy={undefined}
              usedBy={[]}
              limited={[]}
              canChangeBots={false}
              actions={tileActions}
            />
          )}
        </div>
      </div>
    );
  }

  if (!doc) return null;

  return (
    <div data-ui-interface-layout={`plugin:${pluginId}`} className="h-full w-full pt-16">
      <AppFrame
        doc={doc}
        botId={botId}
        threadId={`plugin:${pluginId}`}
        title={pluginId}
        height={600}
        fill
        handle={frameHandle}
        onHeight={doNothing}
        onProblem={doNothing}
        onTeardownRequested={doNothing}
        callRpc={callPluginRpc}
      />
    </div>
  );
}
