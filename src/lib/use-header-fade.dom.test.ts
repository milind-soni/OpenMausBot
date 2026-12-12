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

function Chat({ thread }: { thread: string }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const fade = useHeaderFade(scrollRef, true, thread);
  return createElement("div", null,
    createElement("header", { "data-faded": fade.faded ? "" : undefined, onMouseEnter: fade.show }),
    createElement("div", { ref: scrollRef, "data-scroller": "" }));
}

const scroller = () => container.querySelector<HTMLElement>("[data-scroller]")!;
const faded = () => container.querySelector("header")!.hasAttribute("data-faded");
async function scrollTo(top: number) {
  const element = scroller();
  Object.defineProperties(element, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 500, configurable: true } });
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
