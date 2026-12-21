import { createElement, type ReactElement, type ReactNode, type RefObject } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamMenuState } from "./SidebarTeamMenu";

const fixture = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  portal: null as { node: ReactElement<{ onMouseDown: () => void; children: ReactElement<{ ref: RefObject<HTMLDivElement | null>; onKeyDown: (event: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void }> }>; target: unknown } | null,
  held: null as null | { shown: boolean; closing: boolean; value: TeamMenuState | null; className: string; exitProps: object },
}));
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return { ...original, useLayoutEffect: (effect: () => void | (() => void)) => fixture.effects.push(effect) };
});
vi.mock("react-dom", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-dom")>();
  return { ...original, createPortal: (node: ReactNode, target: unknown) => {
    fixture.portal = { node: node as NonNullable<typeof fixture.portal>["node"], target };
    return node;
  } };
});
vi.mock("./MenuMotion", () => ({
  useHeldMenuMotion: (value: TeamMenuState | null) => fixture.held ?? { shown: value != null, closing: false, className: "", exitProps: {}, value },
}));

const { TeamContextMenu } = await import("./SidebarTeamMenu");
const listeners = new Map<string, () => void>();
const onClose = vi.fn();
const items = () => createElement("button", { type: "button", role: "menuitem" }, "Delete department");

beforeEach(() => {
  fixture.effects = [];
  fixture.portal = null;
  fixture.held = null;
  listeners.clear();
  onClose.mockReset();
  vi.stubGlobal("document", { body: {} });
  vi.stubGlobal("window", {
    innerWidth: 1_000, innerHeight: 800,
    addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

function render(x = 40, y = 760, menu: TeamMenuState | null = { name: "Home", x, y }) {
  return renderToStaticMarkup(createElement(TeamContextMenu, { menu, onClose, children: items }));
}
function layoutEffects() {
  const cleanups = fixture.effects.map((effect) => effect());
  return () => cleanups.forEach((cleanup) => cleanup?.());
}
function measuredMenu(width: number, height: number) {
  const element = { style: { top: "", left: "" }, getBoundingClientRect: () => ({ width, height }) };
  fixture.portal!.node.props.children.props.ref.current = element as unknown as HTMLDivElement;
  return element;
}

describe("department menu viewport placement", () => {
  it("measures the complete menu so a heading near the bottom keeps Delete inside the viewport", () => {
    const html = render(40, 760);
    const element = measuredMenu(256, 420);
    const cleanup = layoutEffects();
    expect(element.style).toEqual({ top: "372px", left: "40px" });
    expect(html).toContain("Delete department");
    expect(html).toContain('aria-label="Home"');
    expect(fixture.portal?.target).toBe(document.body);
    expect(listeners.has("resize")).toBe(true);
    cleanup();
    expect(listeners.has("resize")).toBe(false);
  });

  it("caps the menu and permits scrolling on a short window", () => {
    window.innerWidth = 220;
    window.innerHeight = 300;
    const html = render(40, 280);
    const element = measuredMenu(204, 284);
    layoutEffects();
    expect(element.style).toEqual({ top: "8px", left: "8px" });
    expect(html).toContain("max-h-[calc(100dvh-16px)]");
    expect(html).toContain("max-w-[calc(100vw-16px)]");
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain("overscroll-contain");
  });

  it("clamps the top and right edges, including negative anchors, and repositions after a resize", () => {
    render(980, -12);
    const element = measuredMenu(256, 420);
    layoutEffects();
    expect(element.style).toEqual({ top: "8px", left: "736px" });
    window.innerHeight = 600;
    window.innerWidth = 700;
    listeners.get("resize")!();
    expect(element.style).toEqual({ top: "8px", left: "436px" });
    fixture.effects = [];
    render(-20, -10);
    const negative = measuredMenu(256, 420);
    layoutEffects();
    expect(negative.style).toEqual({ top: "8px", left: "8px" });
  });

  it("closes from Escape, Tab, and a press outside the sheet", () => {
    render();
    const overlay = fixture.portal!.node;
    const sheet = overlay.props.children;
    overlay.props.onMouseDown();
    expect(onClose).toHaveBeenCalledTimes(1);
    const key = (name: string) => sheet.props.onKeyDown({ key: name, preventDefault: vi.fn(), stopPropagation: vi.fn() });
    key("Escape");
    key("Tab");
    expect(onClose).toHaveBeenCalledTimes(3);
    fixture.effects = [];
    fixture.portal = null;
    expect(render(40, 40, null)).toBe("");
    expect(fixture.portal).toBeNull();
  });

  it("keeps the held items and clamped position while the menu is closing", () => {
    const menu = { name: "Home", x: 40, y: 760 };
    render(40, 760);
    const element = measuredMenu(256, 420);
    const cleanup = layoutEffects();
    expect(element.style).toEqual({ top: "372px", left: "40px" });
    cleanup();
    fixture.effects = [];
    fixture.held = { shown: true, closing: true, value: menu, className: "", exitProps: {} };
    const html = render(40, 760, null);
    expect(html).toContain("Delete department");
    expect(html).toContain('aria-label="Home"');
    const closing = measuredMenu(256, 0);
    closing.style.top = element.style.top;
    closing.style.left = element.style.left;
    layoutEffects();
    expect(closing.style).toEqual({ top: "372px", left: "40px" });
    expect(listeners.has("resize")).toBe(false);
  });
});
