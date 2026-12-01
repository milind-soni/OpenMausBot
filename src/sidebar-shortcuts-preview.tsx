// Dev-only gallery of the sidebar's Plan & billing, Announcements and Help buttons, served at /sidebar-shortcuts-preview.html;
// not in the packaged app. It mounts the real footers over a fake Cloud account and plan, with no server behind them.
// ?rail=0 for a window with no rail (a browser, or a rail the person hid) &skin=midnight|daylight&lang=de
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { CloudUsage } from "../electron/cloud-home.mjs";
import type { RailState } from "../electron/cloud-rail.mjs";
import { PlacesRail } from "@/components/PlacesRail";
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
const withRail = params.get("rail") !== "0";
const rail: RailState = { places: [{ id: "local", name: "This computer", color: null, kind: "computer", opens: true, active: true, paint: { swatch: null } }],
  add: { cloud: true, link: true, address: false } };
Object.assign(window, { ogb: {
  platform: "darwin",
  ...(withRail ? {
    workspaces: { places: async () => rail, state: async () => ({ local: true, name: "This computer" }), menu: async () => {}, open: async () => {}, onChanged: () => () => {} },
    rail: { expand: async () => {}, onSkin: () => () => {}, act: async () => {}, onUnread: (cb: (unread: boolean) => void) => { cb(true); return () => {}; } },
  } : {}),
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
        {withRail && <div className="flex flex-col gap-2">
          <p className="text-[12px] text-ink-tertiary">This computer alone, with its rail</p>
          <div className="flex h-[420px] overflow-hidden rounded-xl border border-hairline/60">
            <div className="relative w-9 shrink-0"><PlacesRail chrome /></div>
            <div className="flex w-[280px] flex-col justify-end bg-panel"><SidebarFooter density="comfortable" simple toolsCollapsed={false} /></div>
          </div>
        </div>}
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
