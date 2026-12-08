import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: vi.fn() }));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store-ref", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreRef(await importOriginal()));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }) };
});

import { initialState } from "@/state/store";
import { SidebarEveryoneButton } from "./SidebarEveryoneButton";

const hub: Group = {
  id: "hub", threadId: "hub-thread", name: "Everyone", memberIds: [], messages: [], defaultKind: "team",
  defaultResponder: { kind: "auto" }, bulletin: "", unread: false, createdAt: 1,
};
const draw = (group: Group, onOpen?: (newThread: boolean) => void) => SidebarEveryoneButton({ group, onMenu: vi.fn(), onOpen });
const markup = (group: Group) => renderToStaticMarkup(createElement(SidebarEveryoneButton, { group, onMenu: vi.fn() }));

beforeEach(() => {
  fixture.dispatch.mockClear();
  fixture.state = { ...initialState, groups: [hub] };
});

describe("SidebarEveryoneButton", () => {
  it("is a round icon button named Everyone, sized as the Inbox button beside it, with no dot or number at rest", () => {
    const html = markup(hub);
    expect(html).toMatch(/^<button type="button" data-sidebar-everyone="hub" aria-label="Everyone" title="Everyone" aria-pressed="false" class="relative [^"]*\bsize-8\b[^"]*\brounded-full\b[^"]*\bbg-composer\b/);
    expect(html).not.toContain("data-everyone-unread");
    expect(html).not.toMatch(/>\d+</);
  });

  it("is pressed while Everyone is the open conversation, and carries the row's unread dot", () => {
    fixture.state = { ...fixture.state, activeView: "chat", selectedId: "hub" };
    expect(markup(hub)).toMatch(/aria-pressed="true" class="[^"]*\bbg-\[color-mix\(in_srgb,var\(--color-composer\),var\(--color-ink\)_7%\)\]/);
    const unread = markup({ ...hub, unread: true });
    expect(unread).toContain('aria-label="Everyone, Unread"');
    expect(unread).toContain('<span aria-hidden="true" data-everyone-unread="" class="absolute end-0 top-0 size-2 rounded-full bg-accent"></span>');
  });

  it("opens the group as its row did, or makes the one nobody opened yet", () => {
    draw(hub).props.onClick();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "select", id: "hub" });
    const open = vi.fn();
    draw(hub, open).props.onClick();
    expect(open).toHaveBeenCalledWith(false);
  });
});
