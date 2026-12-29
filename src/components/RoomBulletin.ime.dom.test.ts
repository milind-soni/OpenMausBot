// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Group } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => fixture.dispatch,
}));

const { RoomBulletin } = await import("./RoomBulletin");

const GROUP: Group = {
  id: "room-1",
  threadId: "room-1-thread",
  name: "Standup",
  memberIds: [],
  defaultResponder: { kind: "member", botId: "bot-1" },
  bulletin: "Initial note",
  unread: false,
  createdAt: 1,
  messages: [],
};

let host: HTMLDivElement;
let root: Root;

function composingKeyEvent(key: string, opts: { metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean; keyCode?: number }): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    isComposing: opts.isComposing ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  }
  return ev;
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  fixture.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("RoomBulletin IME composition guard", () => {
  it("ignores IME Cmd/Ctrl+Enter and Escape and keeps composing Escape from bubbling", async () => {
    const documentKeydown = vi.fn();
    document.addEventListener("keydown", documentKeydown);
    try {
      await act(async () => {
        root.render(createElement(RoomBulletin, { group: GROUP, remoteClient: false }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
      const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;

      await act(async () => {
        setTextareaValue(textarea, "Edited note");
      });

      for (const ev of [
        composingKeyEvent("Enter", { metaKey: true, isComposing: true }),
        composingKeyEvent("Enter", { ctrlKey: true, keyCode: 229 }),
        composingKeyEvent("Escape", { isComposing: true }),
        composingKeyEvent("Escape", { keyCode: 229 }),
      ]) {
        await act(async () => {
          textarea.dispatchEvent(ev);
        });
        expect(ev.defaultPrevented).toBe(false);
        expect(host.querySelector("textarea")).not.toBeNull();
      }
      expect(fixture.dispatch).not.toHaveBeenCalled();
      expect(documentKeydown).toHaveBeenCalledTimes(2);

      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(host.querySelector("textarea")).toBeNull();
      expect(fixture.dispatch).toHaveBeenCalledTimes(1);
      expect(fixture.dispatch).toHaveBeenCalledWith({
        type: "patchGroup",
        groupId: GROUP.id,
        patch: { bulletin: "Edited note" },
      });
    } finally {
      document.removeEventListener("keydown", documentKeydown);
    }
  });

  it("cancels on plain Escape without saving", async () => {
    await act(async () => {
      root.render(createElement(RoomBulletin, { group: GROUP, remoteClient: false }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!;

    await act(async () => {
      setTextareaValue(textarea, "Discarded note");
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector("textarea")).toBeNull();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
