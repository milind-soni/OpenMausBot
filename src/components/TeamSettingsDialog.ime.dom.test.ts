// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: [], instances: [] }, dispatch: vi.fn() }),
}));
vi.mock("./bot-access/ShareBotButton", () => ({
  useTeamName: () => "Ops",
}));

const { TeamSettingsDialog } = await import("./TeamSettingsDialog");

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

describe("TeamSettingsDialog IME composition guard", () => {
  it("ignores Escape during IME composition while stopping propagation, and closes on real Escape", async () => {
    const onClose = vi.fn();
    const documentKeydown = vi.fn();
    document.addEventListener("keydown", documentKeydown);
    try {
      await act(async () => {
        root.render(createElement(TeamSettingsDialog, { team: "Ops", onClose }));
      });

      const dialog = document.querySelector<HTMLElement>('[data-testid="team-settings-dialog"]')!;
      for (const ev of [
        escapeEvent({ isComposing: true }),
        escapeEvent({ keyCode: 229 }),
      ]) {
        await act(async () => { dialog.dispatchEvent(ev); });
        expect(onClose).not.toHaveBeenCalled();
      }
      expect(documentKeydown).not.toHaveBeenCalled();

      await act(async () => { dialog.dispatchEvent(escapeEvent()); });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", documentKeydown);
    }
  });
});
