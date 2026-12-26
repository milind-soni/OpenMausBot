// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog";

let root: Root;
let opener: HTMLButtonElement;
const close = vi.fn();
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent === text)!;
const press = (key: string, options: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  document.activeElement!.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  close.mockClear();
  opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(SettingsDialog, { title: "Preferences", onClose: close,
    children: [
      createElement("input", { key: "input", "aria-label": "Name" }),
      createElement("button", { key: "menu", "aria-haspopup": "listbox", "aria-expanded": true }, "Menu"),
      createElement("button", { key: "save" }, "Save"),
      createElement("button", { key: "skipped", tabIndex: -1 }, "Skipped"),
      createElement("button", { key: "hidden", hidden: true }, "Hidden"),
      createElement("div", { key: "inert", inert: true }, createElement("button", null, "Inert")),
    ],
  })));
});
afterEach(() => {
  flushSync(() => root.unmount());
  document.body.innerHTML = "";
});

it("wraps focus past untabbable and inert controls and restores its opener", () => {
  expect(document.activeElement?.tagName).toBe("INPUT");
  button("Save").focus();
  press("Tab");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
  press("Tab", { shiftKey: true });
  expect(document.activeElement).toBe(button("Save"));
  flushSync(() => root.render(null));
  expect(document.activeElement).toBe(opener);
});

it("leaves Escape to composition and open menus before closing the dialog", () => {
  expect(press("Escape", { isComposing: true }).defaultPrevented).toBe(false);
  expect(press("Escape", { keyCode: 229 }).defaultPrevented).toBe(false);
  button("Menu").focus();
  expect(press("Escape").defaultPrevented).toBe(false);
  expect(close).not.toHaveBeenCalled();
  button("Save").focus();
  expect(press("Escape").defaultPrevented).toBe(true);
  expect(close).toHaveBeenCalledOnce();
});

it("closes on a press beside it, but not on the second half of the double click that opened it", () => {
  const beside = (detail: number, target: Element = document.querySelector("[data-settings-dialog]")!) => target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail }));
  beside(2);
  beside(1, button("Save"));
  expect(close).not.toHaveBeenCalled();
  beside(1);
  expect(close).toHaveBeenCalledOnce();
});
