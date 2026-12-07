// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MentionTextarea } from "./MentionTextarea";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("draws its words in the field's own type and padding, so the caret stays at the end of the text", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".dock { font-size: 14px; line-height: 20px; padding: 4px 2px } .wide { font-size: 15px; line-height: 24px; padding: 4px }";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  const show = (className: string) => act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className, value: "asdasdasdasjashdjas", onChange: () => {} }));
  });
  const mirror = () => document.querySelector<HTMLElement>(".mention-editor-mirror")!.style;
  await show("dock");
  expect([mirror().fontSize, mirror().lineHeight, mirror().paddingLeft]).toEqual(["14px", "20px", "2px"]);
  await show("wide");
  expect([mirror().fontSize, mirror().lineHeight, mirror().paddingLeft], "and follows the field when its classes change").toEqual(["15px", "24px", "4px"]);
  act(() => root.unmount());
});

/** A field 8px of padding plus 24px a line, as tall as its `style.height` once set. */
function fakeHeights(lines: () => number) {
  const box = (input: HTMLTextAreaElement) => (input.style.height && input.style.height !== "auto" ? parseFloat(input.style.height) : 32);
  const proto = HTMLTextAreaElement.prototype;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get(this: HTMLTextAreaElement) { return box(this); } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get(this: HTMLTextAreaElement) {
    const content = 8 + lines() * 24;
    return this.style.height === "auto" ? content : Math.max(content, box(this));
  } });
  return () => { delete (proto as { clientHeight?: number }).clientHeight; delete (proto as { scrollHeight?: number }).scrollHeight; };
}

function recordHeights(input: HTMLTextAreaElement): string[] {
  const writes: string[] = [];
  const style = input.style;
  const spy = new Proxy(style, {
    get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; },
    set: (target, key, value) => { if (key === "height") writes.push(value); return Reflect.set(target, key, value, target); },
  });
  Object.defineProperty(input, "style", { configurable: true, get: () => spy });
  return writes;
}

it("types and scrolls without restyling its mirror, and grows without first collapsing to one line", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent = ".field { font-size: 15px; line-height: 24px; padding: 4px 0 }";
  let lines = 1;
  const restore = fakeHeights(() => lines);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  const type = (value: string) => act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "field", value, onChange: () => {} }));
  });
  await type("");
  const input = inputRef.current!;
  const writes = recordHeights(input);
  const styleReads = vi.spyOn(globalThis, "getComputedStyle");

  for (const value of ["h", "he", "hel", "hell", "hello"]) await type(value);
  await act(async () => { input.dispatchEvent(new Event("scroll")); });
  expect(styleReads, "no style read per keystroke or scroll").not.toHaveBeenCalled();

  lines = 3;
  await type("hello\nthere\nfriend");
  lines = 4;
  await type("hello\nthere\nfriend\nagain");
  lines = 3;
  await type("hello\nthere\nfriend");
  await act(async () => {});
  expect(writes, "grows straight to the new height, and measures from auto only when text was removed").toEqual(["80px", "104px", "auto", "80px"]);
  expect(styleReads).not.toHaveBeenCalled();
  act(() => root.unmount());
  restore();
});

it("follows a new font, skin or text size without waiting for a keystroke", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".field { font-size: 15px; line-height: 24px } :root[data-font=\"serif\"] .field { font-size: 17px; line-height: 26px }";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], className: "field", value: "hello", onChange: () => {} }));
  });
  const mirror = document.querySelector<HTMLElement>(".mention-editor-mirror")!.style;
  expect([mirror.fontSize, mirror.lineHeight]).toEqual(["15px", "24px"]);
  document.documentElement.dataset.font = "serif";
  await act(async () => {});
  expect([mirror.fontSize, mirror.lineHeight]).toEqual(["17px", "26px"]);
  delete document.documentElement.dataset.font;
  act(() => root.unmount());
});

it("uses native textarea rendering during composition and restores mention rendering on end or blur", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const inputRef = createRef<HTMLTextAreaElement>();
  const onCompositionStart = vi.fn();
  const onCompositionEnd = vi.fn();
  act(() => root.render(createElement(MentionTextarea, { inputRef, peers: [], onCompositionStart, onCompositionEnd })));
  const input = inputRef.current!;
  const editor = host.querySelector(".mention-editor")!;
  act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(true);
  expect(onCompositionStart).toHaveBeenCalledOnce();
  act(() => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(false);
  expect(onCompositionEnd).toHaveBeenCalledOnce();
  act(() => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(true);
  act(() => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(editor.hasAttribute("data-composing")).toBe(false);
  act(() => root.unmount());
});
