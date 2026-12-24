// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SettingPopup } from "./SettingPopup";

let root: Root | null = null;
let host: HTMLElement;
let opener: HTMLButtonElement;

beforeEach(() => {
  opener = document.createElement("button");
  opener.textContent = "Model";
  host = document.createElement("div");
  document.body.append(opener, host);
  opener.focus();
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const show = (onClose: () => void, children: ReactNode = createElement("button", { type: "button" }, "Inside")) =>
  flushSync(() => root!.render(createElement(SettingPopup, { title: "Model", onClose, "data-setting-popup": "model", children })));
const hide = () => flushSync(() => root!.render(null));
const popup = () => document.querySelector<HTMLElement>('[data-setting-popup="model"]');
const escape = (target: Element) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

describe("a Bot settings pop-up", () => {
  it("mounts on <body>, outside the panel it opened from, as a labelled modal dialog", () => {
    show(vi.fn());
    const dialog = popup()!;
    expect(host.contains(dialog)).toBe(false);
    expect(dialog.closest("body")).toBe(document.body);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent).toBe("Model");
  });

  it("closes with ×, and with a click on the scrim but not inside the card", () => {
    const onClose = vi.fn();
    show(onClose);
    document.querySelector<HTMLButtonElement>("[data-setting-popup-close]")!.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    popup()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
    popup()!.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("closes on Escape without the key reaching the bot panel or the settings dialog behind it", () => {
    const onClose = vi.fn();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    try {
      show(onClose);
      const event = escape([...popup()!.querySelectorAll("button")].find((element) => element.textContent === "Inside")!);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(true);
      expect(behind).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", behind);
    }
  });

  it.each([
    ["a confirm", createElement("div", { role: "alertdialog" }, createElement("button", { type: "button" }, "Nested"))],
    ["a warning", createElement("div", { role: "dialog" }, createElement("button", { type: "button" }, "Nested"))],
  ])("leaves Escape inside %s it holds to that dialog, and stays open", (_name, nested) => {
    const onClose = vi.fn();
    const inner = vi.fn();
    window.addEventListener("keydown", inner);
    try {
      show(onClose, nested);
      const button = [...popup()!.querySelectorAll("button")].find((element) => element.textContent === "Nested")!;
      expect(escape(button).defaultPrevented).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
      expect(inner).toHaveBeenCalledTimes(1);
      expect(popup()).not.toBeNull();
    } finally {
      window.removeEventListener("keydown", inner);
    }
  });

  it("takes focus when it opens and gives it back to the row that opened it when it closes", () => {
    show(vi.fn());
    expect(popup()!.contains(document.activeElement)).toBe(true);
    hide();
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});
