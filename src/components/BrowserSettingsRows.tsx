import { useState } from "react";

import { productName } from "@/lib/brand";
import { browserAvailable, browserUnavailableReason, builtInBrowserEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, type ConfigStatus } from "@/state/store";
import { Select } from "./Select";
import { MoreText, SettingRow, Switch } from "./SettingsPrimitives";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

/** Saves one config change through PATCH /api/config, one at a time, and shows the server's answer or its error. */
export function useConfigSave() {
  const dispatch = useStoreDispatch();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const save = async (patch: Record<string, unknown>) => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const config: ConfigStatus = await api("/api/config", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.experimental.error"));
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, save };
}

export function BuiltInBrowserRow() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const browser = builtInBrowserEnabled(state.config);
  const desktopBrowser = browserAvailable(state.config);
  const browserInstallable = state.config?.browserEngine?.installable === true;
  const browserBlockedOnWindows = window.ogb?.platform === "win32" && !desktopBrowser && !browserInstallable;
  const withoutChrome = desktopBrowser && browser && state.config?.browserEngine?.noChrome === true;
  const myChrome = state.config?.browserEngine?.myChrome === true;
  const { saving, error, save } = useConfigSave();

  return (
    <SettingRow
    title={t("settings.browser.rowTitle")}
    // While it's on, the line says how it stands (Ready, or that it installs on first use), not what the switch does.
    subtitle={desktopBrowser
        ? browser
        ? withoutChrome ? t("settings.browser.noChrome") : t("settings.ai.ready")
        : t("settings.browser.offShort")
        : browserBlockedOnWindows
        ? t("settings.experimental.browserWindows")
        : browserInstallable ? (browser ? t("settings.browser.installsFirst") : t("settings.browser.notInstalledShort"))
        : browserUnavailableReason(state.config)}
    message={withoutChrome || error ? <>
      {withoutChrome && <p>{t("settings.browser.noChromeFix", { app: productName() })}{myChrome && ` ${t("settings.browser.noChromeMyChrome")}`}</p>}
      {error && <p role="alert" className="text-danger">{error}</p>}
    </> : null}
    >
      <Switch
          checked={browser}
          aria-label={t("settings.experimental.browserAria")}
          disabled={saving || (!browser && !desktopBrowser && !browserInstallable)}
          onClick={() => void save({ features: { browser: !browser } })}
          className="disabled:cursor-wait disabled:opacity-50"
      />
    </SettingRow>
  );
}

/** Which installed browser bots use; shown only where there is a choice. */
export function BotBrowserRow() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const { saving, error, save } = useConfigSave();
  const brave = state.config?.browserEngine?.brave;
  if (!brave || !builtInBrowserEnabled(state.config)) return null;

  return (
    <SettingRow
      title={t("settings.browser.app")}
      subtitle={brave.installed ? t("settings.browser.appHint") : t("settings.browser.braveMissing")}
      message={error ? <p role="alert" className="text-danger">{error}</p> : null}
    >
      <Select
        aria-label={t("settings.browser.app")}
        value={brave.chosen ? "brave" : "auto"}
        disabled={saving}
        onChange={(event) => void save({ browserEngine: { browser: event.target.value } })}
      >
        <option value="auto">{t("settings.browser.appAuto")}</option>
        <option value="brave">Brave</option>
      </Select>
    </SettingRow>
  );
}

const IDLE_TIMEOUT_PRESETS = [3, 5, 10, 15, 30, 60] as const;

export function BrowserIdleTimeoutRow() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const { saving, error, save } = useConfigSave();
  if (!builtInBrowserEnabled(state.config)) return null;

  // A Cloud home's small machine always closes unused browsers in the end, so it offers no Never.
  const cloud = state.config?.cloudHome === true, fallback = cloud ? 3 : 10;
  const saved = state.config?.browserEngine?.idleTimeoutMinutes;
  const current = saved === undefined || (cloud && saved === 0) ? fallback : saved;
  const options = current > 0 && !IDLE_TIMEOUT_PRESETS.includes(current as (typeof IDLE_TIMEOUT_PRESETS)[number])
    ? [...IDLE_TIMEOUT_PRESETS, current].sort((a, b) => a - b)
    : IDLE_TIMEOUT_PRESETS;

  return (
    <SettingRow
      title={t("settings.browser.idleTimeout")}
      subtitle={cloud ? undefined : t("settings.browser.idleTimeoutHint")}
      message={error ? <p role="alert" className="text-danger">{error}</p> : null}
    >
      <Select
        aria-label={t("settings.browser.idleTimeout")}
        value={String(current)}
        disabled={saving}
        onChange={(event) => void save({ browserEngine: { idleTimeoutMinutes: Number(event.target.value) } })}
      >
        {options.map((minutes) => (
          <option key={minutes} value={String(minutes)}>{t("settings.browser.idleMinutes", { minutes })}</option>
        ))}
        {!cloud && <option value="0">{t("settings.browser.idleNever")}</option>}
      </Select>
    </SettingRow>
  );
}

/** Self-hosted servers only, for the owner: browserEngine.egress.localNetwork lets bots' browsers open this server's
 * own sites and its local network. OpenMausBot's own ports, cloud metadata and link-local addresses stay closed. */
export function ServerSitesRow() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const owner = useOwnerOrAdmin();
  const on = state.config?.browserEngine?.serverSites;
  const { saving, error, save } = useConfigSave();
  if (on === undefined || owner !== true || !builtInBrowserEnabled(state.config)) return null;

  return (
    <SettingRow
      title={t("settings.browser.localSites")}
      subtitle={t("settings.browser.localSitesPlain")}
      message={error ? <p role="alert" className="text-danger">{error}</p> : null}
    >
      <Switch
        checked={on}
        aria-label={t("settings.browser.serverSites")}
        disabled={saving}
        onClick={() => void save({ browserEngine: { egress: { localNetwork: !on } } })}
        className="disabled:cursor-wait disabled:opacity-50"
      />
    </SettingRow>
  );
}

/** Owner-only unauthenticated SOCKS5 upstream for public destinations. The endpoint is write-only in the UI. */
export function BrowserProxyRow() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const owner = useOwnerOrAdmin();
  const canEditProxy = state.config?.team ? state.config.browserEngine?.proxyEditable === true : owner === true;
  const configured = state.config?.browserEngine?.proxyConfigured === true;
  const saved = state.config?.browserEngine?.proxySaved === true || configured;
  const [endpoint, setEndpoint] = useState("");
  const { saving, error, save } = useConfigSave();
  if (!canEditProxy || (!builtInBrowserEnabled(state.config) && !saved)) return null;

  return (
    <SettingRow
      title={t("settings.browser.proxy")}
      subtitle={configured ? t("settings.browser.proxyConfigured") : saved ? t("settings.browser.proxyInactive") : t("settings.browser.proxyDetail")}
      message={error ? <p role="alert" className="text-danger">{error}</p> : null}
    >
      <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
        <input
          aria-label={t("settings.browser.proxy")}
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? t("settings.browser.proxySavedPlaceholder") : "socks5://127.0.0.1:1080"}
          value={endpoint}
          onChange={(event) => setEndpoint(event.target.value)}
          className="min-w-0 flex-1 rounded-lg border border-control bg-app px-3 py-2 text-[13px] text-ink sm:w-64 sm:flex-none"
        />
        <button type="button" disabled={saving || !endpoint.trim()} onClick={() => void save({ browserEngine: { egress: { proxy: endpoint.trim() } } })} className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink disabled:opacity-50">
          {t("settings.browser.proxySave")}
        </button>
        {saved ? <button type="button" disabled={saving} onClick={() => void save({ browserEngine: { egress: { proxy: "" } } })} className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink disabled:opacity-50">{t("settings.browser.proxyClear")}</button> : null}
      </div>
    </SettingRow>
  );
}

/** browserEngine.engine: the bots' browsers run on OpenMausBot's own Chrome driver instead of agent-browser. */
export function NewBrowserSettings() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const on = state.config?.browserEngine?.engine === "chrome";
  const { saving, error, save } = useConfigSave();

  return (
    <div data-testid="new-browser-settings" className="contents">
      <SettingRow title={t("settings.experimental.newBrowser")} tag={t("settings.early.tag")} subtitle={<MoreText short={t("settings.experimental.newBrowserShort")} long={t("settings.experimental.newBrowserDetail")} />}
        message={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
        <Switch
          checked={on}
          aria-label={t("settings.experimental.newBrowserAria")}
          disabled={saving}
          onClick={() => void save({ browserEngine: { engine: on ? "agent-browser" : "chrome" } })}
          className="disabled:cursor-wait disabled:opacity-50"
        />
      </SettingRow>
    </div>
  );
}
