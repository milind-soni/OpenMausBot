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

  it("sits right after the name, and the collapsed section's marks come after it", () => {
    render({ line, department: true, collapsed: true, attention: { waiting: 1, unread: 2, working: 0 } });
    const name = [...container.querySelectorAll("span")].find((span) => span.textContent === "This computer")!;
    expect(name.nextElementSibling).toBe(chevron());
    const marks = container.querySelectorAll("[data-section-mark]");
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) expect(chevron().compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("the Simple line's chevron", () => {
  it("is always shown, not only on hover", () => {
    render({ line: true, department: true, onMenu: () => {}, reserveMenu: true });
    expect(chevron().getAttribute("class")).not.toMatch(/opacity-0/);
  });

  it("keeps the marks in an end slot with room held for them, so their arrival does not move the chevron", () => {
    render({ line: true, department: true, collapsed: true, attention: { waiting: 0, unread: 1, working: 0 } });
    const trail = container.querySelector<HTMLElement>("[data-section-trail]")!;
    expect(trail.classList).toContain("ms-auto");
    expect(trail.classList).toContain("min-w-10");
    expect(trail.querySelector("[data-section-mark='unread']")).not.toBeNull();
    render({ line: true, department: true, collapsed: false });
    expect(container.querySelector("[data-section-trail]")).toBe(trail);
    expect(trail.querySelector("[data-section-mark]")).toBeNull();
  });
});
