// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SidebarSectionHeader } from "./SidebarSectionHeader";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

const render = (props: Partial<Parameters<typeof SidebarSectionHeader>[0]>) => flushSync(() => root.render(createElement(SidebarSectionHeader, {
  name: "This computer", collapsed: false, reorderable: false, dragging: false, onToggle: () => {}, ...props,
})));
const chevron = () => container.querySelector<SVGElement>("[data-section-chevron]")!;

describe.each([true, false])("the section chevron, line=%s", (line) => {
  it("is one element that turns rather than a second glyph swapped in", () => {
    render({ line, department: true });
    const open = chevron();
    expect(open.dataset.sectionChevron).toBe("open");
    expect(open.classList).toContain("lucide-chevron-right");
    expect(open.classList).toContain("rotate-90");
    expect(open.classList).toContain("chevron-turn");
    expect(open.classList).toContain("motion-reduce:transition-none");

    render({ line, department: true, collapsed: true, attention: { waiting: 1, unread: 2, working: 0 } });
    expect(chevron()).toBe(open);
    expect(open.dataset.sectionChevron).toBe("closed");
    expect(open.classList).toContain("lucide-chevron-right");
    expect(open.classList).not.toContain("rotate-90");
    expect(container.querySelectorAll(".lucide-chevron-down")).toHaveLength(0);
  });

  it("keeps the chevron at the end after the name and attention marks", () => {
    render({ line, department: true, collapsed: true, attention: { waiting: 1, unread: 2, working: 0 } });
    const name = [...container.querySelectorAll("span")].find((span) => span.textContent === "This computer")!;
    expect(name.compareDocumentPosition(chevron()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const marks = container.querySelectorAll("[data-section-mark]");
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) expect(mark.compareDocumentPosition(chevron()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("the Simple line's chevron", () => {
  it("keeps the same chevron mounted for hover and keyboard focus", () => {
    render({ line: true, department: true, onMenu: () => {}, reserveMenu: true });
    expect(chevron().getAttribute("class")).not.toMatch(/opacity-0/);
  });

  it("aligns the chevron at the end when attention changes", () => {
    render({ line: true, department: true, collapsed: true, attention: { waiting: 0, unread: 1, working: 0 } });
    const trail = container.querySelector<HTMLElement>("[data-section-trail]")!;
    expect(chevron().classList).toContain("ms-auto");
    expect(trail.nextElementSibling).toBe(chevron());
    expect(trail.querySelector("[data-section-mark='unread']")).not.toBeNull();
    render({ line: true, department: true, collapsed: false });
    expect(container.querySelector("[data-section-trail]")).toBe(trail);
    expect(trail.querySelector("[data-section-mark]")).toBeNull();
  });
});
