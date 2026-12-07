// @vitest-environment happy-dom
// "Move to" in the real Sidebar's bot menu, in Simple and Advanced: with the switch off the menu and the moved rows are
// exactly as they were (Move to My Cloud where it always was, one row for the bots on My Cloud); with it on, one "Move
// to" flyout lists the places, a move shows on the bot's own row, and its menu cancels it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import type { PlaceMoveState } from "@/lib/place-move";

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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  known.now = { on: false, places: [], moves: [] };
  window.ogb = { placeMove, cloudSendPage } as never;
  for (const fn of [...Object.values(placeMove), ...Object.values(cloudSendPage)]) fn.mockClear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.innerHTML = ""; vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; });

describe("with the switch off, the bot menu and the moved rows are as they were", () => {
  it("Simple: Move to My Cloud sits under More, and there is no Move to", async () => {
    mode.advanced = false;
    await render();
    await openMenu();
    const top = labels("[data-bot-menu]:not([data-bot-menu-flyout])");
    expect(top).not.toContain("Move to");
    expect(q("[data-bot-menu-place]")).toBeNull();
    await click(q("[data-bot-menu-more]"));
    expect(labels("[data-bot-menu-flyout=more]")).toContain("Move to My Cloud");
  });

  it("Advanced: Move to My Cloud is a flat item, and there is no Move to", async () => {
    mode.advanced = true;
    await render();
    await openMenu();
    const items = labels("[data-bot-menu]");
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
