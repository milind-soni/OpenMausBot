import { Children, createElement, isValidElement, type KeyboardEvent, type MemoExoticComponent, type ReactElement, type ReactNode } from "react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setPinnedCircleOrder } from "@/lib/sidebar-preferences";
import { initialState, type Bot } from "@/state/store";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => false,
}));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));

import { BotListItem, botRowProps } from "./Sidebar";
import { SidebarBotTile, SidebarTileGrid } from "./SidebarTiles";

const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "mausbot", threadId: "t", name: "MausBot", title: "", description: "", notifications: true, color: "chrome",
  unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [], ...extra,
});
const STYLES = join(import.meta.dirname, "..");
const dispatch = vi.fn();
const onMenu = vi.fn();
const props = (candidate: Bot, selected = false) => botRowProps({ ...initialState, bots: [candidate], selectedId: selected ? candidate.id : "", activeView: "chat" }, dispatch, candidate, { density: "comfortable", query: "", onMenu });
const tile = (SidebarBotTile as MemoExoticComponent<(props: Parameters<typeof SidebarBotTile>[0]) => ReactNode>).type;

type Props = { children?: ReactNode; [key: string]: unknown };
function find(tree: ReactNode, attribute: string): ReactElement<Props> | undefined {
  for (const child of Children.toArray(tree)) {
    if (!isValidElement<Props>(child)) continue;
    if (child.props[attribute] !== undefined) return child;
    const found = find(child.props.children, attribute);
    if (found) return found;
  }
}

beforeEach(() => {
  dispatch.mockClear();
  onMenu.mockClear();
  vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800 });
  vi.stubGlobal("HTMLInputElement", class {});
});
afterEach(() => vi.unstubAllGlobals());

describe("the sidebar tiles", () => {
  it.each([true, false])("draws the main tile and a pinned tile the same: 95 by 92, radius 12, a 60px avatar over a one-line 12px regular name (main %s)", (primary) => {
    const html = renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot({ chiefOfStaff: primary })), primary }));
    expect(html).toMatch(new RegExp(`data-sidebar-tile="${primary ? "primary" : "pinned"}"[^>]*class="[^"]*\\bh-\\[88px\\] w-\\[95px\\][^"]*\\brounded-xl\\b`));
    expect(html).toContain('width="60px" height="60px"');
    expect(html).toMatch(/truncate text-center text-\[12px\] leading-4 text-ink"[^>]*>MausBot</);
    expect(html).not.toContain("data-provider-mark");
  });

  it("gives the crown to the main tile only, and only when it is the Chief", () => {
    const tileHtml = (extra: Partial<Bot>, primary: boolean) => renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot(extra)), primary }));
    const main = tileHtml({ chiefOfStaff: true }, true);
    expect(main).toContain('data-testid="chief-badge"');
    expect(main).toContain('title="MausBot · Chief of Staff"');
    expect(tileHtml({ chiefOfStaff: true }, false)).not.toContain('data-testid="chief-badge"');
    expect(tileHtml({}, true)).not.toContain('data-testid="chief-badge"');
  });

  it("fills the selected tile and marks it current and shows working and waiting as a dot on the avatar", () => {
    const selected = renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot(), true), primary: true }));
    expect(selected).toContain('aria-current="page"');
    expect(selected).toContain("[--tile:var(--color-raised)]");
    expect(renderToStaticMarkup(createElement(SidebarBotTile, props(bot({ busy: true }))))).toContain('data-testid="working-dot"');
    expect(renderToStaticMarkup(createElement(SidebarBotTile, props(bot({ activity: "waiting-on-you" }))))).toContain('data-testid="waiting-dot"');
  });

  it("marks unread on pinned tiles and keeps it in the main tile's accessible name only", () => {
    const render = (primary: boolean, extra: Partial<Bot> = {}) =>
      renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot({ unread: true, pinned: !primary, ...extra })), primary }));
    const pinned = render(false);
    expect(pinned).toMatch(/data-testid="unread-dot" aria-hidden="true" class="[^"]*\bbg-accent\b/);
    expect(pinned).toContain('aria-label="MausBot · Unread"');
    const main = render(true);
    expect(main).not.toContain('data-testid="unread-dot"');
    expect(main).toContain('aria-label="MausBot · Unread"');
    expect(render(false, { unread: false })).not.toContain('data-testid="unread-dot"');
    expect(render(false, { activity: "waiting-on-you" })).toContain('data-testid="waiting-dot"');
    expect(render(false, { busy: true })).toContain('data-testid="working-dot"');
    expect(render(false, { waitingForTeammates: true })).toContain('data-testid="teammate-wait-dot"');
  });

  it("shows every bot face at full strength on a tile and on a row, open or not", () => {
    const faded = /data-face-rest|\b(?:grayscale|saturate-\d+)\b/;
    for (const html of [
      renderToStaticMarkup(createElement(SidebarBotTile, props(bot()))),
      renderToStaticMarkup(createElement(SidebarBotTile, { ...props(bot(), true), primary: true })),
      renderToStaticMarkup(createElement(BotListItem, props(bot()))),
      renderToStaticMarkup(createElement(BotListItem, props(bot(), true))),
    ]) expect(html).not.toMatch(faded);
    const css = readdirSync(STYLES).filter((name) => name.endsWith(".css")).map((name) => readFileSync(join(STYLES, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")).join("\n");
    expect(css, "no stylesheet rests bot faces").not.toMatch(/\[data-[\w-]*face[\w-]*\][^{}]*\{[^}]*\b(?:opacity|filter)\s*:/);
  });

  it("shows a failed last turn as a red dot on the tile and on a Simple row, never the orange waiting one", () => {
    const failed = bot({ messages: [{ id: "e1", role: "bot", kind: "activity", at: 2, tool: { name: "error: The site did not answer.", ok: false } }] as Bot["messages"] });
    const html = renderToStaticMarkup(createElement(SidebarBotTile, props(failed)));
    expect(html).toMatch(/data-testid="failed-dot"[^>]*class="[^"]*\bbg-danger\b/);
    expect(html).toContain('aria-label="MausBot · Ran into a problem"');
    expect(html).not.toContain('data-testid="waiting-dot"');
    const row = renderToStaticMarkup(createElement(BotListItem, props(failed)));
    expect(row).toMatch(/data-testid="failed-dot"[^>]*class="[^"]*\bbg-danger\b/);
    expect(row).not.toContain('data-testid="waiting-dot"');
    expect(row).toContain('<span class="sr-only">Ran into a problem</span>');
  });

  it("opens the bot on Enter and its menu from the ContextMenu key", () => {
    let tree: ReactNode;
    function Capture() { tree = tile({ ...props(bot()), primary: true }); return tree; }
    renderToStaticMarkup(createElement(Capture));
    const element = find(tree, "data-sidebar-tile")!;
    const key = (name: string) => (element.props.onKeyDown as (event: KeyboardEvent) => void)({
      key: name, shiftKey: false, preventDefault: vi.fn(), currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 20, width: 94, height: 92 }) },
    } as unknown as KeyboardEvent);
    key("Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "mausbot" });
    key("ContextMenu");
    expect(onMenu).toHaveBeenCalledWith({ botId: "mausbot", x: 57, y: 66 });
  });
});

describe("a tile with a dot", () => {
  it("lands on the thread the dot is about: a tile has no row under it to reach it from", () => {
    const withWork = bot({ threadId: "main", mainThreadId: "main", unread: true, tasks: [{ threadId: "main", title: "Main", createdAt: 1 }, { threadId: "work", title: "@Scout · work", createdAt: 2, unread: true }] });
    let tree: ReactNode;
    function Capture() { tree = tile({ ...props(withWork), primary: true }); return tree; }
    renderToStaticMarkup(createElement(Capture));
    (find(tree, "data-sidebar-tile")!.props.onKeyDown as (event: KeyboardEvent) => void)({ key: "Enter", preventDefault: vi.fn() } as unknown as KeyboardEvent);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "mausbot", threadId: "work" });
  });
});

describe("the tile grid", () => {
  const main = bot({ chiefOfStaff: true });
  const pins = (count: number) => Array.from({ length: count }, (_, index) => bot({ id: `pin${index}`, name: `Pin ${index}`, pinned: true }));
  const grid = (primary: Bot | null, pinned: Bot[]) => {
    const bots = [...(primary ? [primary] : []), ...pinned];
    const row = (candidate: Bot) => botRowProps({ ...initialState, bots, selectedId: "", activeView: "chat" }, dispatch, candidate, { density: "comfortable", query: "", onMenu });
    return renderToStaticMarkup(createElement(SidebarTileGrid, { primary, pinned, row, dispatch }));
  };
  const tiles = (html: string) => [...html.matchAll(/data-sidebar-bot-row="([^"]+)" data-sidebar-tile="([^"]+)" draggable="(true|false)"/g)]
    .map(([, id, kind, draggable]) => `${kind}:${id}${draggable === "true" ? ":drag" : ""}`);

  afterEach(() => setPinnedCircleOrder([]));

  it.each([0, 1, 2, 3, 5])("puts the main bot first, then %i pinned bots, as same-size draggable tiles in one centred, wrapping grid", (count) => {
    const html = grid(main, pins(count));
    expect(tiles(html)).toEqual(["primary:mausbot:drag", ...pins(count).map((pin) => `pinned:${pin.id}:drag`)]);
    expect(html).toMatch(/^<div data-sidebar-tiles="" class="flex max-h-\[40vh\] flex-wrap justify-center gap-x-1 gap-y-3 overflow-y-auto /);
    expect(html.match(/\bh-\[88px\] w-\[95px\]/g)).toHaveLength(count + 1);
    expect(html.match(/width="60px" height="60px"/g)).toHaveLength(count + 1);
    expect(html.match(/data-testid="chief-badge"/g)).toHaveLength(1);
  });

  it("places the main bot where the saved order has it, like any pinned tile", () => {
    setPinnedCircleOrder(["pin2", "mausbot", "pin0"]);
    expect(tiles(grid(main, pins(3)))).toEqual(["pinned:pin2:drag", "primary:mausbot:drag", "pinned:pin0:drag", "pinned:pin1:drag"]);
  });

  it("leads with the main bot when the saved order lacks it", () => {
    setPinnedCircleOrder(["pin2", "pin0"]);
    expect(tiles(grid(main, pins(3)))).toEqual(["primary:mausbot:drag", "pinned:pin2:drag", "pinned:pin0:drag", "pinned:pin1:drag"]);
  });

  it("offers Alt+Up/Down only on a tile that has a neighbour to move past", () => {
    expect(grid(main, [])).not.toContain("aria-keyshortcuts");
    expect(grid(main, pins(1)).match(/aria-keyshortcuts="Alt\+ArrowUp Alt\+ArrowDown"/g)).toHaveLength(2);
  });

  it("shows the pinned tiles alone when there is no main bot, and nothing when there is neither", () => {
    expect(tiles(grid(null, pins(2)))).toEqual(["pinned:pin0:drag", "pinned:pin1:drag"]);
    expect(grid(null, [])).toBe("");
  });

  // A grid taller than its 40vh cap scrolls, and its 8px scrollbar takes from the room.
  it.each([[280, 2], [360, 3]])("fits %ipx of sidebar to %i tiles across, with or without a scrollbar", (width, columns) => {
    const html = grid(main, pins(5));
    const tile = Number(/data-sidebar-tile="primary"[^>]*class="[^"]*\bw-\[(\d+)px\]/.exec(html)![1]);
    const gridClass = /data-sidebar-tiles="" class="([^"]*)"/.exec(html)![1]!;
    const gap = 4 * Number(/\bgap-x-(\d+)\b/.exec(gridClass)![1]);
    const gutters = 2 * 4 * Number(/\bpx-(\d+)\b/.exec(gridClass)![1]);
    const across = (room: number) => Math.floor((room + gap) / (tile + gap));
    expect(across(width - gutters)).toBe(columns);
    expect(across(width - gutters - 8)).toBe(columns);
  });
});
