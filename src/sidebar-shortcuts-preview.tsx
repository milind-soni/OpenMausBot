// Dev-only gallery of the sidebar's Plan & billing, Announcements and Help buttons, served at /sidebar-shortcuts-preview.html;
// not in the packaged app. It mounts the real footers over a fake Cloud account and plan, with no server behind them.
// ?skin=midnight|daylight&lang=de
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { CloudUsage } from "../electron/cloud-home.mjs";
import { SidebarFooter } from "@/components/SidebarFooter";
import { SimpleRailFooter } from "@/components/SidebarSimpleRail";
import { UsageDial } from "@/components/SidebarShortcuts";
import { loadLocale } from "@/lib/i18n";
import { applySkinChoice, SKIN_IDS, type SkinId } from "@/lib/skins";
import { initialState, StoreContext, type AppState } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const skin = params.get("skin") ?? "midnight";
applySkinChoice(SKIN_IDS.includes(skin as SkinId) ? (skin as SkinId) : "midnight");
await loadLocale(params.get("lang") ?? "en");

const usage: CloudUsage = { tier: "pro", resetsAt: Date.UTC(2026, 11, 8), upgrades: [], meters: [{ kind: "computerHours", used: 24, max: 300 }, { kind: "voice", used: 4_000, max: 60_000 }] };
Object.assign(window, { ogb: {
  platform: "darwin",
  cloudAccount: {
    state: async () => ({ status: "connected", entitlement: { plan: "pro", status: "active", expiresAt: null, version: 1 }, machine: { status: "ready", origin: "https://home.example.test" } }),
    onState: () => () => {},
  },
  cloudPlan: { state: async () => ({ status: "paid", tier: "pro", usage }), manage: async () => {} },
} });

function Column({ title, children, width = 280 }: { title: string; children: React.ReactNode; width?: number }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[12px] text-ink-tertiary">{title}</p>
      <div className="flex h-[260px] shrink-0 flex-col justify-end rounded-xl border border-hairline/60 bg-panel" style={{ width }}>{children}</div>
    </div>
  );
}

function Gallery() {
  const state: AppState = { ...initialState, connected: true, config: { ...initialState.config, profile: { name: "Sam Lee", email: "", aboutMe: "" } } as AppState["config"] };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return (
    <StoreContext.Provider value={value}>
      <div className="flex min-h-screen flex-wrap items-end gap-6 bg-canvas p-8 text-ink">
        <Column title="Simple"><SidebarFooter density="comfortable" simple toolsCollapsed={false} /></Column>
        <Column title="Simple rail" width={64}><SimpleRailFooter /></Column>
        <Column title="Advanced"><SidebarFooter density="comfortable" toolsCollapsed={false} /></Column>
        <div className="flex flex-col gap-2">
          <p className="text-[12px] text-ink-tertiary">Dial at 0, 8, 45, 85, 100%</p>
          <div className="flex gap-3">{[0, 8, 45, 85, 100].map((percent) => (
            <span key={percent} className="relative flex size-9 items-center justify-center rounded-full bg-composer ring-1 ring-inset ring-ink/[0.07]"><UsageDial percent={percent} /></span>
          ))}</div>
        </div>
      </div>
    </StoreContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);
