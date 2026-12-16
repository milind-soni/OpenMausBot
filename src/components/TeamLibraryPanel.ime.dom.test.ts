// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
}));

vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string) => {
    if (path === "/api/team-library/catalog") return { teams: [], repositoryUrl: "https://example.test/repo" };
    if (path === "/api/org-library") return { organization: null, packages: [] };
    throw new Error(`unexpected ${path}`);
  }),
}));

vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => fixture.dispatch,
}));

vi.mock("./ReadyBotGallery", () => ({
  ReadyBotGallery: () => null,
}));

const { TeamLibraryPanel } = await import("./TeamLibraryPanel");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function composingEscape(opts: { isComposing?: boolean; keyCode?: number }): KeyboardEvent {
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
  fixture.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("TeamLibraryPanel IME Escape guard", () => {
  it("ignores IME Escape from the search input without closing or bubbling, and closes on normal Escape", async () => {
    const onClose = vi.fn();
    const documentEscape = vi.fn((event: KeyboardEvent) => {
      if (event.key === "Escape") return event.key;
      return undefined;
    });
    document.addEventListener("keydown", documentEscape);
    try {
      await act(async () => {
        root.render(createElement(TeamLibraryPanel, {
          onClose,
          onImported: vi.fn(),
          returnFocusRef: { current: null },
        }));
        await Promise.resolve();
      });

      const input = document.body.querySelector<HTMLInputElement>("input")!;
      expect(input).not.toBeNull();

      for (const ev of [
        composingEscape({ isComposing: true }),
        composingEscape({ keyCode: 229 }),
      ]) {
        await act(async () => {
          input.dispatchEvent(ev);
        });
        expect(ev.defaultPrevented).toBe(false);
      }

      expect(onClose).not.toHaveBeenCalled();
      expect(documentEscape).not.toHaveBeenCalled();

      const plainEscape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        input.dispatchEvent(plainEscape);
      });
      expect(plainEscape.defaultPrevented).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", documentEscape);
    }
  });
});
