import { Puzzle } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "@/lib/cn";
import { preloadConnectedApps } from "@/lib/connected-apps";
import { t } from "@/lib/i18n";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { SIMPLE_TOP_BUTTON } from "./SidebarSimpleTop";

function useAnyAppConnected(): boolean {
  const pluginsOpen = useStoreSelector((state) => state.pluginsOpen);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (pluginsOpen) return;
    let alive = true;
    void preloadConnectedApps()
      .then((inventory) => { if (alive) setConnected(Object.values(inventory.services).some((status) => status.connected)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [pluginsOpen]);
  return connected;
}

/** Simple's way into Apps, in the sidebar's foot and on its collapsed rail. */
export function SidebarConnectApps() {
  const pluginsOpen = useStoreSelector((state) => state.pluginsOpen);
  const dispatch = useStoreDispatch();
  const label = useAnyAppConnected() ? t("sidebar.nav.apps") : t("sidebar.connectApps");
  return (
    <button
      type="button"
      data-tour="nav-apps"
      data-sidebar-nav="apps"
      aria-pressed={pluginsOpen}
      aria-label={label}
      title={label}
      onClick={() => dispatch({ type: "togglePlugins", open: true })}
      className={cn(SIMPLE_TOP_BUTTON, pluginsOpen && "bg-ink/[0.06] text-ink")}
    >
      <Puzzle size={16} aria-hidden="true" />
    </button>
  );
}
