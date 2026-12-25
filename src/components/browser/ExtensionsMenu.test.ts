import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ExtensionsMenu, extensionsOf, PinnedExtensions, type BrowserExtension } from "./ExtensionsMenu";

type Listed = Pick<BrowserExtension, "id" | "name"> & Partial<BrowserExtension>;
const listed = (extensions: Listed[] | null) => extensions?.map((extension) => ({ pinned: false, ...extension })) ?? null;
const render = (ready: boolean, extensions: Listed[] | null) =>
  renderToStaticMarkup(createElement(ExtensionsMenu, { ready, extensions: listed(extensions), onList: vi.fn(), onOpen: vi.fn(), onPin: vi.fn() }));
const pinnedBar = (ready: boolean, extensions: Listed[] | null) =>
  renderToStaticMarkup(createElement(PinnedExtensions, { ready, extensions: listed(extensions), onOpen: vi.fn() }));
const ICON = "data:image/png;base64,iVBORw0KGgo=";

describe("the Extensions menu", () => {
  it("lists each installed extension by name for the person holding the browser", () => {
    const html = render(true, [{ id: "a".repeat(32), name: "Vault" }, { id: "b".repeat(32), name: "Notes" }]);
    expect(html).toContain('aria-label="Extensions"');
    expect(html.match(/role="menuitem"/g)).toHaveLength(2);
    expect(html).toContain("Vault");
    expect(html).not.toContain("chrome://");
  });

  it("asks the person to take control first, and says when there is nothing to open", () => {
    expect(render(false, [{ id: "a".repeat(32), name: "Vault" }])).toContain("Take control to open an extension.");
    expect(render(false, [{ id: "a".repeat(32), name: "Vault" }])).not.toContain("Vault");
    expect(render(true, [])).toContain("No extensions with a page to open in this browser.");
  });

  it("keeps only well-formed entries from the browser, and only an inline bitmap as an icon", () => {
    expect(extensionsOf([{ id: "x", name: "Ok" }, { id: 1, name: "Bad" }, null, "y"])).toEqual([{ id: "x", name: "Ok", pinned: false }]);
    expect(extensionsOf(undefined)).toEqual([]);
    expect(extensionsOf([
      { id: "a", name: "A", icon: ICON, pinned: true },
      { id: "b", name: "B", icon: "https://example.com/i.png", pinned: "yes" },
      { id: "c", name: "C", icon: "data:image/svg+xml;base64,PHN2Zy8+" },
      { id: "d", name: "D", icon: 'data:image/png;base64,x" onerror="alert(1)' },
    ])).toEqual([{ id: "a", name: "A", icon: ICON, pinned: true }, { id: "b", name: "B", pinned: false }, { id: "c", name: "C", pinned: false }, { id: "d", name: "D", pinned: false }]);
  });

  it("shows each extension's icon, or its first letter, with a button to pin or unpin it", () => {
    const html = render(true, [{ id: "a".repeat(32), name: "Vault", icon: ICON, pinned: true }, { id: "b".repeat(32), name: "notes" }]);
    expect(html).toContain(`src="${ICON}"`);
    expect(html).toContain(">n</span>");
    expect(html).toContain('aria-label="Unpin Vault from the toolbar"');
    expect(html).toContain('aria-label="Pin notes to the toolbar"');
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  });

  it("puts only the pinned extensions' icons in the toolbar, usable once the person holds the browser", () => {
    const extensions = [{ id: "a".repeat(32), name: "Vault", icon: ICON, pinned: true }, { id: "b".repeat(32), name: "Notes" }];
    const html = pinnedBar(true, extensions);
    expect(html).toContain('aria-label="Pinned extensions"');
    expect(html).toContain('aria-label="Vault"');
    expect(html).not.toContain("Notes");
    expect(html).not.toContain("disabled=\"\"");
    expect(pinnedBar(false, extensions)).toContain('title="Take control to open an extension."');
    expect(pinnedBar(false, extensions)).toContain("disabled=\"\"");
    expect(pinnedBar(true, [{ id: "b".repeat(32), name: "Notes" }])).toBe("");
    expect(pinnedBar(true, null)).toBe("");
    expect(html, "icons past the group's width scroll into view").toContain("overflow-x-auto");
  });
});
