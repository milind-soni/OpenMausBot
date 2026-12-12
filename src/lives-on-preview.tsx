// Dev-only gallery of where a bot lives, served at /lives-on-preview.html; not in the packaged app. It mounts the real rail,
// sidebar and bot panel over fake bridges, with no server behind them: This computer, My Cloud and a Mac mini saved by hand.
// ?mode=simple|advanced &skin=midnight|daylight &places=1|3 (1: This computer alone) &mini=online|offline|reconnecting|signedout|old|none
//  &together=on|off (Show bots together) &page=computer|cloud (My Cloud's own page) &offer=0 (no Make … my home)
//  &open=newbot|newbot-on|change|confirm|move-confirm|menu (opened once the page is up) &select=<bot id> &panel=0|only (only: the bot's panel
//  alone, full width, for a narrow picture) &width=<px>
//  &move=ready|update|shared (Move to Mac mini, behind its switch) &moving=moving|waiting|finishing|failed|refused|done|back-done (its line) &moved=1 (a bot that lives there)
//  &movedCloud=1|2 (bots that live on My Cloud) &chief=1 (the bot shown is the Chief of Staff) &open=back-menu|back-confirm (Move to this computer on a moved row)
//  &open=move-to (the bot menu's Move to, opened) &menuBot=<bot id> (whose menu open=menu opens) &moving=back (Rover coming back from Mac mini)
//  &placed=1 (My Cloud's rows in the one list, Ivy among them) &open=placed-menu (Ivy's menu there, its Move to opened)
//  &relay=1 (a second server, Studio, to carry a bot to) &moving=carried|carried-failed (Rover carried from Mac mini to Studio)
//  &open=carry-confirm (Move to Studio on Rover's moved row) &open=carry-cloud-confirm (Move to Mac mini on Ivy's row on My Cloud)
import { StrictMode, useEffect, useReducer } from "react";
import { createRoot } from "react-dom/client";
import type { RailPlace, RailState } from "@/lib/places";
import type { PlacesTogetherState } from "@/lib/places-together";
import type { SavedServerStatus as ServerStatus } from "@/lib/saved-servers";
import { PlacesRail } from "@/components/PlacesRail";
import { Sidebar } from "@/components/Sidebar";
import type { PlaceMoveView } from "@/lib/place-move";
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
const BOTS: Bot[] = onCloud
  ? [bot("atlas", "Atlas", "green", "Travel", "Booked: the 9:40 train to Leeds on Friday."), bot("courier", "Courier", "teal", "Inbox", "Three replies drafted; nothing urgent.")]
  : [bot("scout", "Scout", "blue", "Researcher", "Found four flats under budget near the park."), bot("ledger", "Ledger", "orange", "Bookkeeper", "The March invoices are filed in your Drive."),
    bot("writer", "Writer", "purple", "Newsletter", "Draft 2 of the newsletter is ready for you.")];
if (params.get("chief") === "1" && !onCloud) BOTS[0] = { ...BOTS[0]!, chiefOfStaff: true };

const moveTarget = params.get("move"), movingAs = params.get("moving");
const MINI_KEY = "s0a1b2c3d", STUDIO_KEY = "s1122aabb";
const relay = params.get("relay") === "1";
const moveView = (): PlaceMoveView[] => {
  const base = { bot: { id: "ledger", name: "Ledger" }, to: { key: MINI_KEY, name: "Mac mini" }, step: "copy", cancel: true };
  if (movingAs === "moving") return [{ ...base, state: "moving", progress: { done: 2, total: 5 } }];
  if (movingAs === "waiting") return [{ ...base, state: "waiting", error: "Mac mini can't be reached. The move goes on when it's back." }];
  if (movingAs === "finishing") return [{ ...base, state: "finishing", step: "switch", cancel: false }];
  if (movingAs === "failed") return [{ ...base, state: "failed", code: "failed", detail: "fetch failed", error: "Ledger couldn't move to Mac mini yet. It's still here and working. It tries again by itself." }];
  if (movingAs === "refused") return [{ ...base, state: "refused", code: "tooBig", error: "Ledger has 12 GB to carry (files, chat attachments and memory). A move carries up to 5 GB. Remove some files from its folder, then try again." }];
  if (movingAs === "done") return [{ ...base, state: "done", step: "done", cancel: false }];
  if (movingAs === "back") return [{ bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "This computer" }, from: { key: MINI_KEY, name: "Mac mini" }, step: "copy", cancel: true, state: "moving", progress: { done: 3, total: 5 } }];
  const carried = { bot: { id: "rover", name: "Rover" }, to: { key: STUDIO_KEY, name: "Studio" }, from: { key: MINI_KEY, name: "Mac mini" }, step: "copy", cancel: true };
  if (movingAs === "carried") return [{ ...carried, state: "moving", progress: { done: 3, total: 5 } }];
  if (movingAs === "carried-failed") return [{ ...carried, state: "failed", code: "failed", detail: "fetch failed", error: "Rover couldn't move to Studio yet. It's still working on Mac mini. It tries again by itself." }];
  if (movingAs === "back-done") return [{ bot: { id: "rover", name: "Rover" }, to: { key: "computer", name: "This computer" }, from: { key: MINI_KEY, name: "Mac mini" }, step: "done", cancel: false, state: "done", offHere: { webhooks: ["Orders"], tools: [] } }];
  return [];
};
if (params.get("moved") === "1" && !onCloud) BOTS.push({ ...bot("rover", "Rover", "green", "Walks", ""), hidden: true, movedTo: { state: "moved", at: NOW, team: { id: `place-${MINI_KEY}`, name: "Mac mini" } } } as Bot);
for (const [id, name] of [["ivy", "Ivy"], ["bo", "Bo"]].slice(0, Number(params.get("movedCloud")) || 0)) {
  if (!onCloud) BOTS.push({ ...bot(id!, name!, "pink", "", ""), hidden: true, movedTo: { state: "moved", at: NOW, team: { id: "my-cloud", name: "My Cloud" } } } as Bot);
}

const miniStatus: ServerStatus | null = mini === "none" ? null : { id: "mini", since: NOW - 2 * 3_600_000, behind: mini === "old", install: null,
  state: mini === "offline" ? "cantReach" : mini === "reconnecting" ? "reconnecting" : mini === "signedout" ? "signedOut" : "connected", version: mini === "old" ? "0.1.150" : "0.1.193" };
const saved = [
  { id: "local", kind: "local" as const, name: "This computer" },
  ...(onePlace ? [] : [{ id: "my-cloud", kind: "remote" as const, name: "My Cloud", origin: "https://sam.cloud.example", home: true }]),
  ...(miniStatus ? [{ id: "mini", kind: "remote" as const, name: "Mac mini", origin: "https://mini.example" }] : []),
];
const placedRows = params.get("placed") === "1" && !onCloud ? [{ home: "cloud" as const, id: "ivy", threadId: "t-ivy", name: "Ivy", color: "pink", preview: "Booked the dentist for Tuesday." },
  { home: "cloud" as const, id: "atlas", threadId: "t-atlas", name: "Atlas", color: "green", preview: "Booked: the 9:40 train to Leeds on Friday." }] : [];
const togetherState: PlacesTogetherState | null = onePlace ? null : together
  ? { v: 1, available: true, on: true, here: onCloud ? "cloud" : "computer", home: "computer", other: { home: onCloud ? "computer" : "cloud", state: "ready", bots: placedRows, newBot: true } }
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
    openInPlace: async (id: string) => { log("open in place", id); return { ok: false }; },
  },
  cloudSendPage: onCloud ? undefined : {
    botMoveState: async () => ({ available: !onePlace, moving: [] }), botChoices: async () => ({ bots: BOTS.map(({ id, name }) => ({ id, name })) }),
    notice: async () => null, onNotice: () => () => {}, moveChanges: async () => null, moveBots: async (ids: string[]) => { log("move", ids); return { available: true, moving: ids }; }, dismiss: async () => ({}),
  },
  ...(moveTarget && !onCloud ? { placeMove: {
    state: async () => ({ on: true, places: [{ key: MINI_KEY, name: "Mac mini", state: moveTarget }, ...(relay ? [{ key: STUDIO_KEY, name: "Studio", state: "ready" }] : [])], moves: moveView(), here: { name: "This computer" },
      sources: [{ key: MINI_KEY, name: "Mac mini", state: moveTarget }, ...(relay ? [{ key: STUDIO_KEY, name: "Studio", state: "ready" }] : []), { key: "cloud", name: "My Cloud", state: "ready" }] }),
    facts: async (botId: string, key: string) => (botId === "ivy" || (botId === "rover" && key !== "computer")
      ? { bot: { id: botId, name: botId === "ivy" ? "Ivy" : "Rover" }, to: { key, name: key === STUDIO_KEY ? "Studio" : key === "cloud" ? "My Cloud" : "Mac mini" },
        from: botId === "ivy" ? { key: "cloud", name: "My Cloud" } : { key: MINI_KEY, name: "Mac mini" }, ai: key === STUDIO_KEY ? { name: "Codex", kind: "codex" } : null, folder: null, webhooks: 1 }
      : key === "computer"
      ? { bot: { id: botId, name: "Rover" }, to: { key: "computer", name: "This computer" }, from: { key: MINI_KEY, name: "Mac mini" }, ai: null, folder: null, webhooks: 1 }
      : { bot: { id: botId, name: "Scout" }, to: { key: MINI_KEY, name: "Mac mini" }, ai: { name: "Claude", kind: "claudeAgent" }, folder: "~/code/flats" }),
    start: async (botId: string, key: string) => { log("move to place", botId, key); return { started: true }; },
    cancel: async (botId: string) => { log("cancel move", botId); return { cancelled: true, moves: [] }; }, retry: async () => ({ moves: moveView() }), seen: async () => ({ moves: [] }),
    open: async (key: string) => { log("open place", key); return { opened: true }; }, onChanged: () => () => {},
  } } : {}),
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
  if (opened === "change" || opened === "confirm" || opened === "move-confirm") click("[data-lives-on-change]");
  if (opened === "move-confirm") window.setTimeout(() => click("[data-lives-on-row^='move:']"), 250);
  const menuRow = document.querySelector(params.get("menuBot") ? `[data-sidebar-bot-row="${params.get("menuBot")}"]` : "[data-sidebar-bot-row]");
  if (opened === "menu" || opened === "move-to") menuRow?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 120, clientY: 160 }));
  if (opened === "move-to") window.setTimeout(() => click("[data-bot-menu-place]"), 250);
  if (opened === "placed-menu") click('[data-placed-actions="cloud:ivy"]');
  if (opened === "placed-menu") window.setTimeout(() => click("[data-move-to-open]"), 250);
  if (opened === "confirm") window.setTimeout(() => click("[data-lives-on-row=to-cloud]"), 250);
  if (opened === "back-menu" || opened === "back-confirm") click("[data-moved-row-actions]");
  if (opened === "back-menu") window.setTimeout(() => click("[data-move-to-open]"), 250);
  if (opened === "back-confirm") window.setTimeout(() => click("[data-move-to-open]"), 250);
  if (opened === "back-confirm") window.setTimeout(() => click("[data-move-to=computer]"), 500);
  if (opened === "carry-confirm") click("[data-moved-to-place] ~ [data-moved-row-actions]");
  if (opened === "carry-cloud-confirm") click('[data-placed-actions="cloud:ivy"]');
  if (opened === "carry-confirm" || opened === "carry-cloud-confirm") window.setTimeout(() => click("[data-move-to-open]"), 250);
  if (opened === "carry-confirm") window.setTimeout(() => click(`[data-move-to=${STUDIO_KEY}]`), 500);
  if (opened === "carry-cloud-confirm") window.setTimeout(() => click(`[data-move-to=${MINI_KEY}]`), 500);
  window.setTimeout(() => { document.documentElement.dataset.ready = "1"; }, 700);
}, 1300);
