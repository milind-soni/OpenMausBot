// @vitest-environment happy-dom
import { createElement, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSendKey } from "@/lib/send-key";
import { CitationSelectionToolbar, PageCitationButton } from "./CitationUI";

let host: HTMLDivElement;
let root: Root;
const onAdd = vi.fn();

function Harness() {
  const viewportRef = useRef<HTMLDivElement>(null);
  return createElement("div", { ref: viewportRef },
    createElement("p", { "data-citation-source": "m1", "data-citation-owner-type": "bot", "data-citation-owner": "bot", "data-citation-thread": "t1" }, "the quoted words"),
    createElement(CitationSelectionToolbar, { viewportRef, onAdd }));
}

function openCard(): HTMLTextAreaElement {
  const text = host.querySelector("p")!.firstChild!;
  const range = document.createRange();
  range.setStart(text, 4);
  range.setEnd(text, 10);
  flushSync(() => {
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  const cite = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Cite"))!;
  flushSync(() => cite.click());
  return document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
}

function press(target: Element, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

beforeEach(() => {
  onAdd.mockClear();
  setSendKey("enter");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  flushSync(() => root.render(createElement(Harness)));
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("Cite card keys", () => {
  it("Ctrl/⌘+Enter adds the citation and asks to send the message", () => {
    for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
      onAdd.mockClear();
      expect(press(openCard(), init).defaultPrevented).toBe(true);
      expect(onAdd).toHaveBeenCalledOnce();
      expect(onAdd.mock.calls[0]![0]).toMatchObject({ kind: "citation", quote: "quoted" });
      expect(onAdd.mock.calls[0]![1]).toBe(true);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
  });

  it("the send key alone still only adds the citation", () => {
    expect(press(openCard(), {}).defaultPrevented).toBe(true);
    expect(onAdd).toHaveBeenCalledOnce();
    expect(onAdd.mock.calls[0]![1]).toBe(false);
  });

  it("Save adds the citation without sending", () => {
    openCard();
    const save = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Save")!;
    flushSync(() => save.click());
    expect(onAdd).toHaveBeenCalledOnce();
    expect(onAdd.mock.calls[0]![1]).toBe(false);
  });
});

describe("Cite card for a page in chat", () => {
  it("Ctrl/⌘+Enter adds the citation and asks to send; the send key alone only adds it", () => {
    for (const [init, send] of [[{ ctrlKey: true }, true], [{}, false]] as const) {
      onAdd.mockClear();
      flushSync(() => root.render(createElement(PageCitationButton, {
        selection: { text: "page words", point: { left: 10, top: 10 } },
        source: { ownerType: "bot", ownerId: "bot", threadId: "t1", messageId: "m2" },
        onAdd, onDismiss: () => {},
      })));
      const cite = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Cite"))!;
      flushSync(() => cite.click());
      expect(press(document.querySelector('[role="dialog"] textarea')!, init).defaultPrevented).toBe(true);
      expect(onAdd).toHaveBeenCalledOnce();
      expect(onAdd.mock.calls[0]![0]).toMatchObject({ kind: "citation", quote: "page words" });
      expect(onAdd.mock.calls[0]![1]).toBe(send);
      flushSync(() => root.render(createElement("div")));
    }
  });
});

it("keeps the selected passage and Save reachable as the phone keyboard opens and pans", () => {
  const viewport = Object.assign(new EventTarget(), { height: 640, offsetTop: 0 });
  vi.stubGlobal("visualViewport", viewport);
  try {
    const editor = openCard().closest<HTMLElement>('[role="dialog"]')!;
    viewport.height = 240;
    viewport.dispatchEvent(new Event("resize"));
    expect(editor.style.maxHeight).toBe("224px");
    viewport.offsetTop = 90;
    viewport.dispatchEvent(new Event("scroll"));
    expect(editor.style.top).toBe("98px");
    const save = [...editor.querySelectorAll("button")].find(button => button.textContent === "Save")!;
    flushSync(() => save.click());
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ quote: "quoted" }), false);
  } finally {
    vi.unstubAllGlobals();
  }
});
