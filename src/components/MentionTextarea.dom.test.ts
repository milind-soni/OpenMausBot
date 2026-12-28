// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MentionTextarea, revealCaret } from "./MentionTextarea";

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

it("lays its words out in the field's own box, never a rounded copy of its width, and scrolls on the same axis", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLTextAreaElement.prototype, "clientWidth", { configurable: true, get: () => 591 });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => {
      root.render(createElement(MentionTextarea, { inputRef: createRef<HTMLTextAreaElement>(), peers: [], ghost: "Ask anything", value: "", onChange: () => {} }));
    });
    const mirror = document.querySelector<HTMLElement>(".mention-editor-mirror")!;
    const ghost = document.querySelector<HTMLElement>(".mention-editor-ghost")!;
    expect([mirror.style.width, ghost.style.width]).toEqual(["", ""]);
    expect(mirror.classList.contains("overflow-y-auto")).toBe(true);
  } finally {
    act(() => root.unmount());
    delete (HTMLTextAreaElement.prototype as { clientWidth?: number }).clientWidth;
  }
});

it("takes the field's border widths and the text settings a browser resets on a textarea", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.head.appendChild(document.createElement("style")).textContent =
    ".framed { border-style: solid; border-width: 1px 2px 3px 4px; text-transform: uppercase; text-align: center }";
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef: createRef<HTMLTextAreaElement>(), peers: [], className: "framed", value: "hello", onChange: () => {} }));
  });
  const mirror = document.querySelector<HTMLElement>(".mention-editor-mirror")!.style;
  expect([mirror.borderTopWidth, mirror.borderRightWidth, mirror.borderBottomWidth, mirror.borderLeftWidth]).toEqual(["1px", "2px", "3px", "4px"]);
  expect([mirror.textTransform, mirror.textAlign]).toEqual(["uppercase", "center"]);
  act(() => root.unmount());
});

it("shows and edits the line breaks a textarea keeps, whatever the value it is given", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  await act(async () => {
    root.render(createElement(MentionTextarea, { inputRef, peers: [], value: "one\r\ntwo\rthree", onChange: () => {} }));
  });
  expect(inputRef.current!.value).toBe("one\ntwo\nthree");
  expect(document.querySelector(".mention-editor-mirror")!.textContent).toBe("one\ntwo\nthree\n");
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

it("scrolls a full field to the caret's line after the app writes a new line itself, as list numbering does", () => {
  document.head.appendChild(document.createElement("style")).textContent = ".field { line-height: 20px; padding: 4px 0 }";
  const input = document.body.appendChild(document.createElement("textarea"));
  input.className = "field";
  input.value = ["1. a", "2. b", "3. c", "4. d", "5. e", "6. f", "7. g", "8. h", "9. i", "10. "].join("\n");
  input.setSelectionRange(input.value.length, input.value.length);
  Object.defineProperty(input, "clientHeight", { configurable: true, value: 120 });
  input.scrollTop = 68;
  // Layout stand-in: the caret marker sits on the tenth line, 4px of padding plus nine lines of 20px down.
  const offsetTop = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return this.tagName === "SPAN" ? 184 : 0;
  });
  revealCaret(input);
  expect(input.scrollTop, "the new tenth line and the bottom padding are in view").toBe(88);
  input.scrollTop = 200;
  revealCaret(input);
  expect(input.scrollTop, "and a caret above the view scrolls back up to it").toBe(180);
  offsetTop.mockRestore();
  expect(document.body.children, "and leaves no measuring element behind").toHaveLength(1);
});

it("waits until the next frame to rewrap a resized composer and cancels pending work on unmount", async () => {
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  let frame!: () => void;
  const request = vi.fn((callback: () => void) => { frame = callback; return 7; });
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const inputRef = createRef<HTMLTextAreaElement>();
  const restore = fakeHeights(() => 2);
  try {
    await act(async () => root.render(createElement(MentionTextarea, { inputRef, peers: [], value: "two lines", onChange: () => {} })));
    const input = inputRef.current!;
    const writes = recordHeights(input);
    let width = 240;
    Object.defineProperty(input, "clientWidth", { get: () => width });
    resize();
    width = 210;
    resize();
    expect(request).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
    frame();
    expect(writes).toContain("56px");
    resize();
    expect(request).toHaveBeenCalledOnce();
    width = 300;
    resize();
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    restore();
  }
  expect(cancel).toHaveBeenCalledWith(7);
});
