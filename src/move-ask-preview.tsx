// Dev-only gallery of the card a bot puts up when its person asks it to move, served at /move-ask-preview.html; not in
// the packaged app. It mounts the real chat over a fixed store with no server behind it, and the desktop app's own
// answers over fixed places.
// ?state=cloud|server|home|code|code-reading|code-history|code-server|code-stays|back|pick|setup|error|browser|waiting|moving|failed|moved|moved-home|wrote-first|past|lent|setup-free|setting-up|overtaken|cancelled|declined|offer-declined|stays|stays-setting-up|stays-browser|stays-declined&skin=midnight|daylight
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { MoveAskCard } from "../shared/move-ask";
import { ChatView } from "@/components/ChatView";
import { setAdvancedMode } from "@/lib/interface-mode";
import { moveAskTitle } from "@/lib/move-ask";
import type { PlaceMoveState, PlaceMoveTarget, PlaceMoveView } from "@/lib/place-move";
import { applySkinChoice, SKIN_IDS, type SkinId } from "@/lib/skins";
import { initialState, StoreContext, type AppState, type Bot, type Message } from "@/state/store";
import "./styles.css";

const params = new URLSearchParams(location.search);
const shown = params.get("state") ?? "cloud";
const skin = params.get("skin") ?? "midnight";
setAdvancedMode(false);
applySkinChoice(SKIN_IDS.includes(skin as SkinId) ? (skin as SkinId) : "midnight");

const AT = Date.now() - 6 * 60_000;
const THREAD = "rover-report";
const MINI: PlaceMoveTarget = { key: "s0a1b2c3d", kind: "home-computer", name: "Mac mini", state: "ready" };
const VPS: PlaceMoveTarget = { key: "s1b2c3d4e", kind: "own-server", name: "Studio server", state: "ready" };
const OLD: PlaceMoveTarget = { key: "s2c3d4e5f", kind: "own-server", name: "Old box", state: "update" };
const NOTE = "Finish the last two chapters of the report, then send the link.";
const GOES = { goes: true, lines: ["The code in ~/work/report goes along, with its uncommitted edits. Files Git ignores and .env files stay behind."] };
const OFFERED = "The first three chapters are saved. I work only while this computer is on, and the card shows a way to go on without it.";
const STAYS = "I work only while this computer is on. The card shows how your bots can keep working while it's off.";
const ON_CLOUD = { id: "my-cloud", name: "My Cloud" };
const FREE = { status: "connected", account: { id: "a1", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive" } };
const CLOUD = { key: "cloud", kind: "my-cloud", name: "My Cloud" } as const;

interface Scene { ask: Partial<MoveAskCard>; said: string; reply?: string; places?: PlaceMoveTarget[]; cloud?: "ready" | "setup" | null; move?: Partial<PlaceMoveView>; far?: true; browser?: true; after?: string; lives?: { id: string; name: string }; lent?: true; account?: unknown; code?: { goes: boolean; lines: string[] } | "reading" }
const SCENES: Record<string, Scene> = {
  cloud: { ask: {}, said: "I'm getting on a plane, keep going without my laptop." },
  server: { ask: { to: "studio server" }, said: "Move to my studio server." },
  home: { ask: { to: "the Mac mini" }, said: "Move to the Mac mini." },
  code: { ask: {}, said: "I'm getting on a plane, keep going without my laptop.", code: GOES },
  "code-reading": { ask: {}, said: "I'm getting on a plane, keep going without my laptop.", code: "reading" },
  "code-history": { ask: {}, said: "I'm getting on a plane, keep going without my laptop.", code: { goes: true, lines: [...GOES.lines, "Older commits in ~/work/report contain .env, and those go along."] } },
  "code-server": { ask: { to: "studio server" }, said: "Move to my studio server.", code: GOES },
  "code-stays": { ask: { to: "the Mac mini" }, said: "Move to the Mac mini.", code: { goes: false, lines: ["~/work/report stays where it is: code doesn't go along to or from another computer of yours."] } },
  back: { ask: { to: "this computer" }, said: "Come back to this computer.", far: true },
  pick: { ask: { to: "my server" }, said: "Move to my server.", places: [VPS, OLD, { ...VPS, key: "s3d4e5f6a", name: "Berlin", state: "offline" }, MINI] },
  setup: { ask: { offer: true }, said: "I'm getting on a plane, keep going without my laptop.", places: [], cloud: "setup", reply: OFFERED },
  error: { ask: { to: "studio server", error: "Studio server has 1 GB free and Rover needs 3 GB. Free some space on Studio server, then try again." }, said: "Move to my studio server." },
  browser: { ask: {}, said: "Move to my cloud.", browser: true },
  waiting: { ask: { state: "waiting", place: CLOUD }, said: "Move to my cloud." },
  moving: { ask: { state: "moving", place: VPS as MoveAskCard["place"] }, said: "Move to my studio server.", move: { to: VPS, progress: { done: 42, total: 100 } } },
  failed: { ask: { state: "moving", place: VPS as MoveAskCard["place"] }, said: "Move to my studio server.", move: { to: VPS, state: "failed", error: "Rover couldn't move to Studio server yet. It's still here and working. It tries again by itself." } },
  "setup-free": { ask: { offer: true }, said: "I'm getting on a plane, keep going without my laptop.", places: [], cloud: "setup", account: FREE, reply: OFFERED },
  "setting-up": { ask: { offer: true }, said: "I'm getting on a plane, keep going without my laptop.", places: [], cloud: "setup", account: { ...FREE, entitlement: { plan: "pro", tier: "pro", status: "active" }, machine: { status: "provisioning" } }, reply: OFFERED },
  moved: { lives: ON_CLOUD, ask: { state: "moved", place: CLOUD, wentOn: true }, said: "I'm getting on a plane, keep going without my laptop.", after: "I'm on My Cloud now. Writing chapter four." },
  past: { ask: { state: "moved", place: CLOUD, wentOn: true }, said: "Move to my cloud.", after: "I'm back on this computer. The report is sent." },
  lent: { lives: ON_CLOUD, lent: true, ask: { state: "moved", place: CLOUD, wentOn: true }, said: "Move to my cloud.", after: "I'm on My Cloud now. Writing chapter four." },
  "moved-home": { lives: { id: `place-${MINI.key}`, name: MINI.name }, ask: { state: "moved", place: MINI as MoveAskCard["place"], wentOn: true }, said: "Move to the Mac mini.", after: "I'm on the Mac mini now. Writing chapter four." },
  "wrote-first": { lives: ON_CLOUD, ask: { state: "moved", place: CLOUD, wentOn: false }, said: "Move to my cloud." },
  overtaken: { ask: { state: "overtaken", place: CLOUD }, said: "Move to my cloud.", after: "Sure, I'll stay here and add the chart first." },
  cancelled: { ask: { state: "cancelled", place: CLOUD }, said: "Move to my cloud." },
  declined: { ask: { state: "declined", place: CLOUD }, said: "Move to my cloud." },
  // MausBot itself, which stays: the offer alone, then bought, then on another page.
  stays: { ask: { offer: true, stays: true, note: "" }, said: "I'm getting on a plane, keep going without my laptop.", places: [], cloud: "setup", reply: STAYS },
  "stays-setting-up": { ask: { offer: true, stays: true, note: "" }, said: "I'm getting on a plane, keep going without my laptop.", places: [], cloud: "setup", account: { ...FREE, entitlement: { plan: "pro", tier: "pro", status: "active" }, machine: { status: "provisioning" } }, reply: STAYS },
  "stays-browser": { ask: { offer: true, stays: true, note: "" }, said: "I'm getting on a plane, keep going without my laptop.", browser: true, reply: STAYS },
  "stays-declined": { ask: { state: "declined", offer: true, stays: true, note: "" }, said: "I'm getting on a plane, keep going without my laptop.", places: [], cloud: "setup", reply: STAYS },
  "offer-declined": { ask: { state: "declined", offer: true }, said: "I'm getting on a plane, keep going without my laptop.", places: [], cloud: "setup", reply: OFFERED },
};
const scene = SCENES[shown] ?? SCENES.cloud!;
const ask = { state: "asking", note: NOTE, ...scene.ask } as MoveAskCard;
const NAME = ask.stays ? "MausBot" : "Rover";
const settled = ask.state !== "asking";

const message = (id: string, minutes: number, fields: Partial<Message>): Message => ({ id, at: AT + minutes * 60_000, role: "bot", kind: "text", text: "", ...fields }) as Message;
const messages = [
  message("ask", 0, { role: "user", text: scene.said }),
  message("card", 1, { kind: "options", card: { title: moveAskTitle(NAME, ask.place), subtitle: "", options: ["Move", "Cancel"], requestId: "ask-1", tool: "move_bot", ...(settled ? { dismissed: true } : {}), moveAsk: ask } }),
  message("reply", 2, { text: scene.reply ?? "The first three chapters are saved. You can confirm the move on the card." }),
  ...(scene.after ? [message("after", 4, { text: scene.after })] : []),
];
const bot: Bot = {
  title: "", description: "", notifications: true, unread: false, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
  id: scene.lives?.id.startsWith("place-") ? `${MINI.key}:rover` : scene.far || scene.lives ? "cloud:rover" : "rover", name: NAME, color: "teal", threadId: THREAD, mainThreadId: THREAD, busy: false,
  tasks: [{ threadId: THREAD, title: "Yearly report", createdAt: AT }], messages,
} as Bot;
const line = { ...bot, id: "rover", threadId: "line", mainThreadId: "line", tasks: [], messages: [], hidden: true, movedTo: { state: "moved", at: AT, team: scene.lives ?? ON_CLOUD } } as Bot;

const places = scene.places ?? [VPS, MINI];
const known: PlaceMoveState = {
  on: true, places, moves: [], here: { id: "env-laptop", name: "Work laptop" }, sources: [...places, { key: "cloud", kind: "my-cloud", name: "My Cloud", state: "ready" }],
  more: { cloud: scene.cloud === undefined ? "ready" : scene.cloud, asks: [{ id: "ask-1", botId: "rover", phase: "move", to: { key: "cloud", name: "My Cloud" },
    move: scene.move ? { bot: { id: "rover", name: "Rover" }, to: VPS, state: "moving", step: "copy", cancel: true, ...scene.move } : null }] },
};
if (!scene.browser) {
  Object.assign(window, { ogb: { platform: "darwin", placeMove: {
    state: async () => known, onChanged: () => () => {}, ask: async () => ({ accepted: true }), cancel: async () => ({ cancelled: true, moves: [] }), retry: async () => ({ moves: [] }), seen: async () => ({ moves: [] }),
    facts: async (_id: string, key: string) => ({ bot: { id: "rover", name: "Rover" }, to: { key, name: "Studio server" }, ai: null, folder: scene.far ? null : "~/work/report", code: scene.code ?? null, ...(scene.far ? { from: { key: "cloud", name: "My Cloud" } } : {}) }),
  }, ...(scene.cloud === "setup" ? {
    remoteClient: { active: false },
    cloudAccount: { state: async () => scene.account ?? { status: "signed-out" }, onState: () => () => {}, offer: async () => ({ recommended: "pro", plans: [{ tier: "pro", amount: 1500 }] }) },
    desktopNotices: { state: async () => ({ cloud: true, seen: [] }) },
  } : {}), cloudSendPage: {
    moveChanges: async () => ({ facts: { teammates: [], folder: "~/work/report", folders: 1, engine: null, tools: [], skills: [], hidden: [] }, lending: { folderLent: scene.lent === true, terminal: false, paused: false } }),
    moveCode: () => { const code = scene.code; return code === "reading" ? new Promise(() => {}) : Promise.resolve(code ? { goes: code.goes ? 1 : 0, lines: code.lines } : null); },
  } } });
}

function Gallery() {
  const state: AppState = { ...initialState, config: { features: {}, onboarding: { hintsSeen: [] } } as unknown as AppState["config"], bots: scene.far || scene.lives ? [bot, line] : [bot], selectedId: bot.id, connected: true };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return (
    <StoreContext.Provider value={value}>
      <div className="flex h-dvh w-full overflow-hidden bg-app text-ink"><div className="flex min-w-0 flex-1 flex-col" data-preview="chat"><ChatView bot={bot} /></div></div>
    </StoreContext.Provider>
  );
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!new URL(url, location.href).pathname.startsWith("/api/")) return realFetch(input, init);
  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
};

createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);
