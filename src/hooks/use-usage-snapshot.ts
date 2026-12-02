import { useEffect, useRef } from "react";
import { preloadConnectedApps } from "@/lib/connected-apps";
import { localDesktopPage } from "@/components/onboarding/welcome-viewer";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { sendDailySnapshot, SNAPSHOT_CHECK_MS, snapshotReady, type UsageSources } from "@/lib/usage-snapshot";
import { api, type ConfigStatus } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";

type CompanionDevices = { state(): Promise<{ devices?: unknown }> };

function browserSources(config: ConfigStatus | null): UsageSources {
  const ogb = window.ogb;
  const remoteClient = ogb?.remoteClient?.active === true;
  const local = !remoteClient && localDesktopPage();
  const companion = (globalThis as { ogb?: { companion?: CompanionDevices } }).ogb?.companion ?? null;
  return {
    // Background reads: the daily snapshot is nobody using a Cloud home (src/state/api.ts).
    request: (path) => api(path, { background: true }),
    connectedApps: () => preloadConnectedApps(false, true),
    companion: local ? companion : null,
    cloudAccount: local ? ogb?.cloudAccount ?? null : null,
    cloudPlan: !remoteClient && !local && config?.cloudHome === true ? ogb?.cloudPlan ?? null : null,
    platform: navigator.userAgent.includes("Electron") ? "desktop" : "browser",
    remoteClient,
  };
}

/** The owner's daily usage snapshot: checked once the app is ready, then hourly, and sent at most once per UTC day. */
export function useUsageSnapshot(): void {
  const owner = useOwnerOrAdmin();
  const store = useStoreRef();
  const latest = useRef(store);
  latest.current = store;
  const ready = useStoreSelector(
    (state) => owner === true && snapshotReady(state, window.ogb?.remoteClient?.active !== true),
  );
  useEffect(() => {
    if (!ready) return;
    const check = () => {
      const state = latest.current.state();
      void sendDailySnapshot(state, browserSources(state.config));
    };
    const checkWhenVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      check();
    };
    check();
    const timer = setInterval(checkWhenVisible, SNAPSHOT_CHECK_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ready]);
}
