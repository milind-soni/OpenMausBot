// @vitest-environment happy-dom
// Every place of the person's own in the real Sidebar (behind `features.allPlaces`): two or more places are grouped under
// a header each, with a pill that narrows the list to one; with main sending no `places`, or one place, the sidebar is
// exactly as it was.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeEdges, setEdgePin } from "@/lib/edge-pull";
import type { Bot } from "@/state/store";
import type { OwnPlace, OwnPlaceRow, PlaceBotRow, PlacesTogetherState } from "@/lib/places-together";

const mode = vi.hoisted(() => ({ advanced: false }));
vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => mode.advanced,
}));
vi.mock("@/lib/thread-preferences", async (original) => ({
  ...await original<typeof import("@/lib/thread-preferences")>(), useShowThreads: () => mode.advanced,
}));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: false, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true }));

const { Sidebar } = await import("./Sidebar");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { resetPlacesTogetherForTest } = await import("@/lib/places-together");
const { resetPlaceRowsForTest } = await import("@/lib/place-rows");
const { resetPlaceListForTest } = await import("@/lib/place-list");
const { resetPlaceChatForTest } = await import("@/lib/place-chat");

const MINI = "s9f3a61c2", NOW = Date.now();
const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({
  id, name: id[0]!.toUpperCase() + id.slice(1), threadId: `${id}-t`, title: "", description: "", color: "green", unread: false,
  notifications: true, messages: [], modelSelection: { instanceId: "test", model: "test" },
  tasks: [{ threadId: `${id}-t`, title: "Chat", createdAt: 1 }], ...extra,
});
const row = <K extends string>(home: K, id: string, over: Partial<PlaceBotRow> = {}) => ({ home, id, threadId: `t-${id}`, name: id[0]!.toUpperCase() + id.slice(1), color: "blue", ...over });
const OWN = [bot("mausbot", { chiefOfStaff: true }), bot("git"), bot("ledger", { section: "Finance" })];
const CLOUD_ROWS = [row("cloud" as const, "mausbot", { chief: true }), row("cloud" as const, "atlas", { working: true })];
const MINI_ROWS = [row(MINI, "forge", { section: "Studio", working: true, preview: "Build passed." }), row(MINI, "render", { section: "Studio" }), row(MINI, "mausbot", { chief: true })] as OwnPlaceRow[];
const computer: OwnPlace = { key: "computer", kind: "this-computer", name: null, environmentId: null, state: "ready", lastSeenAt: null, bots: [], sections: [], newBot: true, here: true, home: true };
const cloud = (over: Partial<OwnPlace> = {}): OwnPlace => ({ key: "cloud", kind: "my-cloud", name: null, environmentId: null, state: "ready", lastSeenAt: NOW, bots: CLOUD_ROWS, sections: [], newBot: true, ...over });
const mini = (over: Partial<OwnPlace> = {}): OwnPlace => ({ key: MINI, kind: "home-computer", name: "Mac mini", environmentId: "0b6f7c1e-52a4-4d0b-9a55-3f1c2d9e8a10", state: "ready", lastSeenAt: NOW, bots: MINI_ROWS, sections: ["Studio"], newBot: true, ...over });
const said = (places?: OwnPlace[], over: Partial<PlacesTogetherState> = {}): PlacesTogetherState => ({ v: 1, available: true, on: true, here: "computer", home: "computer",
  other: { home: "cloud", state: "ready", bots: CLOUD_ROWS, newBot: true }, arranged: [], ...(places ? { places } : {}), ...over });

const dispatch = vi.fn();
let host: HTMLDivElement, root: Root, answer: () => Promise<PlacesTogetherState>;
const page = {
  state: vi.fn(() => answer()),
  open: vi.fn(async (..._args: unknown[]) => true),
  newBot: vi.fn(async (..._args: unknown[]) => true),
  placeOnRail: vi.fn(async (key: string) => (key === MINI ? { id: "mini", name: "Mac mini", color: null, kind: "server" as const, opens: true, renames: true as const } : null)),
  onChanged: vi.fn(() => () => {}),
  arrange: vi.fn(async (entries: unknown[]) => entries),
};
const tree = (bots: Bot[], icons = false) => createElement(BotEditorStore, {
  value: { state: { ...initialState, connected: true, bots, sections: ["Finance"], selectedId: bots[0]!.id, hydrated: true as const }, dispatch,
    flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(Sidebar, { open: true, onClose: () => {}, collapseToIcons: icons }),
});
async function render(bots = OWN, icons = false) {
  await act(async () => root.render(tree(bots, icons)));
  await act(async () => { await Promise.resolve(); });
}
async function shows(state: PlacesTogetherState, bots = OWN) {
  answer = async () => state;
  window.ogb = { placesTogether: page } as never;
  await render(bots);
}
const q = (selector: string) => host.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
const rows = (within = "") => all(`${within} [data-sidebar-bot-row]`).map((item) => item.dataset.sidebarBotRow);
const group = (key: string) => `[data-place-group="${key}"]`;
const click = async (element: HTMLElement | null) => { expect(element).not.toBeNull(); await act(async () => { element!.click(); }); await act(async () => { await Promise.resolve(); }); };
const choose = async (key: string) => { await click(q("[data-place-filter]")); await click(q(`[data-place-choice="${key}"]`)); };
async function search(words: string) {
  if (!q("input[aria-label]")) await click(q('[aria-label="Search bots and messages"]') ?? q('[aria-label="Search"]'));
  const field = q("input[aria-label]") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, words);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function htmlOf(state: PlacesTogetherState | null): Promise<string> {
  if (state) { answer = async () => state; window.ogb = { placesTogether: page } as never; } else delete (window as { ogb?: unknown }).ogb;
  await render();
  // React's generated ids count up across roots, and a working bot's avatar is mid-motion; everything else is compared as drawn.
  const html = host.innerHTML.replace(/r[0-9a-z]{1,3}(?=[-"#)])/g, "r#").replace(/ transform="[^"]*"/g, "");
  await act(async () => root.unmount());
  resetPlacesTogetherForTest(); resetPlaceRowsForTest(); resetPlaceListForTest();
  root = createRoot(host);
  return html;
}
const PLACE_MARKS = "[data-place-filter], [data-place-header], [data-place-group], [data-place-add], [data-place-health]";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  dispatch.mockReset();
  for (const fn of Object.values(page)) fn.mockClear();
  localStorage.clear(); sessionStorage.clear();
  setLocale("en");
  mode.advanced = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetPlacesTogetherForTest(); resetPlaceRowsForTest(); resetPlaceListForTest(); resetPlaceChatForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { ogb?: unknown }).ogb;
});

// Simple on a desktop pulls the sidebar in from the window's edge; these draw it kept open.
beforeEach(() => setEdgePin("left", true));
afterEach(() => closeEdges());

describe("with main listing no places, or one", () => {
  it.each([false, true])("the sidebar is drawn exactly as it was (advanced: %s)", async (advanced) => {
    mode.advanced = advanced;
    const before = await htmlOf(said());
    expect(before).not.toBe("");
    expect(await htmlOf(said([computer]))).toBe(before);
    expect(await htmlOf(said([computer, cloud({ off: true, bots: [] })]))).toBe(before);
    expect(await htmlOf(said([computer, cloud()], { here: "cloud" }))).toBe(await htmlOf(said(undefined, { here: "cloud" })));
    const alone = await htmlOf(said(undefined, { available: false, on: false, other: null }));
    expect(await htmlOf(said([computer], { available: false, on: false, other: null }))).toBe(alone);
  });

  it("draws nothing of the places", async () => {
    await shows(said([computer]));
    expect(q(PLACE_MARKS)).toBeNull();
    expect(rows()).toContain("cloud:atlas");
    expect(q('[data-sidebar-section-id="section:My Cloud"]')).not.toBeNull();
  });
});

describe("all places", () => {
  it.each([false, true])("groups every bot under its place, in the places' order (advanced: %s)", async (advanced) => {
    mode.advanced = advanced;
    await shows(said([computer, cloud(), mini()]));
    expect(q("[data-place-filter]")?.dataset.placeFilter).toBe("all");
    expect(all("[data-place-header]").map((header) => header.dataset.placeHeader)).toEqual(["computer", "cloud", MINI]);
    expect(all("[data-place-header]").map((header) => header.textContent)).toEqual(["Local cloud", "My Cloud", "Mac mini"]);
    expect(rows(group("cloud"))).toEqual(["cloud:mausbot", "cloud:atlas"]);
    expect(rows(group(MINI))).toEqual([`${MINI}:mausbot`, `${MINI}:forge`, `${MINI}:render`]);
    expect(q(`${group(MINI)} [data-section="Studio"]`)).not.toBeNull();
    expect(q('[data-sidebar-section-id="section:My Cloud"]'), "no place is a department any more").toBeNull();
    expect(q("[data-bot-place]"), "the header says the place, so no row marks it").toBeNull();
    expect(rows().filter((id) => id === "mausbot")).toHaveLength(1);
  });

  it("keeps this computer's own MausBot as Simple's tile, not a row of its group", async () => {
    await shows(said([computer, cloud()]));
    expect(q('[data-sidebar-section-id] [data-sidebar-bot-row="mausbot"]')).toBeNull();
    expect(rows()).toContain("mausbot");
    expect(rows().indexOf("mausbot")).toBeLessThan(rows().indexOf("git"));
  });

  it("draws a department card's tucked heading as the same small label with or without a place header", async () => {
    await shows(said([computer, cloud()]));
    expect(q('[data-section="Finance"] span.truncate')?.className).toContain("text-[12px]");
    await act(async () => root.unmount());
    resetPlacesTogetherForTest(); resetPlaceRowsForTest(); resetPlaceListForTest();
    root = createRoot(host);
    await shows(said([computer]));
    expect(q('[data-section="Finance"] span.truncate')?.className).toContain("text-[12px]");
  });

  it("folds a place, and says how many bots it holds", async () => {
    await shows(said([computer, cloud(), mini()]));
    await click(q(`[data-place-header="${MINI}"] button[aria-expanded]`));
    expect(rows(group(MINI))).toEqual([]);
    expect(q(`[data-place-header="${MINI}"] [data-place-count]`)?.textContent).toBe("3");
    await click(q('[data-place-header="computer"] button[aria-expanded]'));
    expect(rows()).not.toContain("git");
    expect(rows(group("cloud"))).toHaveLength(2);
  });

  it("opens a server's bot on that server, and a My Cloud bot as before", async () => {
    await shows(said([computer, cloud(), mini()]));
    await click(q(`[data-sidebar-bot-row="${MINI}:forge"] button, [data-sidebar-bot-row="${MINI}:forge"]`));
    expect(page.open).toHaveBeenCalledWith("forge", MINI);
    page.open.mockClear();
    await click(q('[data-sidebar-bot-row="cloud:atlas"] button, [data-sidebar-bot-row="cloud:atlas"]'));
    expect(page.open).toHaveBeenCalledWith("atlas");
  });

  it("never drags another place's row, nor takes a drop on one", async () => {
    mode.advanced = true;
    await shows(said([computer, cloud(), mini()]));
    expect(q('[data-sidebar-bot-row="git"]')?.closest('[draggable="true"]'), "this computer's own rows move as ever").not.toBeNull();
    for (const id of [`${MINI}:forge`, "cloud:atlas"]) expect(q(`[data-sidebar-bot-row="${id}"]`)?.closest('[draggable="true"]')).toBeNull();
    expect(page.arrange).not.toHaveBeenCalled();
  });

  it("says so when a server did not open for a new bot", async () => {
    await shows(said([computer, mini()]));
    page.newBot.mockResolvedValueOnce(false);
    await click(q(`[data-place-header="${MINI}"] [data-place-new-bot]`));
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Mac mini didn't open. Try again in a moment." });
  });

  it("makes a new bot in the place whose ＋ was chosen", async () => {
    await shows(said([computer, cloud(), mini()]));
    await click(q(`[data-place-header="${MINI}"] [data-place-new-bot]`));
    expect(page.newBot).toHaveBeenCalledWith(MINI);
    await click(q('[data-place-header="cloud"] [data-place-new-bot]'));
    expect(page.newBot).toHaveBeenLastCalledWith();
    await click(q('[data-place-header="computer"] [data-place-new-bot]'));
    expect(dispatch).toHaveBeenCalledWith({ type: "newBot" });
  });

  it.each([false, true])("makes a new bot on a server through this computer's server with that server's own defaults, and opens it here (advanced: %s)", async (advanced) => {
    mode.advanced = advanced;
    await shows(said([computer, cloud(), mini()]));
    const openInPlace = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
    (window.ogb as { placesTogether: unknown }).placesTogether = { ...page, openInPlace };
    vi.stubGlobal("EventSource", class { onopen = null; onerror = null; onmessage = null; close() {} });
    page.newBot.mockResolvedValueOnce({ place: MINI } as never);
    const asked: Array<{ url: string; method: string; body: unknown }> = [];
    const nova = { ...bot(`${MINI}:nova`), threadId: `${MINI}:nova-t` };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      asked.push({ url: String(url), method: init.method ?? "GET", body: init.body });
      const answer = String(url).startsWith(`/api/places/${MINI}/bots`) ? { bot: { ...nova, messages: undefined } } : { bot: nova };
      return new Response(JSON.stringify(answer), { status: String(url).includes("/api/places/") ? 201 : 200, headers: { "content-type": "application/json" } });
    });
    await click(q(`[data-place-header="${MINI}"] [data-place-new-bot]`));
    for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
    expect(page.newBot).toHaveBeenCalledWith(MINI);
    expect(asked[0]).toEqual({ url: `/api/places/${MINI}/bots`, method: "POST", body: "{}" });
    expect(openInPlace).toHaveBeenCalledWith("nova", false, MINI);
    expect(asked[1]?.url).toBe(`/api/bots/${encodeURIComponent(`${MINI}:nova`)}?messages=80`);
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: `${MINI}:nova` });
    expect(page.open, "the window goes nowhere").not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("says what the server answered when it did not make the bot, and makes no second one", async () => {
    await shows(said([computer, mini()]));
    page.newBot.mockResolvedValueOnce({ place: MINI } as never);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ error: "Mac mini has as many bots as it can hold.", code: "place_refused" }), { status: 409, headers: { "content-type": "application/json" } });
    });
    await click(q(`[data-place-header="${MINI}"] [data-place-new-bot]`));
    for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
    expect(asked).toEqual([`/api/places/${MINI}/bots`]);
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Mac mini has as many bots as it can hold." });
    expect(page.open).not.toHaveBeenCalled();
  });

  it("offers a place's own menu where its circle has one, and a way to add a place at the end", async () => {
    await shows(said([computer, cloud(), mini()]));
    expect(q(`[data-place-header="${MINI}"] [data-place-menu-button]`)).not.toBeNull();
    expect(q('[data-place-header="cloud"] [data-place-menu-button]')).toBeNull();
    await click(q(`[data-place-header="${MINI}"] [data-place-menu-button]`));
    expect(q(`[data-place-menu="${MINI}"] [data-rail-menu="mini"]`)).not.toBeNull();
    await click(q("[data-place-add]"));
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "devices" });
    expect(host.lastElementChild?.querySelector("[data-place-add]")?.textContent).toContain("Add a computer or server");
  });

  it("hides the place switcher once main took the rail away for the list", async () => {
    mode.advanced = true;
    window.ogb = { placesTogether: page, workspaces: { state: async () => ({ local: true, name: "Local cloud" }), places: async () => ({ places: [], add: {} }), menu: async () => {}, onChanged: () => () => {} } } as never;
    answer = async () => said([computer, cloud()]);
    await render();
    expect(q("[data-place-filter]")).not.toBeNull();
    expect(q("[data-workspace-switcher]"), "a rail that still stands, or that the person hid, leaves the switcher").not.toBeNull();
    await act(async () => root.unmount());
    resetPlacesTogetherForTest(); resetPlaceRowsForTest(); resetPlaceListForTest();
    root = createRoot(host);
    answer = async () => said([computer, cloud()], { railAside: true });
    await render();
    expect(q("[data-workspace-switcher]")).toBeNull();
  });
});

describe("one place chosen in the pill", () => {
  it("lists only that place's bots, with no place header, and is remembered for the window", async () => {
    await shows(said([computer, cloud(), mini()]));
    await choose(MINI);
    expect(q("[data-place-filter]")?.dataset.placeFilter).toBe(MINI);
    expect(q("[data-place-header]")).toBeNull();
    expect(rows().filter((id) => id !== "mausbot")).toEqual([`${MINI}:mausbot`, `${MINI}:forge`, `${MINI}:render`]);
    expect(q('[data-section="Studio"] span.truncate')?.className, "its departments as its own page draws them").toContain("text-[15px]");
    expect(sessionStorage.getItem("omb.sidebar.place")).toBe(MINI);

    await act(async () => root.unmount());
    resetPlacesTogetherForTest(); resetPlaceRowsForTest(); resetPlaceListForTest();
    root = createRoot(host);
    await shows(said([computer, cloud(), mini()]));
    expect(q("[data-place-filter]")?.dataset.placeFilter, "a reload of the window keeps it").toBe(MINI);
    expect(rows()).not.toContain("git");
  });

  it("is this computer's list as it is with one place", async () => {
    mode.advanced = true;
    await shows(said([computer, cloud()]));
    expect(q('[data-place-group="computer"] ~ * [data-sidebar-bot-row="mausbot"], [data-place-group="computer"] ~ [data-sidebar-bot-row="mausbot"]'), "all places: its MausBot is a row under its header").not.toBeNull();
    await choose("computer");
    expect(q("[data-place-header]")).toBeNull();
    expect(q('[data-place-filter-row] ~ * [data-sidebar-bot-row="mausbot"]'), "its MausBot is where it always was, above the list").toBeNull();
    expect(rows().filter((id) => id !== "mausbot")).toEqual(["git", "ledger"]);
    expect(q('[data-section="Finance"] span.truncate')?.className).toContain("text-[15px]");
  });

  it("goes back to all places when the chosen place is no longer listed", async () => {
    sessionStorage.setItem("omb.sidebar.place", MINI);
    await shows(said([computer, cloud()]));
    expect(q("[data-place-filter]")?.dataset.placeFilter).toBe("all");
    expect(all("[data-place-header]")).toHaveLength(2);
  });
});

describe("a place that is not answering", () => {
  const line = (key: string) => q(`[data-place-header="${key}"] [data-place-health]`);

  it("says Reconnecting…, with the rows it gave last dimmed", async () => {
    await shows(said([computer, mini({ state: "reconnecting" })]));
    expect(line(MINI)?.textContent).toBe("Reconnecting…");
    expect(q(group(MINI))?.dataset.placeDimmed).toBe("true");
    expect(q(`[data-place-header="${MINI}"] [data-place-dot]`)?.dataset.placeDot).toBe("pulse");
  });

  it("says Offline and when it was last seen, and never shows a kept row as working", async () => {
    await shows(said([computer, cloud(), mini({ state: "offline", lastSeenAt: NOW - 3 * 3_600_000 })]));
    expect(line(MINI)?.textContent).toBe("Offline · last seen 3 hours ago");
    expect(q(`[data-place-header="${MINI}"] [data-place-dot]`)?.dataset.placeDot).toBe("off");
    expect(q(group(MINI))?.dataset.placeDimmed).toBe("true");
    expect(q(group("cloud"))?.dataset.placeDimmed).toBeUndefined();
    expect(q(`[data-sidebar-bot-row="${MINI}:forge"]`)?.getAttribute("aria-label") ?? q(`[data-sidebar-bot-row="${MINI}:forge"] [aria-label]`)?.getAttribute("aria-label") ?? "").not.toContain("Working");
    expect(q(`[data-sidebar-bot-row="${MINI}:forge"] [data-activity="working"], [data-sidebar-bot-row="${MINI}:forge"] .bg-success`)).toBeNull();
    expect(q('[data-sidebar-bot-row="cloud:atlas"] .bg-success, [data-sidebar-bot-row="cloud:atlas"] [data-activity="working"]'), "a place that answers still shows its work").not.toBeNull();
    expect(q(`[data-place-header="${MINI}"] [data-place-new-bot]`), "no new bot on a place that is away").toBeNull();
  });

  it("says a signed-out server in one line that opens it to sign in again", async () => {
    await shows(said([computer, mini({ state: "signed-out" })]));
    expect(line(MINI)?.textContent).toBe("Signed out. Open Mac mini to sign in again.");
    await click(line(MINI));
    expect(page.open).toHaveBeenCalledWith("", MINI);
  });

  it("says an outdated server in one line that opens Devices", async () => {
    await shows(said([computer, mini({ state: "outdated", bots: [] })]));
    expect(line(MINI)?.textContent).toBe("Needs an update to show its bots here. Open Devices to update Mac mini.");
    await click(line(MINI));
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "devices" });
  });

  it("calls a sleeping My Cloud asleep, its rows as they are", async () => {
    await shows(said([computer, cloud({ state: "asleep" })], { other: { home: "cloud", state: "asleep", bots: CLOUD_ROWS } }));
    expect(line("cloud")?.textContent).toBe("Asleep. Open a bot to wake it.");
    expect(q(group("cloud"))?.dataset.placeDimmed).toBeUndefined();
    expect(q("[data-other-place-line]"), "the header says it; no second line at the end of the list").toBeNull();
  });
});

describe("search", () => {
  const kept = [{ home: MINI, id: "forge", threadId: "t-forge", name: "Forge", section: "Studio" }, { home: MINI, id: "render", threadId: "t-render", name: "Render" }] as OwnPlaceRow[];

  it.each([false, true])("finds the rows kept for a place that is away, under its header (advanced: %s)", async (advanced) => {
    mode.advanced = advanced;
    await shows(said([computer, cloud(), mini({ state: "offline", bots: kept, sections: [] })]));
    await search("forge");
    expect(rows()).toEqual([`${MINI}:forge`]);
    expect(all("[data-place-header]").map((header) => header.dataset.placeHeader)).toEqual([MINI]);
    expect(q("[data-place-filter]"), "no pill while searching").toBeNull();
    expect(q("[data-place-add]")).toBeNull();
    expect(host.textContent).not.toContain("No bots match");
  });

  it("looks in every place, whatever the pill said", async () => {
    sessionStorage.setItem("omb.sidebar.place", "cloud");
    await shows(said([computer, cloud(), mini({ state: "offline", bots: kept, sections: [] })]));
    expect(rows()).not.toContain(`${MINI}:forge`);
    await search("render");
    expect(rows()).toEqual([`${MINI}:render`]);
  });
});

describe("the avatars-only sidebar", () => {
  it("has no pill or headers: every place's bots, a line between places", async () => {
    mode.advanced = true;
    answer = async () => said([computer, cloud(), mini()]);
    window.ogb = { placesTogether: page } as never;
    await render(OWN, true);
    expect(q("[data-place-filter], [data-place-header]")).toBeNull();
    expect(rows()).toEqual(expect.arrayContaining(["git", "cloud:atlas", `${MINI}:forge`]));
    expect(all("[data-place-group] [data-sidebar-rail-separator]")).toHaveLength(2);
  });
});
