// @vitest-environment happy-dom
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeEdges, setEdgePin } from "@/lib/edge-pull";

const fixture = vi.hoisted(() => ({ values: [] as unknown[], index: 0, admin: true as boolean | null, team: false, advanced: false, state: {} as Record<string, unknown>, dispatch: vi.fn() }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    return [fixture.values[index], (next: unknown) => {
      fixture.values[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(fixture.values[index]) : next;
    }];
  },
  useRef: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = { current: initial };
    return fixture.values[index];
  },
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
  useEffect: () => {},
  useLayoutEffect: () => {},
}));
vi.mock("react-dom", () => ({ createPortal: (node: ReactNode) => node }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("./MenuMotion", () => ({
  useMenuMotion: (open: boolean) => ({ shown: open, closing: false, className: "", exitProps: {} }),
  useHeldMenuMotion: (value: unknown) => ({ shown: value !== null, value, closing: false, className: "", exitProps: {} }),
}));
vi.mock("./DesktopCapabilities", async () => {
  const { initialDesktopCapabilities } = await import("@/lib/desktop");
  return { useDesktopCapabilities: () => ({ capabilities: initialDesktopCapabilities() }), windowFramed: () => false };
});
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, ...fixture.team ? { config: { team: { id: "acme", name: "Acme" } } } : {}, ...fixture.state }, dispatch: fixture.dispatch }) };
});

import { Sidebar } from "./Sidebar";
import { NewBotItems } from "./LivesOn";
const drawSidebar = (Sidebar as unknown as { type: (props: import("react").ComponentProps<typeof Sidebar>) => import("react").ReactNode }).type;

type Props = { children?: ReactNode; onClick?: () => void; role?: string; className?: string; [key: string]: unknown };
function nodes(value: ReactNode): ReactElement<Props>[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement<Props>(child)) return [];
    return [child, ...nodes(child.props.children)];
  });
}
function words(value: ReactNode): string {
  return Children.toArray(value).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    return isValidElement<Props>(child) ? words(child.props.children) : "";
  }).join("");
}
function render() {
  fixture.index = 0;
  return nodes(drawSidebar({ open: true, onClose: () => {} }));
}
function openPlusMenu(admin: boolean | null, team = false, state: Record<string, unknown> = {}) {
  fixture.values = [];
  fixture.admin = admin;
  fixture.team = team;
  fixture.state = state;
  render().find((node) => node.type === "button" && String(node.props["aria-label"]).startsWith("New"))!.props.onClick!();
  return render();
}
/** The menu's items in order; New bot (and New bot on…, with more than one place) is its own component. */
const item = (node: ReactElement<Props>) => node.props.role === "menuitem" || node.type === NewBotItems;
const itemWords = (node: ReactElement<Props>) => (node.type === NewBotItems ? "New bot" : words(node.props.children));
function plusMenu(admin: boolean | null, team = false) {
  return openPlusMenu(admin, team).filter(item).map(itemWords);
}

// Simple on a desktop pulls the sidebar in from the window's edge; these draw it kept open.
beforeEach(() => setEdgePin("left", true));
afterEach(() => closeEdges());

describe("the sidebar's + menu", () => {
  it("offers a new bot, a department, templates and Import… to someone who can make one, and while that isn't known yet", () => {
    const common = ["New bot", "New group chat", "Add department", "Templates", "Import…"];
    expect(plusMenu(null)).toEqual(common);
    expect(plusMenu(true)).toEqual(["Change models for multiple bots", ...common]);
  });

  it("offers a team's User a new bot of their own, and departments, templates and Import… only to its admins in Advanced", () => {
    expect(plusMenu(false, true)).toEqual(["New bot", "New group chat"]);
    expect(plusMenu(true, true)).toEqual(["Change models for multiple bots", "New bot", "New group chat"]);
    fixture.advanced = true;
    try {
      expect(plusMenu(false, true)).toEqual(["New chat", "New bot", "New group chat"]);
      expect(plusMenu(true, true)).toEqual(["New chat", "Change models for multiple bots", "New bot", "New group chat", "Add department", "Templates", "Import…"]);
    } finally { fixture.advanced = false; }
  });

  it("makes the new bot where the person is, as before", () => {
    fixture.dispatch.mockClear();
    (openPlusMenu(true).find((node) => node.type === NewBotItems)!.props.onNewBot as () => void)();
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "newBot" }]]);
  });

  it("offers neither to someone without the admin scope anywhere else, who keeps New group chat", () => {
    expect(plusMenu(false)).toEqual(["New group chat"]);
  });
});

describe("the sidebar's + menu with a long bot name (simple mode)", () => {
  const longName = "A bot with a very long name that would push the menu past the window edge";
  const withLongBot = () => openPlusMenu(true, false, { bots: [{ id: "long", threadId: "t", name: longName, title: "", description: "", notifications: true, color: "green", unread: false, modelSelection: { instanceId: "fake", model: "test" }, messages: [], tasks: [] }], selectedId: "long", activeView: "chat" });

  it("keeps the right-anchored menu no wider than the sidebar, so it can't run off the left edge", () => {
    const menu = withLongBot().find((node) => node.props.role === "menu")!;
    expect(menu.props.className).toContain("end-0");
    expect(menu.props.className).toContain("md:max-w-[calc(min(var(--sidebar-width),var(--sidebar-max))_-_48px)]");
    // Below md the sidebar fills the window, so the menu is capped by the window instead.
    expect(menu.props.className).toMatch(/(^|\s)max-w-\[calc\(100vw_-_48px\)\]/);
  });

  it("caps the menu by the sidebar's own cap, which is narrower than a saved width while a side panel is open", () => {
    const root = (state: Record<string, unknown>) => openPlusMenu(true, false, state).find((node) => node.type === "aside")!;
    const style = (state: Record<string, unknown>) => root(state).props.style as Record<string, string>;
    expect(style({ computerOpen: true })["--sidebar-max"]).toBe("280px");
    expect(style({ inspectorOpen: true })["--sidebar-max"]).toBe("280px");
    expect(style({})["--sidebar-max"]).toBe("calc(100vw - 320px)");
    expect(root({ computerOpen: true }).props.className).toContain("md:max-w-[var(--sidebar-max)]");
  });

  it("starts a blank conversation with the open bot and makes nothing itself", () => {
    fixture.dispatch.mockClear();
    withLongBot().filter((node) => node.props.role === "menuitem")[0]!.props.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "newTask", botId: "long" }]]);
  });

  it("truncates the bot's name in New conversation with … and keeps the full name on hover", () => {
    const item = withLongBot().filter((node) => node.props.role === "menuitem")[0];
    const label = nodes(item.props.children).find((node) => node.type === "span" && node.props.title === longName);
    expect(label?.props.className).toContain("truncate");
    expect(label?.props.className).toContain("min-w-0");
  });
});

describe("the sidebar's + menu with a room open", () => {
  const room = { id: "room", name: "Launch room", threadId: "current", memberIds: [], messages: [], tasks: [], unread: false, createdAt: 0,
    defaultResponder: { kind: "auto" } };
  const withRoom = (extra: Record<string, unknown> = {}) => openPlusMenu(true, false, { groups: [{ ...room, ...extra }], selectedId: "room", activeView: "chat" });

  it("offers a new thread in that room first, keeps New group chat, and starts it the way the room's own + does", () => {
    const items = withRoom().filter(item);
    expect(items.map(itemWords)).toEqual(["New thread in Launch room", "Change models for multiple bots", "New bot", "New group chat", "Add department", "Templates", "Import…"]);
    fixture.dispatch.mockClear();
    items[0]!.props.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "newGroupTask", groupId: "room" }]]);
  });

  it("can't start one while the room is busy where it shows its single transcript, which a new thread would move", () => {
    const busy = { ...room, busyBotId: "kiwi", working: true };
    const item = (config: unknown) => openPlusMenu(true, false, { groups: [busy], selectedId: "room", activeView: "chat", config })
      .find((node) => node.props["data-plus-room-thread"] === "room")!;
    expect(item({ features: {} }).props.disabled).toBe(true);
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      expect(item({ features: { roomFeed: true, roomFeedSince: 1 } }).props.disabled).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers none for a bot-to-bot room", () => {
    expect(withRoom({ dm: true }).filter((node) => node.props.role === "menuitem").map((node) => words(node.props.children))).not.toContain("New thread in Launch room");
  });
});
