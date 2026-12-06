// @vitest-environment happy-dom
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PopoverSelect, type PopoverSelectSection } from "./PopoverSelect";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sections: readonly PopoverSelectSection[] = [
  { heading: "First", options: [{ value: "one", label: "One" }, { value: "two", label: "Two" }] },
  { heading: "Second", options: [{ value: "three", label: "Three" }, { value: "four", label: "Four" }] },
];

function Fixture({ onPick = () => undefined }: { onPick?: (value: string) => void }): ReactNode {
  const [value, setValue] = useState("two");
  return createElement(PopoverSelect, {
    value,
    onValueChange: (next: string) => { onPick(next); setValue(next); },
    sections,
    "aria-label": "Number",
    "data-testid": "number-select",
  });
}

let host: HTMLDivElement;
let root: Root;
const trigger = () => host.querySelector<HTMLButtonElement>('[data-testid="number-select"]')!;
const menu = () => host.querySelector<HTMLElement>('[role="listbox"]');
const options = () => [...(menu()?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])];
const openFromKeyboard = async () => {
  await act(async () => {
    trigger().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
  });
};
const key = async (name: string) => {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
};

beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Fixture)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("PopoverSelect keyboard interaction", () => {
  it("opens on the selected option and moves through every section with arrows, Home and End", async () => {
    await openFromKeyboard();
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(options()[1]);

    await key("ArrowDown");
    expect(document.activeElement).toBe(options()[2]);
    await key("End");
    expect(document.activeElement).toBe(options()[3]);
    await key("ArrowDown");
    expect(document.activeElement, "wraps to the first option").toBe(options()[0]);
    await key("ArrowUp");
    expect(document.activeElement, "wraps to the last option").toBe(options()[3]);
    await key("Home");
    expect(document.activeElement).toBe(options()[0]);
  });

  it("returns focus to the trigger after a keyboard selection", async () => {
    const onPick = vi.fn();
    await act(async () => root.render(createElement(Fixture, { onPick })));
    await openFromKeyboard();
    await act(async () => {
      options()[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    });
    expect(onPick).toHaveBeenCalledWith("three");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("returns focus to the trigger on Escape, while an outside press only closes the list", async () => {
    await openFromKeyboard();
    await key("Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    await openFromKeyboard();
    const outside = document.createElement("button");
    document.body.append(outside);
    await act(async () => {
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(menu()).toBeNull();
    outside.remove();
  });

  it("caps the list at a viewport-related height and lets it scroll vertically", async () => {
    await openFromKeyboard();
    expect(menu()!.className).toContain("max-h-[min(320px,calc(100vh-24px))]");
    expect(menu()!.className).toContain("overflow-y-auto");
    expect(menu()!.className).toContain("overscroll-contain");
  });
});
