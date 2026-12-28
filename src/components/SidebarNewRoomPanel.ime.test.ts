// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), api: vi.fn(), team: false }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: fixture.api,
    useStore: () => ({ state: { ...original.initialState, bots: [bot], sections: ["Research"], ...(fixture.team ? { config: { team: { id: "acme", name: "Acme" } } } : {}) }, dispatch: fixture.dispatch }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

import { NewRoomPanel } from "./SidebarNewRoomPanel";
import { TeamDialog } from "./TeamDialog";

const bot: Bot = {
  id: "ime-bot", threadId: "ime-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [], section: "Research",
  modelSelection: { instanceId: "claude", model: "fake" },
};

const composing = [
  { name: "composition", init: { isComposing: true } },
  { name: "IME key code", init: { keyCode: 229 } },
];

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  fixture.team = false;
  vi.clearAllMocks();
});

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  flushSync(() => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })));
}

describe("New group chat panel", () => {
  function open() {
    const onClose = vi.fn();
    flushSync(() => root.render(createElement(NewRoomPanel, { onClose })));
    const atlas = document.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="Atlas"]')!;
    return { onClose, atlas };
  }

  it("starts a team conversation with just a name and no bots", () => {
    fixture.team = true;
    open();
    const name = document.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(document.activeElement).toBe(name);
    const create = [...document.querySelectorAll("button")].find(b => b.textContent === "Create group chat")!;
    expect(create.disabled).toBe(true);
    expect(document.querySelector("details")?.open).toBe(false);
    type(name, "Design");
    for (const { init } of composing) press(name, "Enter", init);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    press(name, "Enter");
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      name: "Design", memberIds: [], peopleOnly: true, setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    }));
  });

  it("keeps added team bots quiet until mentioned without a routing setting", () => {
    fixture.team = true;
    const { atlas } = open();
    flushSync(() => document.querySelector("summary")!.click());
    type(document.querySelector('input[type="text"]')!, "  Launch  ");
    flushSync(() => atlas.click());
    expect(document.querySelector('input[type="checkbox"]')).toBeNull();
    flushSync(() => [...document.querySelectorAll("button")].find(b => b.textContent?.startsWith("Create group chat"))!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      name: "Launch", setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    }));
  });

  it("asks only for the bots, starting on the first one", () => {
    const { atlas } = open();
    expect(document.querySelectorAll("input, textarea")).toHaveLength(0);
    expect(document.activeElement).toBe(atlas);
  });

  it("starts the chat with a name, who answers and a department taken from the bots", () => {
    const { onClose, atlas } = open();
    flushSync(() => atlas.click());
    flushSync(() => [...document.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Create group chat"))!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "createGroup", memberIds: [bot.id], name: "Atlas", section: "Research",
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes on Escape", () => {
    const { onClose, atlas } = open();
    press(atlas, "Escape");
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("Team dialog with an input method", () => {
  it.each(composing)("does not save a half-typed name or close on keys that belong to the $name", ({ init }) => {
    const onClose = vi.fn();
    flushSync(() => root.render(createElement(TeamDialog, { section: "Research", rename: true, onClose })));
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    type(input, "yanjiu");
    press(input, "Enter", init);
    press(input, "Escape", init);
    expect(fixture.api).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renames on the Enter after the text is committed", async () => {
    fixture.api.mockResolvedValue({ sections: ["研究"] });
    const onClose = vi.fn();
    const onRenamed = vi.fn();
    flushSync(() => root.render(createElement(TeamDialog, { section: "Research", rename: true, onClose, onRenamed })));
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    type(input, "研究");
    press(input, "Enter");
    await vi.waitFor(() => expect(onRenamed).toHaveBeenCalledWith("Research", "研究"));
    expect(fixture.api).toHaveBeenCalledWith(
      "/api/sidebar-sections?section=Research",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "研究" }) }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("composing keys stay inside the dialog", () => {
  // The phone sidebar drawer closes on any Escape that reaches document.
  it.each(composing)("does not let the $name Escape reach document", ({ init }) => {
    const outside = vi.fn();
    document.addEventListener("keydown", outside);
    try {
      flushSync(() => root.render(createElement(TeamDialog, { section: "Research", rename: true, onClose: vi.fn() })));
      press(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, "Escape", init);
      expect(outside).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", outside);
    }
  });
});
