// @vitest-environment happy-dom
// "Move to" in the real Sidebar's bot menu, in Simple and Advanced: with the switch off the menu and the moved rows are
// exactly as they were (Move to My Cloud where it always was, one row for the bots on My Cloud); with it on, one "Move
// to" flyout lists the places, a move shows on the bot's own row, and its menu cancels it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import type { PlaceMoveState, PlaceMoveView } from "@/lib/place-move";
import type { PlacesTogetherState } from "@/lib/places-together";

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
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

const { Sidebar } = await import("./Sidebar");
const { BotEditorStore, initialState } = await import("@/state/store");
const { resetPlaceMovesForTest } = await import("@/lib/place-move");
const { PlaceMovesSettled } = await import("./MoveTo");
const { resetPlacesTogetherForTest } = await import("@/lib/places-together");
const { resetPlaceRowsForTest } = await import("@/lib/place-rows");
const { resetPlaceListForTest } = await import("@/lib/place-list");
const { closeEdges, setEdgePin } = await import("@/lib/edge-pull");

const MINI = { key: "s0a1b2c3d", name: "Mac mini" };
const bot = (id: string, extra: Partial<Bot> = {}): Bot => ({
  id, name: id[0]!.toUpperCase() + id.slice(1), threadId: `${id}-t`, title: "", description: "", color: "green", unread: false,
  notifications: true, messages: [], modelSelection: { instanceId: "test", model: "test" },
  tasks: [{ threadId: `${id}-t`, title: "Chat", createdAt: 1 }], ...extra,
});
const onCloud = (id: string) => bot(id, { hidden: true, movedTo: { state: "moved", at: 1, team: { id: "my-cloud", name: "My Cloud" } } } as Partial<Bot>);
const onMini = (id: string) => bot(id, { hidden: true, movedTo: { state: "moved", at: 1, team: { id: `place-${MINI.key}`, name: MINI.name } } } as Partial<Bot>);
const OWN = [bot("scout"), bot("ledger")];

const known: { now: PlaceMoveState } = { now: { on: false, places: [], moves: [] } };
const placeMove = {
  state: vi.fn(async () => known.now), facts: vi.fn(async () => null), start: vi.fn(async () => ({ started: true })),
  cancel: vi.fn(async () => ({ cancelled: true, moves: [] })), retry: vi.fn(async () => ({ moves: [] })), seen: vi.fn(async () => ({ moves: [] })),
  open: vi.fn(async () => ({ opened: true })), onChanged: vi.fn(() => () => {}),
};
const cloudSendPage = {
  botMoveState: vi.fn(async () => ({ available: true, moving: [] })), notice: vi.fn(async () => null), onNotice: vi.fn(() => () => {}),
  moveChanges: vi.fn(async () => null), moveBots: vi.fn(async () => ({ available: true, moving: [] })), openMyCloud: vi.fn(async () => {}), dismiss: vi.fn(async () => ({})),
};

let host: HTMLDivElement, root: Root;
const q = (selector: string) => document.body.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
const labels = (selector: string) => all(`${selector} > [role^="menuitem"], ${selector} > button`).map((item) => item.textContent?.trim() ?? "");
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };
const tree = (bots: Bot[]) => createElement(BotEditorStore, {
  value: { state: { ...initialState, connected: true, bots, selectedId: bots[0]!.id, hydrated: true as const }, dispatch: vi.fn(),
    flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(Sidebar, { open: true, onClose: () => {} }),
});
async function render(bots: Bot[] = OWN) {
  resetPlaceMovesForTest();
  await act(async () => root.render(tree(bots)));
  await flush();
  await act(async () => window.dispatchEvent(new Event("focus")));
  await flush();
}
async function openMenu(botId = "scout") {
  await act(async () => q(`[data-sidebar-bot-row="${botId}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 })));
  await flush();
}
const click = async (element: HTMLElement | null) => { expect(element).toBeTruthy(); await act(async () => element!.click()); await flush(); };

// Simple on a desktop pulls the sidebar in from the window's edge; these draw it kept open.
beforeEach(() => setEdgePin("left", true));
afterEach(() => closeEdges());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  known.now = { on: false, places: [], moves: [] };
  window.ogb = { placeMove, cloudSendPage } as never;
  for (const fn of [...Object.values(placeMove), ...Object.values(cloudSendPage)]) fn.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  // Another place's menu is kept by its module while open: closed here, so it never carries into the next test.
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  await act(async () => root.unmount()); host.remove(); document.body.innerHTML = "";
  resetPlacesTogetherForTest(); resetPlaceRowsForTest(); resetPlaceListForTest();
  vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb;
});

describe("with the switch off, the bot menu and the moved rows are as they were", () => {
  it("Simple: Move to My Cloud sits under More, and there is no Move to", async () => {
    mode.advanced = false;
    await render();
    await openMenu();
    const top = labels("[data-bot-menu]:not([data-bot-menu-flyout])");
    expect(top).toEqual(["Pin", "Move to department", "Mark as unread", "New threadCtrl Shift N", "View threads", "Set as main thread", "Rename", "Publish", "More", "Archive", "Delete bot"]);
    expect(top).not.toContain("Move to");
    expect(q("[data-bot-menu-place]")).toBeNull();
    await click(q("[data-bot-menu-more]"));
    expect(labels("[data-bot-menu-flyout=more]")).toEqual(["Edit profile", "Pause bot", "Pause every bot", "Make Chief of Staff", "Duplicate", "Move to My Cloud", "Copy conversation ID"]);
  });

  it("Advanced: Move to My Cloud is a flat item, and there is no Move to", async () => {
    mode.advanced = true;
    await render();
    await openMenu();
    const items = labels("[data-bot-menu]");
    expect(items, "exactly as on main, in order").toEqual(["New threadCtrl Shift N", "New thread in a working folder…", "New folder", "Delete all threads…", "Pin", "Make Chief of Staff", "Move to department", "Mark as Unread",
      "Mark all conversations as read", "Edit Profile", "Duplicate", "Pause bot", "Pause every bot", "Publish", "Copy conversation ID", "Move to My Cloud", "Archive", "Delete bot"]);
    expect(items).toContain("Move to My Cloud");
    expect(items).not.toContain("Move to");
    expect(q("[data-bot-menu-place]")).toBeNull();
  });

  it.each([false, true])("advanced %s: the bots on My Cloud share one row, with no menu; a bot on a server has its own row", async (advanced) => {
    mode.advanced = advanced;
    await render([...OWN, onCloud("ivy"), onCloud("bo"), onMini("rover")]);
    expect(all("[data-moved-to-my-cloud]").map((row) => row.textContent)).toEqual(["2 bots live on My Cloud"]);
    expect(all("[data-moved-to-place]").map((row) => row.textContent)).toEqual(["Rover lives on Mac mini"]);
    expect(q("[data-moved-row-actions]")).toBeNull();
  });
});

const OLD = { key: "s9f3a61c2", name: "Old box" };
const ON: PlaceMoveState = { on: true, places: [{ ...MINI, state: "ready" }, { ...OLD, state: "update" }], sources: [{ ...MINI, state: "ready" }, { key: "cloud", name: "My Cloud", state: "ready" }], moves: [], here: { name: "Work laptop" } };
const going = (over: Partial<PlaceMoveView> = {}): PlaceMoveView => ({ bot: { id: "scout", name: "Scout" }, to: MINI, state: "moving", step: "copy", cancel: true, progress: { done: 2, total: 5 }, ...over });
const placeRows = () => all("[data-bot-menu-flyout=place] [data-move-to]").map((row) => `${row.dataset.moveTo}${row.hasAttribute("disabled") ? " (dimmed)" : ""}: ${row.textContent}`);

describe("with the switch off, another place's row keeps its one item", () => {
  it.each([false, true])("advanced %s: My Cloud's row of a bot that moved there from here offers only Open on My Cloud's page", async (advanced) => {
    mode.advanced = advanced;
    const together = { v: 1, available: true, on: true, here: "computer", home: "computer", arranged: [],
      other: { home: "cloud", state: "ready", bots: [{ home: "cloud", id: "ivy", threadId: "t-ivy", name: "Ivy", color: "blue" }], newBot: true } } as unknown as PlacesTogetherState;
    window.ogb = { placeMove, cloudSendPage, placesTogether: { state: vi.fn(async () => together), open: vi.fn(async () => true), openInPlace: vi.fn(async () => ({ ok: true })),
      onChanged: vi.fn(() => () => {}), arrange: vi.fn(async (entries: unknown[]) => entries) } } as never;
    await render([...OWN, onCloud("ivy")]);
    await click(q('[data-placed-actions="cloud:ivy"]'));
    expect(all("[data-placed-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Open on My Cloud's page"]);
    expect(q("[data-move-to-open]")).toBeNull();
  });
});

describe("with the switch on, one Move to lists every place", () => {
  it.each([false, true])("advanced %s: Move to replaces Move to My Cloud and Move to {server}; its rows open the confirms that exist", async (advanced) => {
    mode.advanced = advanced;
    known.now = ON;
    await render();
    await openMenu();
    if (!advanced) {
      const top = labels("[data-bot-menu]:not([data-bot-menu-flyout])");
      expect(top.indexOf("Move to"), "beside Move to department, at the top of the Simple menu").toBe(top.indexOf("Move to department") + 1);
      await click(q("[data-bot-menu-more]"));
      expect(labels("[data-bot-menu-flyout=more]")).not.toContain("Move to My Cloud");
      expect(labels("[data-bot-menu-flyout=more]").some((label) => label.startsWith("Move to "))).toBe(false);
      await openMenu();
    } else {
      const items = labels("[data-bot-menu]");
      expect(items).toContain("Move to");
      expect(items).not.toContain("Move to My Cloud");
      expect(items).not.toContain("Move to Mac mini");
    }
    await click(q("[data-bot-menu-place]"));
    expect(placeRows()).toEqual(["cloud: My CloudWorks when this computer is off", `${MINI.key}: Mac miniYour own server`, `${OLD.key} (dimmed): Old boxUpdate Old box to move bots here`]);
    await click(q(`[data-move-to="${MINI.key}"]`));
    expect(placeMove.facts).toHaveBeenCalledWith("scout", MINI.key);
    expect(q("[data-bot-menu]")).toBeNull();
    expect(document.body.textContent).toContain("Move Scout to Mac mini?");
    await click([...document.body.querySelectorAll<HTMLElement>("button")].find((entry) => entry.textContent === "Move") ?? null);
    expect(placeMove.start).toHaveBeenCalledWith("scout", MINI.key);
    await openMenu();
    await click(q("[data-bot-menu-place]"));
    await click(q("[data-move-to=cloud]"));
    expect(document.body.textContent).toContain("Move Scout to My Cloud?");
  });

  it("the Chief of Staff's servers are dimmed with why; the helper every place has gets no Move to", async () => {
    mode.advanced = true;
    known.now = ON;
    await render([bot("scout", { chiefOfStaff: true }), bot("helper", { defaultBot: { v: 1 } } as unknown as Partial<Bot>)]);
    await openMenu();
    await click(q("[data-bot-menu-place]"));
    expect(placeRows().slice(1)).toEqual([`${MINI.key} (dimmed): Mac miniYour Chief of Staff stays with its team`, `${OLD.key} (dimmed): Old boxYour Chief of Staff stays with its team`]);
    await openMenu("helper");
    expect(q("[data-bot-menu-place]")).toBeNull();
  });

  it.each([false, true])("advanced %s: a bot on its way says how far on its row, and its menu cancels instead of moving it again", async (advanced) => {
    mode.advanced = advanced;
    known.now = { ...ON, moves: [going()] };
    await render();
    expect(q('[data-sidebar-bot-row="scout"] [data-row-move-text]')!.textContent).toBe("Moving to Mac mini… 40%");
    expect(q('[data-sidebar-bot-row="ledger"] [data-row-move-text]')).toBeNull();
    expect(q("[data-row-move-note]"), "no line under the row while it goes well").toBeNull();
    await openMenu();
    expect(q("[data-bot-menu-place]")).toBeNull();
    const cancel = all("[data-bot-menu] [role=menuitem]").find((item) => item.textContent === "Cancel move") ?? null;
    await click(cancel);
    expect(placeMove.cancel).toHaveBeenCalledWith("scout");
  });

  it("each step of the move has its own words on the row", async () => {
    mode.advanced = false;
    for (const [view, words] of [
      [going({ progress: undefined }), "Moving to Mac mini…"],
      [going({ step: "freeze" }), "Moves to Mac mini once it's done answering"],
      [going({ state: "finishing", step: "switch", cancel: false }), "Finishing the move to Mac mini…"],
      [going({ state: "cancelling", cancel: false }), "Cancelling the move…"],
    ] as const) {
      known.now = { ...ON, moves: [view] };
      await render();
      expect(q('[data-sidebar-bot-row="scout"] [data-row-move-text]')!.textContent).toBe(words);
      await act(async () => root.unmount()); root = createRoot(host);
    }
  });

  it.each([false, true])("advanced %s: a move that failed says so on a quiet line under the row, with Try again, the detail and Cancel", async (advanced) => {
    mode.advanced = advanced;
    known.now = { ...ON, moves: [going({ state: "failed", code: "failed", detail: "fetch failed", error: "Scout couldn't move to Mac mini yet. It's still here and working. It tries again by itself." })] };
    await render();
    expect(q('[data-sidebar-bot-row="scout"] [data-row-move-text]'), "the row keeps its own line: the bot is still here and working").toBeNull();
    expect(q("[data-row-move-note=failed] [data-row-move-line]")!.textContent).toBe("Scout couldn't move to Mac mini yet. It's still here and working. It tries again by itself.");
    expect(q("[data-row-move-copy]")).toBeTruthy();
    await click(q("[data-row-move-retry]"));
    expect(placeMove.retry).toHaveBeenCalled();
    await openMenu();
    expect(all("[data-bot-menu] [role=menuitem]").map((item) => item.textContent).filter((label) => label === "Try again" || label === "Cancel move")).toEqual(["Try again", "Cancel move"]);
  });

  it("a bot back here says so under its row, with what stays off, until closed; a bot that went elsewhere is closed by itself", async () => {
    known.now = { ...ON, moves: [{ bot: { id: "scout", name: "Scout" }, to: { key: "computer", name: "Work laptop" }, from: MINI, state: "done", step: "done", cancel: false, offHere: { webhooks: ["Orders"], tools: [] } },
      { bot: { id: "rover", name: "Rover" }, to: MINI, state: "done", step: "done", cancel: false }] };
    await render([...OWN, onMini("rover")]);
    expect(q("[data-row-move-note=done]")!.textContent).toContain("Scout is back on this computer.Some of its webhooks and tools are off on this computer until you turn them on.");
    await click(q("[data-row-move-close]"));
    expect(placeMove.seen).toHaveBeenCalledWith("scout");
    await act(async () => root.render(createElement(PlaceMovesSettled)));
    await flush();
    expect(placeMove.seen).toHaveBeenCalledWith("rover");
    expect(placeMove.seen).not.toHaveBeenCalledWith("ledger");
  });

  it.each([false, true])("advanced %s: the bots on My Cloud get a row each, whose Move to brings that one back", async (advanced) => {
    mode.advanced = advanced;
    known.now = ON;
    await render([...OWN, onCloud("ivy"), onCloud("bo"), onMini("rover")]);
    expect(all("[data-moved-to-my-cloud]").map((row) => row.textContent)).toEqual(["Ivy lives on My Cloud", "Bo lives on My Cloud"]);
    await click(all("[data-moved-row-actions]")[1] ?? null);
    await click(q("[data-move-to-open]"));
    await click(q("[data-move-to=computer]"));
    expect(placeMove.facts).toHaveBeenCalledWith("bo", "computer");
  });
});

describe("with every place in one list, another place's row of a bot that moved there from here has the way back", () => {
  const cloudRows = [{ home: "cloud" as const, id: "ivy", threadId: "t-ivy", name: "Ivy", color: "blue" }, { home: "cloud" as const, id: "atlas", threadId: "t-atlas", name: "Atlas", color: "blue" }];
  const together: PlacesTogetherState = { v: 1, available: true, on: true, here: "computer", home: "computer", other: { home: "cloud", state: "ready", bots: cloudRows, newBot: true }, arranged: [] } as PlacesTogetherState;
  const placesTogether = { state: vi.fn(async () => together), open: vi.fn(async () => true), openInPlace: vi.fn(async () => ({ ok: true })), onChanged: vi.fn(() => () => {}), arrange: vi.fn(async (entries: unknown[]) => entries) };

  it.each([false, true])("advanced %s: My Cloud's row of Ivy offers Move to › This computer; Atlas, made there, offers no Move to", async (advanced) => {
    mode.advanced = advanced;
    known.now = ON;
    window.ogb = { placeMove, cloudSendPage, placesTogether } as never;
    await render([...OWN, onCloud("ivy")]);
    expect(q("[data-moved-to-my-cloud]"), "listed by My Cloud's rows already").toBeNull();
    await click(q('[data-placed-actions="cloud:ivy"]'));
    expect(all("[data-placed-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Open on My Cloud's page", "Move to"]);
    await click(q("[data-move-to-open]"));
    await click(q("[data-move-to=computer]"));
    expect(placeMove.facts).toHaveBeenCalledWith("ivy", "computer");
    expect(document.body.textContent).toContain("Move Ivy to this computer?");
    await click([...document.body.querySelectorAll<HTMLElement>("button")].find((entry) => entry.textContent === "Cancel") ?? null);
    await click(q('[data-placed-actions="cloud:atlas"]'));
    expect(all("[data-placed-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Open on My Cloud's page"]);
  });

  it.each([false, true])("advanced %s: My Cloud's row of Ivy also lists the servers of the person's own, and this computer carries it there", async (advanced) => {
    mode.advanced = advanced;
    known.now = ON;
    window.ogb = { placeMove, cloudSendPage, placesTogether } as never;
    await render([...OWN, onCloud("ivy")]);
    await click(q('[data-placed-actions="cloud:ivy"]'));
    await click(q("[data-move-to-open]"));
    expect(all("[data-placed-menu] [data-move-to], [data-move-to-sheet] [data-move-to]").map((row) => `${row.dataset.moveTo}${row.hasAttribute("disabled") ? " (dimmed)" : ""}: ${row.textContent}`))
      .toEqual(["computer: This computerWhere you are", `${MINI.key}: Mac miniYour own server`, `${OLD.key} (dimmed): Old boxUpdate Old box to move bots here`]);
    await click(q(`[data-move-to=${MINI.key}]`));
    expect(placeMove.facts).toHaveBeenCalledWith("ivy", MINI.key);
    expect(document.body.textContent).toContain("Move Ivy to Mac mini?");
    expect(document.body.textContent).toContain("This computer carries it, so keep it awake until the move is done.");
    await click([...document.body.querySelectorAll<HTMLElement>("button")].find((entry) => entry.textContent === "Move") ?? null);
    expect(placeMove.start).toHaveBeenCalledWith("ivy", MINI.key);
  });

  it("while Ivy is carried to a server, its row on My Cloud says where to, and its menu cancels", async () => {
    known.now = { ...ON, moves: [{ bot: { id: "ivy", name: "Ivy" }, to: MINI, from: { key: "cloud", name: "My Cloud" }, state: "moving", step: "copy", cancel: true, progress: { done: 1, total: 2 } }] };
    window.ogb = { placeMove, cloudSendPage, placesTogether } as never;
    await render([...OWN, onCloud("ivy")]);
    expect(q('[data-sidebar-bot-row="cloud:ivy"] [data-row-move-text]')!.textContent).toBe("Moving to Mac mini… 50%");
    await click(q('[data-placed-actions="cloud:ivy"]'));
    expect(all("[data-placed-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Open on My Cloud's page", "Cancel move"]);
  });

  it("while Ivy comes, its row there says how far, and its menu cancels", async () => {
    known.now = { ...ON, moves: [{ bot: { id: "ivy", name: "Ivy" }, to: { key: "computer", name: "Work laptop" }, from: { key: "cloud", name: "My Cloud" }, state: "moving", step: "copy", cancel: true }] };
    window.ogb = { placeMove, cloudSendPage, placesTogether } as never;
    await render([...OWN, onCloud("ivy")]);
    expect(q('[data-sidebar-bot-row="cloud:ivy"] [data-row-move-text]')!.textContent).toBe("Moving to this computer…");
    await click(q('[data-placed-actions="cloud:ivy"]'));
    expect(all("[data-placed-menu] [role=menuitem]").map((item) => item.textContent)).toEqual(["Open on My Cloud's page", "Cancel move"]);
  });
});
