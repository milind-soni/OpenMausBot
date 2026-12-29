// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InlineName } from "./LocalAppCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function composingKeyEvent(key: string, opts: { isComposing?: boolean; keyCode?: number }): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  }
  return ev;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("InlineName IME composition guard", () => {
  it("ignores Enter and Escape while composing and commits on plain Enter", async () => {
    const onDone = vi.fn();
    await act(async () => {
      root.render(createElement(InlineName, { name: "Sales board", onDone }));
    });
    const input = host.querySelector<HTMLInputElement>("[data-local-app-name-field]")!;

    for (const ev of [
      composingKeyEvent("Enter", { isComposing: true }),
      composingKeyEvent("Enter", { keyCode: 229 }),
      composingKeyEvent("Escape", { isComposing: true }),
      composingKeyEvent("Escape", { keyCode: 229 }),
    ]) {
      await act(async () => {
        input.dispatchEvent(ev);
      });
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(onDone).not.toHaveBeenCalled();

    await act(async () => {
      setInputValue(input, "Renamed board");
    });
    const commitEv = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      input.dispatchEvent(commitEv);
    });
    expect(commitEv.defaultPrevented).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith("Renamed board");
  });

  it("cancels rename with null on plain Escape and keeps composing Escape from bubbling to ancestor listeners", async () => {
    const onDone = vi.fn();
    const documentKeydown = vi.fn();
    document.addEventListener("keydown", documentKeydown);
    try {
      await act(async () => {
        root.render(createElement(InlineName, { name: "Sales board", onDone }));
      });
      const input = host.querySelector<HTMLInputElement>("[data-local-app-name-field]")!;

      for (const imeEsc of [
        composingKeyEvent("Escape", { isComposing: true }),
        composingKeyEvent("Escape", { keyCode: 229 }),
      ]) {
        await act(async () => {
          input.dispatchEvent(imeEsc);
        });
        expect(imeEsc.defaultPrevented).toBe(false);
      }
      expect(documentKeydown).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();

      const plainEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => {
        input.dispatchEvent(plainEsc);
      });
      expect(plainEsc.defaultPrevented).toBe(true);
      expect(documentKeydown).not.toHaveBeenCalled();
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledWith(null);
    } finally {
      document.removeEventListener("keydown", documentKeydown);
    }
  });
});
