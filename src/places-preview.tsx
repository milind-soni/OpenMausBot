// Dev-only gallery of the sidebar with every place of the person's own in one list, served at
// /places-preview.html; not in the packaged app. It mounts the real sidebar, and the rail while main would show it, over
// fake bridges, with no server behind them.
// ?flag=0 (main sends no `places`: today's sidebar) &places=1|2|3 (this computer; with My Cloud; with a Mac mini of the
//  person's own) &mini=ready|reconnecting|offline|signed-out|outdated|kept (kept: rows read back from disk after a
//  restart) &cloud=ready|asleep|waking|signed-out &team=1 (a team's Cloud on the rail too, which the list never holds)
//  &mode=simple|advanced &skin=midnight|daylight &lang=<locale> &width=<px>
//  &icons=1 (the avatars-only sidebar) &open=menu|search|namemenu|make|usage:<ai>|usage:computer (opens that once the page is up; make: the
//  Mac mini's ＋, which makes a bot there and opens it here; usage: AI rings require mode=advanced)
//  &q=<words> (with open=search) &usage=none|fine|near|out (what the foot's rings read: each AI's limits and this computer's resources)
import { StrictMode, useReducer } from "react";
import { createRoot } from "react-dom/client";
import { storageReport } from "@/lib/storage-report-fixture";
import type { EngineLimit } from "@/lib/limit-resets";
import type { RailPlace, RailState } from "@/lib/places";
import type { SystemResources } from "@/lib/system-resources";
import type { OwnPlace, OwnPlaceRow, OwnPlaceState, PlaceBotRow, PlacesTogetherState } from "@/lib/places-together";
import { BotAvatar } from "@/components/Avatar";
import { PlacesRail } from "@/components/PlacesRail";
import { Sidebar } from "@/components/Sidebar";
import { loadLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { applySkinChoice } from "@/lib/skins";
import { initialState, reducer, StoreContext, type Action, type AppState, type Bot, type Message } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const one = <T extends string>(name: string, values: readonly T[]): T => values.find((value) => value === params.get(name)) ?? values[0]!;
const flag = params.get("flag") !== "0", icons = params.get("icons") === "1", count = Number(params.get("places") ?? 3), width = Number(params.get("width")) || null;
const mini = one("mini", ["ready", "reconnecting", "offline", "signed-out", "outdated", "kept"] as const);
const usage = one("usage", ["none", "fine", "near", "out"] as const);
const cloud = one("cloud", ["ready", "asleep", "waking", "signed-out"] as const);
setAdvancedMode(params.get("mode") === "advanced");
applySkinChoice(params.get("skin") === "daylight" ? "daylight" : "midnight");
await loadLocale(params.get("lang") ?? "en");

const NOW = Date.now(), AT = NOW - 40 * 60_000, MINI = "s9f3a61c2";
const HOUR = 3_600_000, GB = 1024 ** 3;
/** The AIs' limits and this computer's resources for the foot's rings, by how close they are to their limits. */
const ai = (engine: string, name: string, driver: EngineLimit["driver"], windows: NonNullable<EngineLimit["windows"]>): EngineLimit => {
  const fullest = [...windows].sort((left, right) => right.usedPercent - left.usedPercent)[0]!;
  return { engine, name, driver, window: fullest.window, usedPercent: fullest.usedPercent, resetsAt: fullest.resetsAt, blocked: false, windows };
};
const USAGE: Record<typeof usage, { engines: EngineLimit[]; system: SystemResources }> = {
  none: { engines: [], system: { memory: { totalBytes: 0, freeBytes: 0 }, cpu: { cores: 0, usedPercent: null }, disk: null, at: 0 } },
  fine: { engines: [
    ai("claude", "Claude", "claude", [{ window: "5-hour", usedPercent: 4, resetsAt: NOW + 2 * HOUR }, { window: "weekly", usedPercent: 12, resetsAt: NOW + 60 * HOUR }]),
    ai("codex", "Codex", "codex", [{ window: "weekly", usedPercent: 4, resetsAt: NOW + 148 * HOUR }]),
    ai("antigravity", "Antigravity", "antigravity", [{ window: "5-hour", usedPercent: 0, resetsAt: NOW + HOUR, meter: "Gemini Models" }, { window: "weekly", usedPercent: 1, resetsAt: NOW + 116 * HOUR, meter: "Gemini Models" },
      { window: "5-hour", usedPercent: 0, resetsAt: NOW + HOUR, meter: "Claude and GPT models" }, { window: "weekly", usedPercent: 38, resetsAt: NOW + 53 * HOUR, meter: "Claude and GPT models" }]),
  ], system: { memory: { totalBytes: 48 * GB, freeBytes: 27.4 * GB }, cpu: { cores: 18, usedPercent: 7 }, disk: { totalBytes: 994.6 * GB, freeBytes: 387.9 * GB }, at: NOW } },
  near: { engines: [
    ai("claude", "Claude", "claude", [{ window: "5-hour", usedPercent: 72, resetsAt: NOW + HOUR }, { window: "weekly", usedPercent: 81, resetsAt: NOW + 60 * HOUR }]),
    ai("codex", "Codex", "codex", [{ window: "5-hour", usedPercent: 45, resetsAt: NOW + 4 * HOUR }, { window: "weekly", usedPercent: 62, resetsAt: NOW + 53 * HOUR }]),
    ai("antigravity", "Antigravity", "antigravity", [{ window: "5-hour", usedPercent: 0, resetsAt: NOW + HOUR, meter: "Gemini Models" }, { window: "weekly", usedPercent: 99, resetsAt: NOW + 116 * HOUR, meter: "Gemini Models" },
      { window: "5-hour", usedPercent: 0, resetsAt: NOW + HOUR, meter: "Claude and GPT models" }, { window: "weekly", usedPercent: 38, resetsAt: NOW + 53 * HOUR, meter: "Claude and GPT models" }]),
  ], system: { memory: { totalBytes: 48 * GB, freeBytes: 12.5 * GB }, cpu: { cores: 18, usedPercent: 31 }, disk: { totalBytes: 994.6 * GB, freeBytes: 29.8 * GB }, at: NOW } },
  out: { engines: [
    ai("claude", "Claude", "claude", [{ window: "5-hour", usedPercent: 72, resetsAt: NOW + HOUR }, { window: "weekly", usedPercent: 81, resetsAt: NOW + 60 * HOUR }]),
    { ...ai("codex", "Codex", "codex", [{ window: "5-hour", usedPercent: 100, resetsAt: NOW + 40 * 60_000 }, { window: "weekly", usedPercent: 100, resetsAt: NOW + 53 * HOUR }]), blocked: true, held: true },
    ai("antigravity", "Antigravity", "antigravity", [{ window: "5-hour", usedPercent: 0, resetsAt: NOW + HOUR, meter: "Gemini Models" }, { window: "weekly", usedPercent: 99, resetsAt: NOW + 116 * HOUR, meter: "Gemini Models" },
      { window: "5-hour", usedPercent: 0, resetsAt: NOW + HOUR, meter: "Claude and GPT models" }, { window: "weekly", usedPercent: 38, resetsAt: NOW + 53 * HOUR, meter: "Claude and GPT models" }]),
  ], system: { memory: { totalBytes: 48 * GB, freeBytes: 4.4 * GB }, cpu: { cores: 18, usedPercent: 5 }, disk: { totalBytes: 994.6 * GB, freeBytes: 12.9 * GB }, at: NOW } },
};
const said = (id: string, minutes: number, text: string): Message => ({ id, at: AT + minutes * 60_000, role: "bot", kind: "text", text }) as Message;
const bot = (id: string, name: string, color: string, title: string, line: string, over: Partial<Bot> = {}): Bot => ({
  title, description: "", notifications: true, unread: false, modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
  id, name, color, threadId: `${id}-main`, mainThreadId: `${id}-main`, busy: false, activity: "idle",
  tasks: [{ threadId: `${id}-main`, title, createdAt: AT, updatedAt: AT + 5 * 60_000 }], messages: [said(`${id}-1`, 5, line)], ...over,
}) as Bot;
const chief = (line: string) => bot("mausbot", "MausBot", "yellow", "", line, { chiefOfStaff: true } as Partial<Bot>);
const computerBots = [chief("Your week is planned; three things need you."), bot("scout", "Scout", "blue", "Researcher", "Found four flats under budget near the park."),
  bot("writer", "Writer", "purple", "Newsletter", "Draft 2 of the newsletter is ready for you.", { unread: true }), bot("ledger", "Ledger", "orange", "Bookkeeper", "The March invoices are filed in your Drive.", { section: "Finance" })];
const cloudBots = [chief("Two routines ran overnight; both fine."), bot("atlas", "Atlas", "green", "Travel", "Checking Friday's trains to Leeds…", { busy: true, activity: "working" } as Partial<Bot>),
  bot("courier", "Courier", "teal", "Inbox", "Three replies drafted; nothing urgent.")];
const miniBots = [chief("Builds are green; disk is 61% full."), bot("forge", "Forge", "red", "Builds", "Last night's build passed: 412 tests.", { section: "Studio", busy: true, activity: "working" } as Partial<Bot>),
  bot("render", "Render", "pink", "Thumbnails", "Rendered 24 thumbnails for the shop.", { section: "Studio" })];
const rowOf = <K extends string>(home: K, entry: Bot, kept = false) => ({ home, id: entry.id, threadId: entry.threadId, name: entry.name, color: entry.color, ...(entry.section ? { section: entry.section } : {}),
  ...(kept ? {} : { title: entry.title, lastAt: AT + 20 * 60_000, preview: (entry.messages[0] as { text: string }).text, chat: entry.tasks?.[0]?.title,
    ...(entry.unread ? { unread: true as const } : {}), ...(entry.busy ? { working: true as const } : {}), ...(entry.chiefOfStaff ? { chief: true as const } : {}) }) });

const cloudRows: PlaceBotRow[] = cloud === "signed-out" ? [] : cloudBots.map((entry) => rowOf("cloud" as const, entry));
const other: PlacesTogetherState["other"] = count >= 2 ? { home: "cloud", state: cloud === "signed-out" ? "signin" : cloud, bots: cloudRows, sections: [], newBot: true } : null;
const miniState: OwnPlaceState = mini === "kept" ? "reconnecting" : mini;
const places: OwnPlace[] = [
  { key: "computer", kind: "this-computer", name: null, environmentId: null, state: "ready", lastSeenAt: null, bots: [], sections: [], newBot: true, here: true, home: true },
  ...(other ? [{ key: "cloud", kind: "my-cloud", name: null, environmentId: null, state: cloud, lastSeenAt: NOW - 60_000, bots: cloudRows, sections: [], newBot: true } satisfies OwnPlace] : []),
  ...(count >= 3 ? [{ key: MINI, kind: "home-computer", name: "Mac mini", environmentId: "0b6f7c1e-52a4-4d0b-9a55-3f1c2d9e8a10", state: miniState, lastSeenAt: mini === "ready" ? NOW - 30_000 : NOW - 3 * 3_600_000,
    bots: miniBots.map((entry) => rowOf(MINI, entry, mini === "kept") as OwnPlaceRow), sections: mini === "kept" ? [] : ["Studio"], newBot: mini === "ready" } satisfies OwnPlace] : []),
];
let together: PlacesTogetherState = { v: 1, available: count >= 2, on: count >= 2, here: "computer", ...(other ? { home: "computer" as const, other, arranged: [] } : { other: null }), ...(flag ? { places } : {}) };

const circles: RailPlace[] = [
  { id: "local", name: "This computer", color: null, kind: "computer", opens: true, active: true, paint: { swatch: null }, ...(other ? { together: true } : {}) },
  ...(other ? [{ id: "home", name: "My Cloud", color: "purple", kind: "cloud", opens: true, paint: { swatch: "violet" }, together: true } as RailPlace] : []),
  ...(count >= 3 ? [{ id: "mini", name: "Mac mini", color: null, kind: "server", server: true, opens: mini === "ready", makeHome: true, renames: true, forget: true, removable: true, paint: { swatch: null },
    ...(mini === "offline" ? { offline: true as const, lastSeenAt: NOW - 3 * 3_600_000 } : {}) } as RailPlace] : []),
  ...(params.get("team") === "1" ? [{ id: "team", name: "Design Studio", color: "purple", kind: "team", opens: true, paint: { swatch: "violet" } } as RailPlace] : []),
];
const RAIL_ID: Record<string, string> = { computer: "local", cloud: "home", [MINI]: "mini" };
const listed = flag ? places.filter((place) => !place.off) : [];
/** Main's rule: the rail steps aside while the list holds every circle it has. */
const covered = listed.length >= 2 && circles.every((circle) => listed.some((place) => RAIL_ID[place.key] === circle.id));
if (covered) together = { ...together, railAside: true };
const rail: RailState = { places: circles, add: { cloud: true, link: true, address: false } };
const log = (what: string, ...values: unknown[]) => { console.info(`[places-preview] ${what}`, ...values); (window as unknown as { asked?: string[] }).asked = [...((window as unknown as { asked?: string[] }).asked ?? []), [what, ...values].join(" ")]; };

const making = params.get("open") === "make";
const nova = bot(`${MINI}:nova`, "Nova", "teal", "", "", { threadId: `${MINI}:nova-main`, mainThreadId: `${MINI}:nova-main`, messages: [], tasks: [{ threadId: `${MINI}:nova-main`, title: "Chat", createdAt: NOW }] });
const heard = new Set<() => void>();
/** The Mac mini made Nova: main's next read of it lists the bot. */
function madeOnMini() {
  together = { ...together, places: together.places?.map((place) => (place.key === MINI ? { ...place, bots: [...place.bots, { home: MINI, id: "nova", threadId: "nova-main", name: "Nova", color: "teal" } as OwnPlaceRow] } : place)) };
  for (const tell of heard) tell();
}

Object.assign(window, { ogb: {
  platform: "darwin",
  placesTogether: {
    state: async () => together, set: async (on: boolean) => (together = { ...together, on }), onChanged: (tell: () => void) => { heard.add(tell); return () => heard.delete(tell); },
    open: async (botId: string, key?: string) => { log("open", key ?? "cloud", botId); return true; },
    openInPlace: async (botId: string) => { log("openInPlace", botId); return { ok: making }; },
    newBotChoice: async () => null, newBot: async (key?: string) => { log("newBot", key ?? "cloud"); return making && key === MINI ? { place: MINI } : true; }, onNewBot: () => () => {},
    placeOnRail: async (key: string) => circles.find((circle) => circle.id === RAIL_ID[key]) ?? null,
    setPlace: async () => together, arrange: async (entries: unknown[]) => entries, noticeShown: async () => true, noticeDone: async () => {}, setCommands: async (on: boolean) => on,
  },
  workspaces: { places: async () => (covered ? { places: [], add: rail.add } : rail), state: async () => ({ local: true, name: "This computer" }), menu: async () => { log("server menu"); }, open: async () => {}, add: async () => {},
    together: async (on: boolean) => on, recolor: async () => "saved", rename: async () => true, onChanged: () => () => {} },
  rail: { act: async (action: string) => log("settings", action), expand: async () => {}, onSkin: () => () => {}, state: async () => ({ available: !covered, hidden: false }), onState: () => () => {}, setHidden: async (hidden: boolean) => ({ available: !covered, hidden }),
    onUnread: (callback: (unread: boolean | null) => void) => { callback(false); return () => {}; } },
} });

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = new URL(url, location.href).pathname;
  if (!path.startsWith("/api/")) return realFetch(input, init);
  if (making && path === `/api/places/${MINI}/bots`) { log("made", init?.body); madeOnMini(); return Response.json({ bot: nova }, { status: 201 }); }
  if (making && path === `/api/bots/${encodeURIComponent(nova.id)}`) return Response.json({ bot: nova });
  if (usage !== "none" && path === "/api/instances") return Response.json({ instances: USAGE[usage].engines.map(({ engine }) => ({
    instanceId: engine, snapshot: { authenticated: true, account: { email: "sam@example.com" } },
  })) });
  if (usage !== "none" && path === "/api/diagnostics/storage") return Response.json({ storage: storageReport() });
  if (usage !== "none" && path === "/api/limit-resets/release" && init?.method === "POST") {
    const { engine } = JSON.parse(String(init.body));
    const sample = USAGE[usage];
    sample.engines = sample.engines.map((limit) => limit.engine === engine && limit.held ? { ...limit, held: false, blocked: false } : limit);
    return Response.json({ workspaceRun: "preview", checkedAt: NOW, engines: sample.engines });
  }
  if (usage !== "none" && path === "/api/limit-resets") return Response.json({ workspaceRun: "preview", checkedAt: NOW, engines: USAGE[usage].engines });
  if (usage !== "none" && path === "/api/diagnostics/system") return Response.json(USAGE[usage].system);
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
};

function Gallery() {
  const [state, raw] = useReducer(reducer, null, (): AppState => ({ ...initialState, bots: computerBots, sections: ["Finance"], selectedId: "scout", connected: true, hydrated: true,
    config: { ...initialState.config, profile: { name: "Sam", email: "", aboutMe: "" } } as AppState["config"] }));
  const dispatch = (action: Action) => { if (action.type === "newBot" || action.type === "toggleAppSettings") log(action.type, JSON.stringify(action)); raw(action); };
  const selected = state.bots.find((entry) => entry.id === state.selectedId) ?? null;
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return (
    <StoreContext.Provider value={value as never}>
      <div className="flex h-dvh w-full overflow-hidden bg-app text-ink" data-preview-covered={covered || undefined} style={width ? { width } : undefined}>
        {!covered && <div className="relative flex w-[44px] shrink-0 flex-col items-center border-e border-hairline/60 bg-sidebar pt-3 max-sm:hidden"><PlacesRail chrome /></div>}
        <div className={icons ? "flex h-full shrink-0" : "flex h-full w-[280px] shrink-0 max-sm:w-full"}><Sidebar open onClose={() => {}} collapseToIcons={icons} /></div>
        <main className="relative flex min-w-0 flex-1 flex-col bg-canvas max-sm:hidden">
          {selected && <div className="flex h-[50px] shrink-0 items-center gap-2 px-4"><BotAvatar bot={selected} size={24} /><span className="truncate text-[14px] font-medium text-ink">{selected.name}</span></div>}
        </main>
      </div>
    </StoreContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);

const click = (selector: string) => document.querySelector<HTMLElement>(selector)?.click();
const opened = params.get("open");
window.setTimeout(() => {
  if (making) click(`[data-place-header="${MINI}"] [data-place-new-bot]`);
  if (opened === "menu") click(`[data-place-header="${params.get("of") ?? MINI}"] [data-place-menu-button]`);
  if (opened === "namemenu") { const account = document.querySelector<HTMLElement>("[data-sidebar-account]"); (account?.closest("button") ?? account)?.click(); }
  if (opened?.startsWith("usage:")) click(`[data-rail-usage="${opened.slice("usage:".length)}"] button`);
  if (opened === "search") {
    if (!document.querySelector("aside input[aria-label]")) click('aside button[aria-label="Search bots and messages"]');
    window.setTimeout(() => {
      const field = document.querySelector<HTMLInputElement>("aside input[aria-label]");
      if (!field) return;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, params.get("q") ?? "");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, 200);
  }
  window.setTimeout(() => { document.documentElement.dataset.ready = "1"; }, 700);
}, 900);
