import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { departmentCardTint } from "./SidebarTeamColor";

describe("SidebarSectionHeader", () => {
  it("exposes collapse and keyboard reorder semantics without a fake grip button", () => {
    const html = renderToStaticMarkup(
      createElement(SidebarSectionHeader, {
        name: "Work",
        collapsed: false,
        onToggle: () => {},
        reorderable: true,
        dragging: false,
      }),
    );

    expect(html).toContain("<button");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain("Delete Work department");
    expect(html.indexOf(">Work</span>")).toBeLessThan(html.indexOf('data-section-chevron="open"'));
    expect(html).not.toContain("uppercase");
  });

  it("marks a coloured department with one solid dot before its name, and leaves an uncoloured one as it was", () => {
    const heading = (props: Partial<Parameters<typeof SidebarSectionHeader>[0]> = {}) => renderToStaticMarkup(
      createElement(SidebarSectionHeader, { name: "Work", collapsed: false, onToggle: () => {}, reorderable: true, dragging: false, department: true, ...props }),
    );
    for (const line of [true, false]) {
      const html = heading({ line, color: "blue" });
      expect(html).toContain('data-section-color="blue"');
      expect(html).toContain("background:#377FE6");
      expect(html.indexOf("data-section-color")).toBeLessThan(html.indexOf(">Work</span>"));
      expect(heading({ line })).not.toContain("data-section-color");
    }
    expect(heading({ department: false, color: "blue" })).not.toContain("data-section-color");
  });

  it("always shows a department's tucked heading, so its card has a name at rest", () => {
    const html = renderToStaticMarkup(
      createElement(SidebarSectionHeader, { name: "Work", collapsed: false, onToggle: () => {}, reorderable: true, dragging: false, line: true, department: true, tucked: true }),
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("text-[12px]");
    expect(html).not.toContain("max-h-0");
  });

  it("keeps another tucked heading in the page for the keyboard and a screen reader, shown by its card", () => {
    const html = renderToStaticMarkup(
      createElement(SidebarSectionHeader, { name: "Bots", collapsed: false, onToggle: () => {}, reorderable: true, dragging: false, line: true, tucked: true }),
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(/max-h-0[^"]*group-hover\/card:max-h-6[^"]*group-has-\[:focus-visible\]\/card:max-h-6[^"]*touch:max-h-6/);
  });

  it("tucks a coloured department's heading like any other: its card wears the colour, light and solid", () => {
    const html = renderToStaticMarkup(
      createElement(SidebarSectionHeader, { name: "Work", collapsed: false, onToggle: () => {}, reorderable: true, dragging: false, line: true, department: true, tucked: true, color: "blue" }),
    );
    expect(html).not.toContain("data-section-color");
    expect(departmentCardTint("blue")?.background).toMatch(/^color-mix\(in srgb, .+ 2\.5%, transparent\)$/);
    expect(departmentCardTint(undefined)).toBeUndefined();
  });

  it("gives a department the same folder and heading type in Advanced, and leaves other headings quiet", () => {
    const heading = (props: Partial<Parameters<typeof SidebarSectionHeader>[0]> = {}) => renderToStaticMarkup(
      createElement(SidebarSectionHeader, { name: "Work", collapsed: false, onToggle: () => {}, reorderable: true, dragging: false, ...props }),
    );
    const department = heading({ department: true });
    expect(department.indexOf("lucide-folder-open")).toBeLessThan(department.indexOf(">Work</span>"));
    expect(department).toContain("text-[15px] leading-5 font-semibold text-ink");
    expect(heading({ department: true, collapsed: true })).not.toContain("lucide-folder-open");
    expect(heading()).not.toContain("lucide-folder");
    expect(heading()).toContain("text-[13px] leading-[18px] text-ink-secondary");
  });

  it.each([false, true])("keeps delete separate from collapse and the context menu, collapsed=%s", (collapsed) => {
    const onContextMenu = () => {};
    const element = SidebarSectionHeader({
      name: "Work",
      collapsed,
      onToggle: () => {},
      onDelete: () => {},
      onContextMenu,
      reorderable: true,
      dragging: false,
    });
    const html = renderToStaticMarkup(element);

    expect(element.props.onContextMenu).toBe(onContextMenu);
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('aria-label="Delete Work department"');
    expect(html).toContain(`aria-expanded="${!collapsed}"`);
    expect(html.match(/<button\b/g)).toHaveLength(2);
    expect(html.indexOf("</button>")).toBeLessThan(html.indexOf('aria-label="Delete Work department"'));
  });

  it("offers Save as template beside Delete in Advanced, and calls it on click", () => {
    const onShare = vi.fn();
    const element = SidebarSectionHeader({ name: "Work", collapsed: false, onToggle: () => {}, onShare, onDelete: () => {}, reorderable: true, dragging: false });
    const html = renderToStaticMarkup(element);
    expect(html).toContain('aria-label="Save Work as a template"');
    expect(html.indexOf('aria-label="Save Work as a template"')).toBeLessThan(html.indexOf('aria-label="Delete Work department"'));
    const find = (node: ReactNode): ReactElement<{ "aria-label"?: string; onClick?: () => void }> | undefined => {
      if (!isValidElement<{ "aria-label"?: string; children?: ReactNode }>(node)) return undefined;
      if (node.props["aria-label"] === "Save Work as a template") return node as ReactElement<{ onClick?: () => void }>;
      for (const child of Children.toArray(node.props.children)) { const found = find(child); if (found) return found; }
      return undefined;
    };
    find(element)!.props.onClick!();
    expect(onShare).toHaveBeenCalledOnce();
  });

  it("renders collapsed attention signals in the heading", () => {
    const html = renderToStaticMarkup(
      createElement(SidebarSectionHeader, {
        name: "Bot Chats",
        collapsed: true,
        attention: { waiting: 1, unread: 2, working: 1 },
        onToggle: () => {},
        reorderable: false,
        dragging: false,
      }),
    );

    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("1 waiting for you");
    expect(html).toContain("2 unread");
    expect(html).toContain("1 working");
  });

  it("retains the accessible attention summary when the heading cannot collapse", () => {
    const html = renderToStaticMarkup(
      createElement(SidebarSectionHeader, {
        name: "Bot Chats",
        collapsed: false,
        attention: { waiting: 1, unread: 2, working: 1 },
        reorderable: false,
        dragging: false,
      }),
    );

    expect(html).not.toContain("<button");
    expect(html).toContain('class="sr-only"');
    expect(html).toContain("1 waiting for you");
    expect(html).toContain("2 unread");
    expect(html).toContain("1 working");
  });
});

type Props = { children?: ReactNode; [key: string]: unknown };
function nodes(value: ReactNode): ReactElement<Props>[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement<Props>(child)) return [];
    return [child, ...nodes(child.props.children)];
  });
}

describe("SidebarSectionHeader as a Simple-mode line", () => {
  const line = (props: Partial<Parameters<typeof SidebarSectionHeader>[0]> = {}) => SidebarSectionHeader({
    name: "Work", collapsed: false, onToggle: () => {}, reorderable: true, dragging: false, line: true, ...props,
  }) as ReactElement<Props>;

  it("draws a quiet 13px name with no hairline, and a ⋯ team menu button that shows on hover, with no trash or grip", () => {
    const onMenu = vi.fn();
    const element = line({ onMenu, onDelete: () => {} });
    const html = renderToStaticMarkup(element);
    expect(html).toContain('data-sidebar-section-line=""');
    expect(html).toMatch(/text-\[13px\] leading-\[18px\] text-ink-secondary/);
    expect(html).not.toContain("bg-hairline");
    expect(html).toContain('aria-label="Actions for Work department" title="Actions for Work department" aria-haspopup="menu" aria-expanded="false"');
    expect(html).toMatch(/aria-label="Actions for Work department"[^>]*class="[^"]*\bopacity-0\b[^"]*\bgroup-hover\/section:opacity-100\b[^"]*\baria-expanded:opacity-100\b/);
    expect(html).not.toContain("Delete Work department");
    expect(html).not.toContain("lucide-grip-vertical");
    expect(html).not.toContain("lucide-trash");
    const chevron = /<svg[^>]*data-section-chevron="open"[^>]*>/.exec(html)?.[0] ?? "";
    expect(chevron).toMatch(/class="[^"]*lucide-chevron-right[^"]*\brotate-90\b/);
    expect(html).not.toMatch(/data-section-chevron[^>]*opacity-0/);
    expect(html.indexOf(">Work</span>")).toBeLessThan(html.indexOf("Actions for Work department"));
    const button = { id: "dots" };
    const dots = nodes(element.props.children).find((node) => node.props["aria-label"] === "Actions for Work department")!;
    (dots.props.onClick as (event: { currentTarget: unknown }) => void)({ currentTarget: button });
    expect(onMenu).toHaveBeenCalledExactlyOnceWith(button);
    expect(renderToStaticMarkup(line({ onMenu, menuOpen: true }))).toContain('aria-haspopup="menu" aria-expanded="true"');
    expect(renderToStaticMarkup(line())).not.toContain("Actions for Work department");
  });

  it("reads a department as a heading: a 15px semibold name in ink, on a 36px line set off from the rows above", () => {
    const html = renderToStaticMarkup(line({ department: true }));
    expect(html).toContain("text-[15px] leading-5 font-semibold text-ink");
    expect(html).not.toContain("text-[13px]");
    expect(String(line({ department: true }).props.className).split(" ")).toEqual(expect.arrayContaining(["mt-3", "h-9", "rounded-xl", "touch:h-10"]));
    expect(renderToStaticMarkup(line())).not.toContain("font-semibold");
  });

  it("leads a department with a folder in the avatar column, open while its rows show and closed once collapsed", () => {
    const open = renderToStaticMarkup(line({ department: true }));
    expect(open).toMatch(/<span data-section-mark-icon="" class="me-1 flex w-9 shrink-0 justify-center text-ink-secondary"><svg[^>]*lucide-folder-open[^>]*aria-hidden="true"/);
    expect(open.indexOf("lucide-folder-open")).toBeLessThan(open.indexOf(">Work</span>"));
    const closed = renderToStaticMarkup(line({ department: true, collapsed: true }));
    expect(closed).toMatch(/lucide-folder(?!-open)/);
    expect(closed).not.toContain("lucide-folder-open");
    expect(renderToStaticMarkup(line())).not.toContain("lucide-folder");
    expect(renderToStaticMarkup(line({ department: true, naming: { value: "Work", label: "Name", onCommit: () => {}, onCancel: () => {} } }))).toContain("lucide-folder-open");
  });

  it("toggles a department from its folder as well as its name", () => {
    const toggle = nodes(line({ department: true }).props.children).find((node) => node.type === "button")!;
    expect(renderToStaticMarkup(toggle)).toContain("lucide-folder-open");
  });

  it("shows no row count beside the chevron", () => {
    const html = renderToStaticMarkup(line());
    expect(html).not.toContain("tabular-nums");
    expect(html.replace(/<svg.*?<\/svg>/g, "")).not.toMatch(/>\d+</);
  });

  it("keeps the chevron in the same column whether or not the line has a ⋯ menu", () => {
    const slot = /<span aria-hidden="true" class="w-6 shrink-0"><\/span>/;
    expect(renderToStaticMarkup(line({ reserveMenu: true }))).toMatch(slot);
    expect(renderToStaticMarkup(line({ reserveMenu: true, onMenu: () => {} }))).not.toMatch(slot);
    expect(renderToStaticMarkup(line())).not.toMatch(slot);
    expect(renderToStaticMarkup(line({ reserveMenu: true, naming: { value: "", label: "Name", onCommit: () => {}, onCancel: () => {} } }))).not.toMatch(slot);
    const top = (props: Parameters<typeof line>[0]) => Children.toArray(line(props).props.children).filter(isValidElement) as ReactElement<Props>[];
    const reserved = top({ reserveMenu: true });
    const withMenu = top({ onMenu: () => {} });
    expect(reserved.map((node) => node.type)).toEqual(["button", "span"]);
    expect(reserved[1].props).toMatchObject({ "aria-hidden": "true", className: "w-6 shrink-0" });
    expect(withMenu.map((node) => node.type)).toEqual(["button", "button"]);
    expect(withMenu[1].props["aria-label"]).toBe("Actions for Work department");
    expect(String(withMenu[1].props.className).split(" ")).toEqual(expect.arrayContaining(["size-6", "shrink-0"]));
  });

  it("is dragged by the line itself, and only when it can be reordered", () => {
    const onDragStart = vi.fn();
    const onDragEnd = vi.fn();
    const movable = line({ onDragStart, onDragEnd });
    expect(movable.props.draggable).toBe(true);
    expect(movable.props.onDragStart).toBe(onDragStart);
    expect(movable.props.onDragEnd).toBe(onDragEnd);
    expect(String(movable.props.className)).toContain("cursor-grab");
    const fixed = line({ reorderable: false, onDragStart, onDragEnd });
    expect(fixed.props.draggable).toBeUndefined();
    expect(fixed.props.onDragStart).toBeUndefined();
    expect(String(line({ dragging: true }).props.className)).toContain("opacity-40");
  });

  it("collapses from the name, keeps Alt+Arrow reordering and the right-click menu", () => {
    const onToggle = vi.fn();
    const onMove = vi.fn();
    const onContextMenu = vi.fn();
    const element = line({ onToggle, onMove, onContextMenu });
    expect(element.props.onContextMenu).toBe(onContextMenu);
    const name = nodes(element.props.children).find((node) => node.type === "button")!;
    expect(name.props["aria-keyshortcuts"]).toBe("Alt+ArrowUp Alt+ArrowDown");
    (name.props.onClick as () => void)();
    expect(onToggle).toHaveBeenCalledOnce();
    const keyDown = name.props.onKeyDown as (event: { altKey: boolean; key: string; preventDefault: () => void }) => void;
    keyDown({ altKey: true, key: "ArrowUp", preventDefault: () => {} });
    keyDown({ altKey: true, key: "ArrowDown", preventDefault: () => {} });
    keyDown({ altKey: false, key: "ArrowDown", preventDefault: () => {} });
    expect(onMove.mock.calls).toEqual([[-1], [1]]);
  });

  it("shows a collapsed line's chevron and attention badges", () => {
    const html = renderToStaticMarkup(line({ collapsed: true, attention: { waiting: 1, unread: 2, working: 1 } }));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-section-chevron="closed"');
    expect(html).toContain("1 waiting for you");
    expect(html).toContain("2 unread");
    expect(html).toContain("1 working");
    expect(html.indexOf("data-section-chevron")).toBeLessThan(html.indexOf("data-section-trail"));
    expect(html.indexOf("data-section-trail")).toBeLessThan(html.indexOf("data-section-mark"));
  });

  it("marks a collapsed line with a dot for waiting and one for unread, so a wait never hides unread rows", () => {
    const marks = (attention: { waiting: number; unread: number; working: number }) =>
      renderToStaticMarkup(line({ collapsed: true, attention })).match(/data-section-mark="(\w+)"/g) ?? [];
    expect(marks({ waiting: 1, unread: 3, working: 1 })).toEqual(['data-section-mark="waiting"', 'data-section-mark="unread"']);
    expect(marks({ waiting: 1, unread: 0, working: 1 })).toEqual(['data-section-mark="waiting"']);
    expect(marks({ waiting: 0, unread: 2, working: 1 })).toEqual(['data-section-mark="unread"']);
    expect(marks({ waiting: 0, unread: 0, working: 3 })).toEqual(['data-section-mark="working"']);
    expect(marks({ waiting: 0, unread: 0, working: 0 })).toEqual([]);
    expect(renderToStaticMarkup(line({ collapsed: false, attention: { waiting: 1, unread: 0, working: 0 } }))).not.toContain("data-section-mark");
  });

  it("shows how many rows inside need the person, in the count's own type, beside the dots", () => {
    const needs = (attention: { waiting: number; unread: number; working: number; needsYou?: number }) =>
      /data-section-needs=""[^>]*>(\d+)</.exec(renderToStaticMarkup(line({ collapsed: true, attention })))?.[1];
    expect(needs({ waiting: 1, unread: 3, working: 0 })).toBe("4");
    expect(needs({ waiting: 0, unread: 12, working: 0 })).toBe("12");
    // A waiting bot that is also unread is one row.
    expect(needs({ waiting: 1, unread: 3, working: 0, needsYou: 3 })).toBe("3");
    expect(needs({ waiting: 0, unread: 0, working: 2 })).toBeUndefined();
    const html = renderToStaticMarkup(line({ collapsed: true, attention: { waiting: 0, unread: 12, working: 0 } }));
    expect(html).toContain("text-[12px] leading-4 tabular-nums text-ink-tertiary");
    expect(html).toContain('title="12 unread"');
    expect(html).not.toContain("text-[9px]");
    expect(renderToStaticMarkup(line({ collapsed: false, attention: { waiting: 0, unread: 2, working: 0 } }))).not.toContain("data-section-needs");
    expect(renderToStaticMarkup(line({ collapsed: true, alert: true, attention: { waiting: 1, unread: 2, working: 0 } }))).not.toContain("data-section-needs");
  });

  it("draws the working pulse still when motion is reduced", () => {
    const html = renderToStaticMarkup(line({ collapsed: true, attention: { waiting: 0, unread: 0, working: 1 } }));
    expect(html).toMatch(/animate-pulse[^"]*motion-reduce:animate-none/);
  });

  it("lets a routine alert stand alone instead of a second dot", () => {
    const html = renderToStaticMarkup(line({ collapsed: true, alert: true, attention: { waiting: 1, unread: 0, working: 0 } }));
    expect(html).toContain('data-testid="section-alert"');
    expect(html).not.toContain("data-section-mark");
  });
});
