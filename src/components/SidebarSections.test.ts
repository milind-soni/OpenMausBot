// @vitest-environment happy-dom
import { createElement, createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOTS_SECTION_ID, userSectionId } from "@/lib/sidebar-layout";
import { SIDEBAR_COLLAPSED_SECTIONS_KEY, SIDEBAR_SECTION_ORDER_KEY } from "@/lib/sidebar-preferences";
import { useSidebarSections } from "./SidebarSections";
import type { DepartmentOrder } from "./bot-sections";

const [sales, ops] = [userSectionId("Sales"), userSectionId("Ops")];
let root: Root;
let shown: ReturnType<ReturnType<typeof useSidebarSections>["arrange"]>;

function Probe({ departments, simple = false }: { departments: DepartmentOrder | null; simple?: boolean }) {
  const sections = useSidebarSections({ simple, rail: false, density: "comfortable", query: "", label: (id) => id, sidebarRef: createRef(), departments });
  shown = sections.arrange([BOTS_SECTION_ID, sales, ops]);
  return null;
}

const render = (departments: DepartmentOrder | null, simple = false) => flushSync(() => root.render(createElement(Probe, { departments, simple })));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  localStorage.clear();
  // This device had put Ops first, with the bots between the two departments.
  localStorage.setItem(SIDEBAR_SECTION_ORDER_KEY, JSON.stringify([ops, BOTS_SECTION_ID, sales]));
  root = createRoot(document.createElement("div"));
});
afterEach(() => root.unmount());

describe("the sidebar's departments", () => {
  it("follow the workspace's order, the same on every device, while the built-in sections keep this device's places", () => {
    render({ order: ["Sales", "Ops"], save: vi.fn(async () => true), offer: vi.fn() });
    expect(shown.sectionIds).toEqual([sales, BOTS_SECTION_ID, ops]);
  });

  it("save a move for every device", () => {
    const save = vi.fn(async () => true);
    render({ order: ["Sales", "Ops"], save, offer: vi.fn() });
    // Up past the bots, then past Sales.
    flushSync(() => shown.header(ops).onMove(-1));
    expect(shown.sectionIds).toEqual([sales, ops, BOTS_SECTION_ID]);
    flushSync(() => shown.header(ops).onMove(-1));
    expect(save).toHaveBeenLastCalledWith(["Ops", "Sales"]);
  });

  it("offer this device's order to the workspace once, so the first device to update keeps its departments where they were", async () => {
    const save = vi.fn(async () => true);
    const offer = vi.fn();
    render({ order: ["Sales", "Ops"], save, offer });
    await settle();
    render({ order: ["Sales", "Ops"], save, offer });
    await settle();
    expect(offer).toHaveBeenCalledTimes(1);
    expect(offer).toHaveBeenCalledWith(["Ops", "Sales"]);
    expect(save).not.toHaveBeenCalled();
  });

  it("follow the workspace's order in Simple too, and a Simple move saves it for every device", () => {
    const save = vi.fn(async () => true);
    render({ order: ["Sales", "Ops"], save, offer: vi.fn() }, true);
    expect(shown.sectionIds.filter((id) => id !== BOTS_SECTION_ID)).toEqual([sales, ops]);
    flushSync(() => shown.header(ops).onMove(-1));
    expect(save).toHaveBeenLastCalledWith(["Ops", "Sales"]);
  });

  it("stay in this device's order for a person who may not change the workspace's", () => {
    render(null);
    expect(shown.sectionIds).toEqual([ops, BOTS_SECTION_ID, sales]);
  });
});

describe("a sidebar whose departments nest", () => {
  const [rootId, childId, otherId] = [userSectionId("Root"), userSectionId("Child"), userSectionId("Other")];
  const parents = { Child: "Root" };
  let hook: ReturnType<typeof useSidebarSections>;

  function Nested({ parents: of, natural = [rootId, childId, otherId] }: { parents: Record<string, string>; natural?: string[] }) {
    hook = useSidebarSections({ simple: false, rail: false, density: "comfortable", query: "", label: (id) => id, sidebarRef: createRef(), departments: null, parents: of });
    shown = hook.arrange(natural);
    return null;
  }
  const nested = (collapsed: string[] = []) => {
    localStorage.setItem(SIDEBAR_SECTION_ORDER_KEY, JSON.stringify([rootId, childId, otherId]));
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify(collapsed));
    flushSync(() => root.render(createElement(Nested, { parents })));
  };
  const drag = (clientY: number, data: Record<string, string> = {}) => ({
    preventDefault: () => {}, clientY,
    currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 100 }) },
    dataTransfer: { effectAllowed: "move", dropEffect: "move", types: Object.keys(data), setData: (type: string, value: string) => { data[type] = value; }, getData: (type: string) => data[type] ?? "" },
  }) as never;

  it("announces a move only when the order changes, even with a department folded over its children", () => {
    nested([rootId]);
    expect(shown.sectionIds).toEqual([rootId, otherId]);
    flushSync(() => shown.header(rootId).onMove(-1));
    expect(hook.announcement).toBe("");
    flushSync(() => shown.header(otherId).onMove(-1));
    expect(hook.announcement).toContain(otherId);
  });

  it("takes a drop beside a sibling and none inside another department's subtree", () => {
    nested();
    expect(shown.sectionIds).toEqual([rootId, childId, otherId]);
    const carried: Record<string, string> = {};
    flushSync(() => shown.header(otherId).onDragStart(drag(0, carried)));
    flushSync(() => shown.zone(childId).onDragOver(drag(10, carried)));
    expect(shown.dropLine(childId, "before")).toBeNull();
    flushSync(() => shown.zone(rootId).onDragOver(drag(10, carried)));
    expect(shown.dropLine(rootId, "before")).not.toBeNull();
    flushSync(() => shown.zone(rootId).onDrop(drag(10, carried)));
    expect(shown.sectionIds).toEqual([otherId, rootId, childId]);
    expect(hook.announcement).toContain(otherId);
  });

  it("takes no drop the hierarchy already shows, so nothing is saved or announced", () => {
    // The stored order has Child below Other, so the sidebar already shows it right under Root: dropping Other before
    // Last stores the order the sidebar is showing, and moves no row.
    const lastId = userSectionId("Last"), stored = [rootId, otherId, childId, lastId];
    localStorage.setItem(SIDEBAR_SECTION_ORDER_KEY, JSON.stringify(stored));
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([]));
    flushSync(() => root.render(createElement(Nested, { parents, natural: stored })));
    expect(shown.sectionIds).toEqual([rootId, childId, otherId, lastId]);
    const carried: Record<string, string> = {};
    flushSync(() => shown.header(otherId).onDragStart(drag(0, carried)));
    flushSync(() => shown.zone(lastId).onDragOver(drag(10, carried)));
    expect(shown.dropLine(lastId, "before")).toBeNull();
    flushSync(() => shown.zone(lastId).onDrop(drag(10, carried)));
    expect(hook.announcement).toBe("");
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTION_ORDER_KEY)!)).toEqual(stored);
  });
});
