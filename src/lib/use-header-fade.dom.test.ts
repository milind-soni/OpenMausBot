// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { useHeaderFade } from "./use-header-fade";

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

let renders = 0;
beforeEach(() => { renders = 0; });
function Chat({ thread, trailing = false }: { thread: string; trailing?: boolean }) {
  renders += 1;
  const scrollRef = useRef<HTMLDivElement>(null);
  const fade = useHeaderFade(scrollRef, true, thread, trailing);
  return createElement("div", null,
    createElement("header", { "data-faded": fade.faded ? "" : undefined, onMouseEnter: fade.show }),
    createElement("div", { ref: scrollRef, "data-scroller": "" }));
}

const scroller = () => container.querySelector<HTMLElement>("[data-scroller]")!;
const faded = () => container.querySelector("header")!.hasAttribute("data-faded");
async function scrollTo(top: number, scrollHeight = 2000) {
  const element = scroller();
  Object.defineProperties(element, { scrollHeight: { value: scrollHeight, configurable: true }, clientHeight: { value: 500, configurable: true } });
  element.scrollTop = top;
  await act(async () => { element.dispatchEvent(new Event("scroll")); });
}

it("the header fades while the person reads back up, and comes back on the cursor or at the latest message", async () => {
  await act(async () => root.render(createElement(Chat, { thread: "a" })));
  await scrollTo(1500);
  expect(faded(), "at the latest message").toBe(false);
  await scrollTo(600);
  expect(faded()).toBe(true);
  await act(async () => { container.querySelector("header")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  expect(faded(), "the cursor on the header brings it back").toBe(false);
  await scrollTo(400);
  expect(faded()).toBe(true);
  await act(async () => root.render(createElement(Chat, { thread: "b" })));
  expect(faded(), "another conversation starts with the header shown").toBe(false);
});

it("the header stays shown, and nothing draws again, while the view follows a reply being written", async () => {
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: true })));
  const drawn = renders;
  for (let height = 2000; height <= 4000; height += 100) {
    await scrollTo(height - 500 - 90, height);
    expect(faded(), `behind the text at ${height}`).toBe(false);
    await scrollTo(height - 500, height);
  }
  await scrollTo(3300, 4100);
  expect(faded(), "rows left and others came: the view jumped up").toBe(false);
  expect(renders).toBe(drawn);
});

it("the header fades when the person leaves a reply being written, even if their scroll came first, and returns with the view", async () => {
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: true })));
  await scrollTo(900);
  expect(faded()).toBe(false);
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: false })));
  expect(faded(), "the person has the view").toBe(true);
  await scrollTo(1300);
  expect(faded(), "back down, but not at the latest message").toBe(true);
  await scrollTo(1500);
  expect(faded(), "at the latest message").toBe(false);
  await scrollTo(900);
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: true })));
  expect(faded(), "following again").toBe(false);
});

it("another conversation starts with the header shown when the one before was being written", async () => {
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: true })));
  await scrollTo(900);
  await act(async () => root.render(createElement(Chat, { thread: "b", trailing: false })));
  expect(faded()).toBe(false);
});

it("the header fades when Shift+Space moves the view up during a reply, and returns once the reply pulls it back down", async () => {
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: true })));
  await scrollTo(1500);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", shiftKey: true }));
  await scrollTo(1510, 2010);
  expect(faded(), "the reply grew before the key's scroll began").toBe(false);
  await scrollTo(1506, 2010);
  expect(faded(), "a smooth scroll starts with a few pixels").toBe(false);
  await scrollTo(1100);
  expect(faded()).toBe(true);
  await scrollTo(1560, 2060);
  expect(faded(), "back at the latest message").toBe(false);
  await scrollTo(1560, 2160);
  expect(faded(), "the view lags behind the text again").toBe(false);
});

it("Shift+Space typed into a message does not fade the header during a reply", async () => {
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: true })));
  const composer = document.body.appendChild(document.createElement("textarea"));
  composer.dispatchEvent(new KeyboardEvent("keydown", { key: " ", shiftKey: true, bubbles: true }));
  composer.remove();
  await scrollTo(1410);
  expect(faded()).toBe(false);
});

it("the header fades when a dragged selection moves the view up during a reply, but not for the reply's own scrolling under a held pointer", async () => {
  await act(async () => root.render(createElement(Chat, { thread: "a", trailing: true })));
  await scrollTo(1500);
  scroller().dispatchEvent(new Event("pointerdown"));
  await scrollTo(1510, 2100);
  expect(faded(), "the reply grew").toBe(false);
  await scrollTo(1200, 2100);
  expect(faded(), "the selection went up").toBe(true);
  window.dispatchEvent(new Event("pointerup"));
  await scrollTo(1100, 2100);
  expect(faded(), "still reading back after the pointer let go").toBe(true);
  await scrollTo(1600, 2100);
  expect(faded(), "back at the latest message").toBe(false);
  await scrollTo(1500, 2100);
  expect(faded(), "nobody holds the view now").toBe(false);
});
