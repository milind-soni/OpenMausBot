// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { WindowCaptionButtons } from "./WindowCaptionButtons";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root | null = null;
let onMaximized: ((maximized: boolean) => void) | null = null;
let onFocused: ((focused: boolean) => void) | null = null;
let controls: {
  minimize: ReturnType<typeof vi.fn>;
  toggleMaximize: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  state: ReturnType<typeof vi.fn>;
  onMaximizedChanged: ReturnType<typeof vi.fn>;
  onFocusedChanged: ReturnType<typeof vi.fn>;
};

const SYSTEM_ICONS: WindowControlsIcons = {
  minimize: "data:image/svg+xml;base64,PHN2Zz48cmVjdC8+PC9zdmc+",
  maximize: "data:image/svg+xml;base64,PHN2Zz48cGF0aC8+PC9zdmc+",
  restore: "data:image/svg+xml;base64,PHN2Zz48Y2lyY2xlLz48L3N2Zz4=",
  close: "data:image/svg+xml;base64,PHN2Zz48bGluZS8+PC9zdmc+",
};

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  onMaximized = null;
  onFocused = null;
  controls = {
    minimize: vi.fn(async () => true),
    toggleMaximize: vi.fn(async () => true),
    close: vi.fn(async () => true),
    state: vi.fn(async () => ({ maximized: false, focused: true })),
    onMaximizedChanged: vi.fn((cb: (maximized: boolean) => void) => {
      onMaximized = cb;
      return () => { onMaximized = null; };
    }),
    onFocusedChanged: vi.fn((cb: (focused: boolean) => void) => {
      onFocused = cb;
      return () => { onFocused = null; };
    }),
  };
  Object.assign(window, { ogb: { windowControls: controls, rail: { tabs: async () => {} } } });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
});

async function mount(element: ReturnType<typeof createElement>) {
  root = createRoot(host);
  await act(async () => root!.render(element));
  await act(async () => { await Promise.resolve(); });
}

describe("WindowCaptionButtons", () => {
  it("renders nothing when hidden", async () => {
    await mount(createElement(WindowCaptionButtons, { visible: false }));
    expect(host.innerHTML).toBe("");
  });

  it("renders Windows rectangular right-aligned caption buttons and wires minimize, maximize/restore, and close", async () => {
    controls.state.mockResolvedValueOnce({ maximized: true, focused: true });
    await mount(createElement(WindowCaptionButtons, { visible: true }));
    const buttons = () => [...host.querySelectorAll("button")];
    expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual(["Minimize", "Restore", "Close"]);

    await act(async () => { onMaximized?.(false); });
    expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual(["Minimize", "Maximize", "Close"]);

    await act(async () => {
      for (const button of buttons()) button.click();
    });
    expect(controls.minimize).toHaveBeenCalledOnce();
    expect(controls.toggleMaximize).toHaveBeenCalledOnce();
    expect(controls.close).toHaveBeenCalledOnce();
  });

  it("renders libadwaita Linux CSD buttons with system symbolic SVG masks, live layout, maximize/restore switching, and backdrop state", async () => {
    await mount(createElement(WindowCaptionButtons, {
      visible: true,
      variant: "linux-csd",
      layout: { left: ["close"], right: ["minimize", "maximize"] },
      icons: SYSTEM_ICONS,
    }));

    const leftGroup = host.querySelector<HTMLElement>('[data-window-caption-group="left"]');
    const rightGroup = host.querySelector<HTMLElement>('[data-window-caption-group="right"]');
    expect(leftGroup).not.toBeNull();
    expect(rightGroup).not.toBeNull();
    expect(leftGroup!.style.height).toBe("60px");
    expect(leftGroup!.hasAttribute("data-window-backdrop")).toBe(false);

    expect([...leftGroup!.querySelectorAll("button")].map((b) => b.getAttribute("data-window-control"))).toEqual(["close"]);
    expect([...rightGroup!.querySelectorAll("button")].map((b) => b.getAttribute("data-window-control"))).toEqual(["minimize", "maximize"]);

    const closeIcon = leftGroup!.querySelector<HTMLElement>('[data-window-control-icon="close"]')!;
    expect(closeIcon.getAttribute("style")).toContain(SYSTEM_ICONS.close);
    expect(rightGroup!.querySelector<HTMLElement>('[data-window-control-icon="maximize"]')!.getAttribute("style")).toContain(SYSTEM_ICONS.maximize);

    // Live maximize/restore switch swaps both label and symbolic SVG icon.
    await act(async () => { onMaximized?.(true); });
    const restoreBtn = rightGroup!.querySelector<HTMLButtonElement>('[data-window-control="maximize"]')!;
    expect(restoreBtn.getAttribute("aria-label")).toBe("Restore");
    expect(restoreBtn.querySelector<HTMLElement>('[data-window-control-icon="restore"]')!.getAttribute("style")).toContain(SYSTEM_ICONS.restore);

    // Window blur toggles GNOME backdrop attribute; focus clears it.
    await act(async () => { onFocused?.(false); });
    expect(leftGroup!.hasAttribute("data-window-backdrop")).toBe(true);
    expect(rightGroup!.hasAttribute("data-window-backdrop")).toBe(true);
    await act(async () => { onFocused?.(true); });
    expect(leftGroup!.hasAttribute("data-window-backdrop")).toBe(false);

    // Clicking each button invokes the corresponding windowControls IPC method.
    await act(async () => {
      rightGroup!.querySelector<HTMLButtonElement>('[data-window-control="minimize"]')!.click();
      restoreBtn.click();
      leftGroup!.querySelector<HTMLButtonElement>('[data-window-control="close"]')!.click();
    });
    expect(controls.minimize).toHaveBeenCalledOnce();
    expect(controls.toggleMaximize).toHaveBeenCalledOnce();
    expect(controls.close).toHaveBeenCalledOnce();
  });

  it("renders no button groups when Linux CSD receives an explicit empty layout", async () => {
    await mount(createElement(WindowCaptionButtons, {
      visible: true,
      variant: "linux-csd",
      layout: { left: [], right: [] },
      icons: SYSTEM_ICONS,
    }));
    expect(host.querySelector("[data-window-caption-group]")).toBeNull();
  });

  it("rejects unsafe icon URLs and falls back to built-in Adwaita symbolic SVG data URIs", async () => {
    await mount(createElement(WindowCaptionButtons, {
      visible: true,
      variant: "linux-csd",
      layout: { left: [], right: ["close"] },
      icons: { close: "https://evil.example/close.svg" },
    }));
    const icon = host.querySelector<HTMLElement>('[data-window-control-icon="close"]')!;
    expect(icon.getAttribute("style")).not.toContain("evil.example");
    expect(icon.getAttribute("style")).toContain("data:image/svg+xml;base64,");
  });
});
