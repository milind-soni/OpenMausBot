import { useEffect, useState, type ReactNode } from "react";
import { BookOpenText, Check, Download, Grid2x2Plus, Globe, Images, LayoutDashboard, Loader2, Puzzle } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { ApiError, api } from "@/state/api";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import {
  type UiPluginCatalogItem,
  type UiPluginInstallResponse,
  type UiPluginsCatalogResponse,
} from "../../../shared/ui-plugins";
import { parsePluginLayout, pluginLayoutId, type UiInterfaceLayout } from "../../../shared/wire";
import { PHOTO_FRAME_PLUGIN_ID } from "../../../shared/dashboard-photos";

export function UiInterfaceSetting({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const ownerOrAdmin = useOwnerOrAdmin();
  const canEdit = ownerOrAdmin || bot.yourAccess === "edit";

  const [plugins, setPlugins] = useState<UiPluginCatalogItem[]>([]);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api<UiPluginsCatalogResponse>("/api/ui-plugins", { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted && Array.isArray(res.plugins)) {
          setPlugins(res.plugins);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const selectLayout = (layout: UiInterfaceLayout) => {
    setInstallError(null);
    const selected = bot.uiInterfaceLayout !== layout;
    dispatch({
      type: "updateBot",
      botId: bot.id,
      patch: { uiInterfaceLayout: selected ? layout : null },
    });
    if (selected) dispatch({ type: "showBotInterface", botId: bot.id, keepSettingsOpen: true });
  };

  const selectPlugin = async (plugin: UiPluginCatalogItem) => {
    if (!canEdit || installingId) return;
    setInstallError(null);
    const layout = pluginLayoutId(plugin.id);
    if (plugin.installed) {
      selectLayout(layout);
      return;
    }

    setInstallingId(plugin.id);
    try {
      const res = await api<UiPluginInstallResponse>(
        `/api/ui-plugins/${encodeURIComponent(plugin.id)}/install`,
        { method: "POST" },
      );
      setPlugins((current) =>
        current.map((entry) => (entry.id === plugin.id ? res.plugin : entry)),
      );
      dispatch({
        type: "updateBot",
        botId: bot.id,
        patch: { uiInterfaceLayout: layout },
      });
      dispatch({ type: "showBotInterface", botId: bot.id, keepSettingsOpen: true });
    } catch (error) {
      const message = error instanceof ApiError && typeof error.body?.error === "string"
        ? error.body.error
        : error instanceof Error && error.message
          ? error.message
          : "Couldn’t install that plugin.";
      setInstallError(message);
    } finally {
      setInstallingId(null);
    }
  };

  const activePluginId = parsePluginLayout(bot.uiInterfaceLayout);

  return (
    <div className="flex flex-col gap-2 px-3.5 py-4">
      <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1" role="group" aria-label={t("botPanel.uiInterface.templates")}>
        <TemplateTile
          title={t("botPanel.uiInterface.dashboard")}
          selected={bot.uiInterfaceLayout === "dashboard"}
          disabled={!canEdit || installingId !== null}
          onClick={() => selectLayout("dashboard")}
        >
          <div className="flex h-full flex-col items-center justify-center gap-2 bg-inset text-ink-secondary">
            <LayoutDashboard size={36} strokeWidth={1.4} aria-hidden="true" />
          </div>
        </TemplateTile>
        <TemplateTile
          title="Google Photos"
          selected={activePluginId === PHOTO_FRAME_PLUGIN_ID}
          disabled={!canEdit || installingId !== null}
          onClick={() => selectLayout(pluginLayoutId(PHOTO_FRAME_PLUGIN_ID))}
        >
          <div className="flex h-full items-center justify-center bg-inset text-ink-secondary">
            <Images size={36} strokeWidth={1.4} aria-hidden="true" />
          </div>
        </TemplateTile>
        <TemplateTile
          title={t("botPanel.uiInterface.cheatSheet")}
          selected={bot.uiInterfaceLayout === "cheat-sheet"}
          disabled={!canEdit || installingId !== null}
          onClick={() => selectLayout("cheat-sheet")}
        >
          <div className="flex h-full flex-col items-center justify-center gap-2 bg-inset text-ink-tertiary">
            <BookOpenText size={36} strokeWidth={1.4} aria-hidden="true" />
          </div>
        </TemplateTile>
        <TemplateTile
          title={t("botPanel.uiInterface.custom")}
          selected={bot.uiInterfaceLayout === "custom"}
          disabled={!canEdit || installingId !== null}
          onClick={() => selectLayout("custom")}
        >
          <div className="flex h-full items-center justify-center bg-inset text-ink-secondary">
            <Grid2x2Plus size={36} strokeWidth={1.4} aria-hidden="true" />
          </div>
        </TemplateTile>
        <TemplateTile
          title={t("botPanel.uiInterface.website")}
          selected={bot.uiInterfaceLayout === "website"}
          disabled={!canEdit || installingId !== null}
          onClick={() => selectLayout("website")}
        >
          <div className="flex h-full items-center justify-center bg-inset text-ink-secondary">
            <Globe size={36} aria-hidden="true" />
          </div>
        </TemplateTile>
        {plugins.map((plugin) => {
          const isSelected = activePluginId === plugin.id;
          const isInstalling = installingId === plugin.id;
          return (
            <TemplateTile
              key={plugin.id}
              title={plugin.name}
              selected={isSelected}
              disabled={!canEdit || installingId !== null}
              badge={!plugin.installed ? (isInstalling ? "installing" : "install") : undefined}
              onClick={() => void selectPlugin(plugin)}
            >
              <div className="flex h-full items-center justify-center bg-inset text-ink-secondary">
                {isInstalling ? (
                  <Loader2 size={32} strokeWidth={1.5} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                ) : (
                  <Puzzle size={36} strokeWidth={1.4} aria-hidden="true" />
                )}
              </div>
            </TemplateTile>
          );
        })}
      </div>
      {installError && (
        <p role="alert" className="text-[12px] leading-[16px] text-danger">
          {installError}
        </p>
      )}
    </div>
  );
}

function TemplateTile({ title, selected, disabled, badge, onClick, children }: {
  title: string;
  selected: boolean;
  disabled: boolean;
  badge?: "install" | "installing";
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "group min-w-0 overflow-hidden rounded-[12px] border bg-card text-left transition-[border-color,box-shadow,transform] duration-150 enabled:hover:-translate-y-0.5 enabled:hover:border-accent-border enabled:hover:shadow-md enabled:active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transform-none motion-reduce:transition-none",
        selected ? "border-accent ring-2 ring-accent/25" : "border-hairline",
      )}
    >
      <div className="relative aspect-[16/10] overflow-hidden bg-inset">
        {children}
        {badge && !selected && (
          <span
            aria-label={badge === "installing" ? `Installing ${title}` : `Install ${title}`}
            className="absolute end-2 top-2 flex size-6 items-center justify-center rounded-full border border-hairline bg-card text-ink-secondary"
          >
            {badge === "installing" ? (
              <Loader2 size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            ) : (
              <Download size={13} aria-hidden="true" />
            )}
          </span>
        )}
        <span className={cn(
          "absolute end-2 top-2 flex size-6 items-center justify-center rounded-full bg-accent text-accent-ink transition-[opacity,transform] duration-150 motion-reduce:transition-none",
          selected ? "scale-100 opacity-100" : "scale-95 opacity-0",
        )}>
          <Check size={14} aria-hidden="true" />
        </span>
      </div>
      <span className="block truncate px-3 py-2.5 text-[13px] font-medium text-ink">{title}</span>
    </button>
  );
}
