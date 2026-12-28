// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: {}, dispatch: vi.fn() }),
}));

const { BotProjectDialog } = await import("./BotProjects");

const BOT: Bot = {
  id: "maus",
  threadId: "current",
  name: "Maus",
  title: "",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  messages: [],
  modelSelection: { instanceId: "fake", model: "test" },
  projects: [{ id: "mail", name: "Email", emoji: "📬" }],
  tasks: [],
};

let host: HTMLDivElement;
let root: Root;

function escapeEvent(opts: { isComposing?: boolean; keyCode?: number } = {}): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  }
  return ev;
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("BotProjectDialog IME composition guard", () => {
  it("ignores Escape during IME composition in both the folder dialog and icon picker while stopping propagation", async () => {
    const onClose = vi.fn();
    const documentKeydown = vi.fn();
    document.addEventListener("keydown", documentKeydown);
    try {
      await act(async () => {
        root.render(createElement(BotProjectDialog, { bot: BOT, onClose }));
      });

      const nameInput = document.querySelector<HTMLInputElement>('[data-thread-overlay] input')!;
      for (const ev of [
        escapeEvent({ isComposing: true }),
        escapeEvent({ keyCode: 229 }),
      ]) {
        await act(async () => { nameInput.dispatchEvent(ev); });
        expect(ev.defaultPrevented).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
      }
      expect(documentKeydown).not.toHaveBeenCalled();

      const iconButton = document.querySelector<HTMLButtonElement>('button[aria-label="Choose folder icon"]')!;
      await act(async () => { iconButton.click(); });
      expect(iconButton.getAttribute("aria-expanded")).toBe("true");

      const emojiInputs = document.querySelectorAll<HTMLInputElement>('[data-thread-overlay] input');
      const emojiInput = emojiInputs[1]!;
      for (const ev of [
        escapeEvent({ isComposing: true }),
        escapeEvent({ keyCode: 229 }),
      ]) {
        await act(async () => { emojiInput.dispatchEvent(ev); });
        expect(ev.defaultPrevented).toBe(false);
        expect(iconButton.getAttribute("aria-expanded")).toBe("true");
        expect(onClose).not.toHaveBeenCalled();
      }
      expect(documentKeydown).not.toHaveBeenCalled();

      await act(async () => { emojiInput.dispatchEvent(escapeEvent()); });
      expect(iconButton.getAttribute("aria-expanded")).toBe("false");
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => { nameInput.dispatchEvent(escapeEvent()); });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", documentKeydown);
    }
  });
});
