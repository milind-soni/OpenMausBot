// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BurgerPill, Sheen, WithCount } from "./BurgerPill";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("draws the sheen's copy of a counting label over the label itself, not beside or below it", async () => {
  await act(async () => root.render(createElement(Sheen, { text: "Cooking… 12", children: createElement(WithCount, { template: "Cooking… {count}", count: 12 }) })));
  const box = host.querySelector<HTMLElement>(".thinking-shimmer")!;
  const copy = box.querySelector<HTMLElement>(".thinking-sheen [data-text]")!;
  const count = box.querySelector<HTMLElement>(".burger-tick")!;
  expect(copy.dataset.text).toBe(box.firstChild!.textContent! + count.textContent);
  // The copy is drawn from its own box's top with the same line height, so the box must be a block, not an inline span
  // whose box is shorter than its line.
  expect(box.classList).toContain("block");
  // The count's digits are fixed width; the copy inherits its digits from the box, so it must use the same ones.
  expect(count.classList).toContain("tabular-nums");
  expect(box.classList).toContain("tabular-nums");
});

it("wears full ink while the pointer is over the latest exchange, not over an earlier one, the message box or outside the chat", async () => {
  const inkRule = /([^{}]*\[data-burger-quiet\][^{}]*)\{\s*color: var\(--color-ink\)/.exec(readFileSync("src/hierarchy.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, ""))![1]!.trim();
  const row = (id: string, attributes: Record<string, string> = {}, ...children: ReactNode[]) => createElement("div", { key: id, "data-mid": id, ...attributes }, createElement("p", { id }, id), ...children);
  await act(async () => root.render(createElement("div", { id: "app" }, createElement("main", {},
    createElement("div", { role: "log" },
      row("old", { "data-earlier": "" }),
      createElement("div", { "data-earlier": "" }, row("old-step")),
      row("latest")),
    row("outside-the-log"),
    createElement("textarea"),
    createElement(BurgerPill, { marks: [], label: "2 steps", open: false, controls: "panel", toggleLabel: "Steps", onToggle: () => {} })))));
  const inkAt = (selector: string) => {
    host.querySelector(selector)!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    return host.querySelector("[data-burger-pill]")!.hasAttribute("data-exchange-hover");
  };
  expect(inkRule, "the pointer on the pill, and the keyboard in it").toContain("[data-burger-pill]:is(:hover, :focus-within, ");
  expect(host.querySelector("[data-burger-quiet]")!.matches(inkRule)).toBe(false);
  expect(inkAt("#latest")).toBe(true);
  expect((host.cloneNode(true) as HTMLElement).querySelector("[data-burger-quiet]")!.matches(inkRule)).toBe(true);
  expect(inkAt("#old")).toBe(false);
  expect(inkAt("#old-step"), "a step inside an earlier run counts, as it did for the CSS rule").toBe(true);
  expect(inkAt("textarea")).toBe(false);
  expect(inkAt("#outside-the-log")).toBe(false);
  expect(inkAt("#latest")).toBe(true);
  host.querySelector("main")!.dispatchEvent(new MouseEvent("mouseleave"));
  expect(host.querySelector("[data-burger-pill]")!.hasAttribute("data-exchange-hover")).toBe(false);
});

it.each([["latest", true], ["old", false]])("knows as it appears that the pointer already rests on the %s exchange", async (restsOn, ink) => {
  // happy-dom matches nothing for :hover, so an attribute stands in for it.
  const find = Element.prototype.querySelector;
  const spy = vi.spyOn(Element.prototype, "querySelector").mockImplementation(function (this: Element, selector: string) { return find.call(this, selector.replaceAll(":hover", "[data-pointer]")); });
  const row = (id: string, earlier?: string) => createElement("div", { "data-mid": id, "data-earlier": earlier, ...(id === restsOn && { "data-pointer": "" }) }, id);
  const chat = (pill: ReactNode) => createElement("main", {}, createElement("div", { role: "log" }, row("old", ""), row("latest")), pill);
  try {
    await act(async () => root.render(chat(null)));
    await act(async () => root.render(chat(createElement(BurgerPill, { marks: [], label: "2 steps", open: false, controls: "panel", toggleLabel: "Steps", onToggle: () => {} }))));
    expect(host.querySelector("[data-burger-pill]")!.hasAttribute("data-exchange-hover")).toBe(ink);
  } finally {
    spy.mockRestore();
  }
});

it("stops watching the chat when it goes", async () => {
  const chat = (pill: ReactNode) => createElement("main", {}, createElement("div", { role: "log" }, createElement("div", { "data-mid": "latest" })), pill);
  await act(async () => root.render(chat(createElement(BurgerPill, { marks: [], label: "2 steps", open: false, controls: "panel", toggleLabel: "Steps", onToggle: () => {} }))));
  const pill = host.querySelector("[data-burger-pill]")!;
  await act(async () => root.render(chat(null)));
  host.querySelector("[data-mid]")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  expect(pill.hasAttribute("data-exchange-hover")).toBe(false);
  pill.toggleAttribute("data-exchange-hover", true);
  host.querySelector("main")!.dispatchEvent(new MouseEvent("mouseleave"));
  expect(pill.hasAttribute("data-exchange-hover")).toBe(true);
});
