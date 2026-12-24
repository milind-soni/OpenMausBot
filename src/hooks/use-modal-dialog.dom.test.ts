// @vitest-environment happy-dom
import { createElement, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { opensPopupNow, useModalDialog } from "./use-modal-dialog";

function Dialog() {
  const ref = useRef<HTMLDivElement>(null);
  useModalDialog(ref, () => {});
  return createElement("div", { ref, role: "dialog", tabIndex: -1 },
    createElement("button", { type: "button" }, "Close"),
    createElement("a", { href: "https://example.com/source" }, "Source"),
    createElement("a", null, "Not a link"),
    createElement("button", { type: "button", hidden: true }, "Hidden"),
    createElement("div", { inert: true }, createElement("button", { type: "button" }, "Inert")),
    createElement("button", { type: "button", tabIndex: -1 }, "Skipped"),
  );
}

let root: Root | null = null;
afterEach(() => {
  flushSync(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const tab = (shiftKey = false) => {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(event);
  return event;
};
const named = (text: string) => [...document.querySelectorAll<HTMLElement>("button, a")].find((element) => element.textContent === text)!;

describe("opensPopupNow", () => {
  it("counts an open Select menu, and an option inside it, as the popup that owns Escape", () => {
    const menu = document.createElement("div");
    menu.setAttribute("data-select-menu", "");
    const option = document.createElement("div");
    menu.append(option);
    expect(opensPopupNow(option)).toBe(true);
    expect(opensPopupNow(document.createElement("div"))).toBe(false);

    const trigger = document.createElement("button");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "true");
    expect(opensPopupNow(trigger)).toBe(true);
    trigger.setAttribute("aria-expanded", "false");
    expect(opensPopupNow(trigger)).toBe(false);
  });
});

describe("modal dialog focus trap", () => {
  it("reaches transcript links and skips hidden, inert and untabbable controls", () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    flushSync(() => root!.render(createElement(Dialog)));

    named("Close").focus();
    expect(tab().defaultPrevented).toBe(false);
    named("Source").focus();
    expect(tab().defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(named("Close"));
    expect(tab(true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(named("Source"));
  });
});

describe("modal dialog Escape", () => {
  it("leaves Escape to a control whose menu is open, and closes the dialog otherwise", () => {
    let closed = 0;
    function WithMenu() {
      const ref = useRef<HTMLDivElement>(null);
      useModalDialog(ref, () => { closed += 1; });
      return createElement("div", { ref, role: "dialog", tabIndex: -1 },
        createElement("button", { type: "button", "aria-haspopup": "menu", "aria-expanded": true }, "Open menu"),
        createElement("button", { type: "button", "aria-expanded": true }, "Disclosure"),
      );
    }
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    flushSync(() => root!.render(createElement(WithMenu)));
    const escape = (text: string, composition: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...composition });
      named(text).dispatchEvent(event);
      return event;
    };
    expect(escape("Disclosure", { isComposing: true }).defaultPrevented).toBe(false);
    expect(escape("Disclosure", { keyCode: 229 }).defaultPrevented).toBe(false);
    expect(escape("Open menu").defaultPrevented).toBe(false);
    expect(closed).toBe(0);
    escape("Disclosure");
    expect(closed, "an open disclosure is no popup").toBe(1);
  });
});

describe("modal dialog nested Escape", () => {
  it.each([
    ["role=dialog", { role: "dialog" }],
    ["role=alertdialog", { role: "alertdialog" }],
  ])("leaves Escape inside a nested %s to that dialog", (_name, attrs) => {
    let closed = 0;
    function Nested() {
      const ref = useRef<HTMLDivElement>(null);
      useModalDialog(ref, () => { closed += 1; });
      return createElement("div", { ref, role: "dialog", tabIndex: -1 },
        createElement("button", { type: "button" }, "Outer"),
        createElement("div", attrs, createElement("button", { type: "button" }, "Inner")),
      );
    }
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    flushSync(() => root!.render(createElement(Nested)));
    const escape = (text: string) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      named(text).dispatchEvent(event);
      return event;
    };
    expect(escape("Inner").defaultPrevented).toBe(false);
    expect(closed).toBe(0);
    escape("Outer");
    expect(closed).toBe(1);
  });
});
