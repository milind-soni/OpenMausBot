// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { Segmented } from "./SettingsPrimitives";

it.each(["ltr", "rtl"])("operates a segmented setting with arrows and one Tab stop in %s", (direction) => {
  const host = document.createElement("div");
  host.style.direction = direction;
  document.body.append(host);
  const root = createRoot(host);
  function Setting() {
    const [value, setValue] = useState("medium");
    return createElement(Segmented, { value, onChange: setValue, label: "Text size",
      options: ["small", "medium", "large"].map((value) => ({ value, label: value })) });
  }
  try {
    flushSync(() => root.render(createElement(Setting)));
    const radios = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    radios.forEach((radio) => { radio.style.direction = direction; });
    const selected = () => radios.find((radio) => radio.getAttribute("aria-checked") === "true");
    const press = (key: string) => flushSync(() => selected()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    expect(radios.filter((radio) => radio.tabIndex === 0)).toEqual([radios[1]]);
    radios[1]!.focus();
    press("ArrowRight");
    expect(selected()).toBe(radios[direction === "rtl" ? 0 : 2]);
    expect(document.activeElement).toBe(selected());
    press("Home");
    expect(selected()).toBe(radios[0]);
    press("ArrowUp");
    expect(selected()).toBe(radios[2]);
    press("ArrowDown");
    expect(selected()).toBe(radios[0]);
    press("End");
    expect(selected()).toBe(radios[2]);
    expect(radios.filter((radio) => radio.tabIndex === 0)).toEqual([radios[2]]);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});

it("keeps focus on a saving choice and suppresses additional changes until it is enabled", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const changes: string[] = [];
  const render = (disabled: boolean) => flushSync(() => root.render(createElement(Segmented, {
    label: "Mode", disabled, value: "one", options: ["one", "two"].map(value => ({ value, label: value })),
    onChange: (value) => changes.push(value),
  })));
  try {
    render(false);
    const first = host.querySelector<HTMLButtonElement>('[role="radio"]')!;
    first.focus();
    render(true);
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute("aria-disabled")).toBe("true");
    expect(host.querySelectorAll("button:disabled")).toHaveLength(1);
    first.click();
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    expect(changes).toEqual([]);
    render(false);
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    expect(changes).toEqual(["two"]);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
