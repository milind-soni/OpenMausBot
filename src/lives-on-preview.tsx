// Dev-only gallery of where a bot lives, served at /lives-on-preview.html; not in the packaged app. It mounts the real rail,
// sidebar and bot panel over fake bridges, with no server behind them: This computer, My Cloud and a Mac mini saved by hand.
// ?mode=simple|advanced &skin=midnight|daylight &places=1|3 (1: This computer alone) &mini=online|offline|reconnecting|signedout|old|none
//  &together=on|off (Show bots together) &page=computer|cloud (My Cloud's own page) &offer=0 (no Make … my home)
//  &open=newbot|newbot-on|change|confirm (opened once the page is up) &select=<bot id> &panel=0|only (only: the bot's panel
//  alone, full width, for a narrow picture) &width=<px>
import { StrictMode, useEffect, useReducer } from "react";
import { createRoot } from "react-dom/client";
import type { RailPlace, RailState } from "@/lib/places";
import type { PlacesTogetherState } from "@/lib/places-together";
import type { SavedServerStatus as ServerStatus } from "@/lib/saved-servers";
import { PlacesRail } from "@/components/PlacesRail";
import { Sidebar } from "@/components/Sidebar";
import { BotSettingsDialog } from "@/components/BotSettingsDialog";
import { BotAvatar } from "@/components/Avatar";
import { loadLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { applySkinChoice } from "@/lib/skins";
import type { MausColor } from "@/lib/mascot";
import { initialState, reducer, StoreContext, type Action, type AppState, type Bot, type Message } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const advanced = params.get("mode") === "advanced";
const onePlace = params.get("places") === "1";
const mini = onePlace ? "none" : params.get("mini") ?? "online";
const together = !onePlace && params.get("together") !== "off";
const onCloud = params.get("page") === "cloud";
const width = Number(params.get("width")) || null;
setAdvancedMode(advanced);
applySkinChoice(params.get("skin") === "daylight" ? "daylight" : "midnight");
await loadLocale(params.get("lang") ?? "en");

const NOW = Date.now(), AT = NOW - 40 * 60_000;
const said = (id: string, text: string): Message => ({ id, at: AT + 5 * 60_000, role: "bot", kind: "text", text }) as Message;
const bot = (id: string, name: string, color: MausColor, title: string, line: string): Bot => ({
  title, description: "", notifications: true, unread: false, modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
  id, name, color, threadId: `${id}-main`, mainThreadId: `${id}-main`, busy: false, activity: "idle",
  tasks: [{ threadId: `${id}-main`, title, createdAt: AT, updatedAt: AT + 5 * 60_000 }], messages: [said(`${id}-1`, line)],
}) as Bot;
const BOTS = onCloud
  ? [bot("atlas", "Atlas", "green", "Travel", "Booked: the 9:40 train to Leeds on Friday."), bot("courier", "Courier", "teal", "Inbox", "Three replies drafted; nothing urgent.")]
  : [bot("scout", "Scout", "blue", "Researcher", "Found four flats under budget near the park."), bot("ledger", "Ledger", "orange", "Bookkeeper", "The March invoices are filed in your Drive."),
    bot("writer", "Writer", "purple", "Newsletter", "Draft 2 of the newsletter is ready for you.")];

const miniStatus: ServerStatus | null = mini === "none" ? null : { id: "mini", since: NOW - 2 * 3_600_000, behind: mini === "old", install: null,
  state: mini === "offline" ? "cantReach" : mini === "reconnecting" ? "reconnecting" : mini === "signedout" ? "signedOut" : "connected", version: mini === "old" ? "0.1.150" : "0.1.193" };
const saved = [
  { id: "local", kind: "local" as const, name: "This computer" },
  ...(onePlace ? [] : [{ id: "my-cloud", kind: "remote" as const, name: "My Cloud", origin: "https://sam.cloud.example", home: true }]),
  ...(miniStatus ? [{ id: "mini", kind: "remote" as const, name: "Mac mini", origin: "https://mini.example" }] : []),
];
const togetherState: PlacesTogetherState | null = onePlace ? null : together
  ? { v: 1, available: true, on: true, here: onCloud ? "cloud" : "computer", home: "computer", other: { home: onCloud ? "computer" : "cloud", state: "ready", bots: [], newBot: true } }
  : { v: 1, available: true, on: false, here: onCloud ? "cloud" : "computer", other: null };
const rail: RailState = { add: { cloud: true, link: true, address: false }, places: [
  { id: "local", name: "This computer", color: null, kind: "computer", opens: true, ...(onCloud ? {} : { active: true as const }), paint: { swatch: null } },
  ...(onePlace ? [] : [{ id: "my-cloud", name: "My Cloud", color: "purple", kind: "cloud", opens: true, ...(onCloud ? { active: true as const } : {}), paint: { swatch: "violet" } } as RailPlace]),
  ...(miniStatus ? [{ id: "mini", name: "Mac mini", color: null, kind: "server", server: true, opens: true, paint: { swatch: null }, ...(miniStatus.state === "connected" ? {} : { offline: true as const }) } as RailPlace] : []),
] };

const log = (...said: unknown[]) => console.info("[lives-on]", ...said);
Object.assign(window, { ogb: {
  platform: "darwin",
  workspaces: {
    state: async () => (onCloud ? { local: false, home: true, name: "My Cloud" } : { local: true, name: "This computer" }),
    places: async () => rail, menu: async () => {}, add: async () => {}, open: async () => {}, together: async (on: boolean) => on, onChanged: () => () => {},
    homeOffers: async () => (params.get("offer") === "0" || !miniStatus ? [] : ["mini"]),
    makeHome: async (id: string) => { log("make home", id); return { started: true }; },
  },
  ...(onCloud ? {} : { environments: {
    state: async () => ({ localOrigin: location.origin, remote: false, packaged: true, activeId: "local", environments: saved }),
    status: async () => (miniStatus ? [miniStatus] : []), onStatus: () => () => {}, switch: async (id: string) => log("switch", id),
    newBotThere: async (id: string) => { log("new bot there", id); return true; },
  } }),
  placesTogether: {
    state: async () => togetherState, set: async () => togetherState, open: async () => true, onChanged: () => () => {},
    newBotChoice: async () => null, newBot: async () => { log("new bot in the other place"); return true; }, onNewBot: () => () => {},
  },
  cloudSendPage: onCloud ? undefined : {
    botMoveState: async () => ({ available: !onePlace, moving: [] }), botChoices: async () => ({ bots: BOTS.map(({ id, name }) => ({ id, name })) }),
    notice: async () => null, onNotice: () => () => {}, moveChanges: async () => null, moveBots: async (ids: string[]) => { log("move", ids); return { available: true, moving: ids }; }, dismiss: async () => ({}),
  },
  rail: { expand: async () => {}, onSkin: () => () => {} },
} });

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = new URL(url, location.href).pathname;
  if (!path.startsWith("/api/")) return realFetch(input, init);
  if (path === "/api/auth/session") return Response.json({ kind: "loopback" });
  if (/^\/api\/bots\/[^/]+\/memory(\/mine)?\/file$/.test(path)) return Response.json({ path: "MEMORY.md", text: "", updatedAt: null });
  if (/^\/api\/bots\/[^/]+\/memory(\/mine)?$/.test(path)) return Response.json({ topics: [] });
  return Response.json({ error: "not in the preview" }, { status: 404 });
};

const NEW: Array<[string, MausColor]> = [["Nova", "cyan"], ["Pixel", "yellow"], ["Juniper", "coral"]];

function Gallery() {
  const [state, raw] = useReducer(reducer, null, (): AppState => ({ ...initialState, bots: BOTS, selectedId: params.get("select") ?? BOTS[0]!.id, connected: true, hydrated: true,
    settingsOpen: params.get("panel") !== "0", config: { ...initialState.config, profile: { name: "Sam", email: "", aboutMe: "" } } as AppState["config"] }));
  const dispatch = (action: Action) => {
    if (action.type !== "newBot") return raw(action);
    const made = state.bots.length - BOTS.length, [name, color] = NEW[made % NEW.length]!, fresh = bot(`new-${made}`, name, color, "", "Hi! What should I help with?");
    raw({ type: "botAdded", bot: fresh } as Action);
    raw({ type: "select", id: fresh.id } as Action);
  };
  useEffect(() => { document.documentElement.dataset.page = onCloud ? "cloud" : "computer"; }, []);
  const selected = state.bots.find((entry) => entry.id === state.selectedId) ?? state.bots[0] ?? null;
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return (
    <StoreContext.Provider value={value as never}>
      {params.get("panel") === "only" ? <div className="flex h-dvh w-full overflow-hidden bg-app text-ink [&>*]:w-full">{selected && <BotSettingsDialog key="settings" bot={selected} />}</div> :
      <div className="flex h-dvh w-full overflow-hidden bg-app text-ink" style={width ? { width } : undefined}>
        {!onePlace && <div className="relative flex w-[44px] shrink-0 flex-col items-center border-e border-hairline/60 bg-sidebar pt-3 max-sm:hidden"><PlacesRail chrome /></div>}
        <div className="flex h-full w-[280px] shrink-0 max-sm:w-full"><Sidebar open onClose={() => {}} /></div>
        <main className="relative flex min-w-0 flex-1 flex-col bg-canvas max-sm:hidden">
          {selected && <div className="flex h-[50px] shrink-0 items-center gap-2 px-4"><BotAvatar bot={selected} size={24} /><span className="truncate text-[14px] font-medium text-ink">{selected.name}</span></div>}
        </main>
        {selected && state.settingsOpen && <div className="relative flex h-full shrink-0 max-md:hidden"><BotSettingsDialog key="settings" bot={selected} /></div>}
      </div>}
    </StoreContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);

// The view a picture asks for, once the page has drawn.
const click = (selector: string) => document.querySelector<HTMLElement>(selector)?.click();
const opened = params.get("open");
window.setTimeout(() => {
  if (opened === "newbot" || opened === "newbot-on") click('[aria-label="New or share"]');
  if (opened === "newbot-on") window.setTimeout(() => click("[data-new-bot-on]"), 250);
  if (opened === "change" || opened === "confirm") click("[data-lives-on-change]");
  if (opened === "confirm") window.setTimeout(() => click("[data-lives-on-row=to-cloud]"), 250);
  window.setTimeout(() => { document.documentElement.dataset.ready = "1"; }, 700);
}, 1300);
