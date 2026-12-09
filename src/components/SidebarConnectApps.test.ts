import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { initialState } from "@/state/store";

vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => ({ state: initialState, dispatch: vi.fn() }) }));

import { SidebarConnectApps } from "./SidebarConnectApps";

describe("the Connect apps icon", () => {
  it("is a quiet 36px puzzle icon with no plate and no logos, named for screen readers", () => {
    const html = renderToStaticMarkup(createElement(SidebarConnectApps));
    expect(html).toMatch(/data-tour="nav-apps"[^>]*aria-label="Connect apps" title="Connect apps" class="[^"]*\bsize-9\b[^"]*\brounded-full\b[^"]*\btext-ink-secondary\b/);
    expect(html).not.toMatch(/shadow-|bg-composer/);
    expect(html).toContain("lucide-puzzle");
    expect(html).not.toContain("data-app-face");
  });
});
