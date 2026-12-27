// @vitest-environment happy-dom
import { act, createElement, Fragment, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { TOUCH_SCREEN } from "@/lib/use-media-query";
import { menuOptions, openSelect, pickOption, selectBehind, selectTrigger } from "@/testing/select";
import { Select } from "./Select";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root;
const mount = async (node: ReactNode) => {
  await act(async () => { root.render(node); });
};
const option = (value: string, label = value, extra: Record<string, unknown> = {}) => createElement("option", { key: value, value, ...extra }, label);
const fruit = [option("apple", "Apple"), option("banana", "Banana"), option("blueberry", "Blueberry", { disabled: true }), option("cherry", "Cherry")];

function Controlled({ initial = "apple", onChange, children = fruit, ...rest }: { initial?: string; onChange?: (event: ChangeEvent<HTMLSelectElement>) => void; children?: ReactNode } & Record<string, unknown>) {
  const [value, setValue] = useState(initial);
  return createElement(Select, { "aria-label": "Fruit", value, ...rest, onChange: (event: ChangeEvent<HTMLSelectElement>) => { onChange?.(event); setValue(event.target.value); } }, children);
}

const trigger = () => host.querySelector<HTMLButtonElement>("[data-select-trigger]")!;
const menu = () => document.querySelector<HTMLElement>("[data-select-menu]");
const active = () => menu()?.querySelector<HTMLElement>("[data-active]")?.dataset.value;
const key = async (name: string, init: KeyboardEventInit = {}) => {
  await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })); });
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  document.documentElement.dir = "";
});

describe("Select with a mouse or trackpad", () => {
  it("shows the chosen option on a button that opens a listbox in the app's menu, outside the clipping box", async () => {
    await mount(createElement("div", { style: { overflow: "hidden" } }, createElement(Controlled, { initial: "banana" })));
    const button = trigger();
    expect(button.textContent).toBe("Banana");
    expect(button.getAttribute("role"), "a labelled button is read without its text; a combobox's text is its value").toBe("combobox");
    expect(button.getAttribute("aria-haspopup")).toBe("listbox");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(selectBehind(button)!.getAttribute("aria-hidden")).toBe("true");

    const list = await openSelect(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-controls")).toBe(list.id);
    expect(list.getAttribute("role")).toBe("listbox");
    expect(list.getAttribute("aria-label")).toBe("Fruit");
    expect(list.parentElement, "portaled to the page, not inside the clipped box").toBe(document.body);
    expect(list.className).toContain("rounded-[var(--radius-menu)]");
    expect(list.className).toContain("bg-menu");
    expect(document.activeElement).toBe(list);
    expect(menuOptions().map((row) => [row.textContent, row.getAttribute("aria-selected"), row.getAttribute("aria-disabled")])).toEqual([
      ["Apple", "false", null], ["Banana", "true", null], ["Blueberry", "false", "true"], ["Cherry", "false", null],
    ]);
    expect(list.getAttribute("aria-activedescendant")).toBe(menuOptions()[1]!.id);
  });

  it("focuses the list only after it is visible, never while it is hidden", async () => {
    await mount(createElement(Controlled));
    const shownAtFocus: string[] = [];
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (this.matches("[data-select-menu]")) shownAtFocus.push(this.style.visibility);
      focus.call(this, options);
    });
    await openSelect(trigger());
    spy.mockRestore();
    expect(shownAtFocus, "Chromium refuses focus to a visibility:hidden element").not.toContain("hidden");
    expect(document.activeElement).toBe(menu());
  });

  it("picks with a click, sending the change a native select sends, and gives focus back to the button", async () => {
    const changes: Array<{ value: string; tag: string }> = [];
    await mount(createElement(Controlled, { onChange: (event: ChangeEvent<HTMLSelectElement>) => changes.push({ value: event.target.value, tag: event.target.tagName }) }));
    await pickOption(trigger(), "cherry");
    expect(changes).toEqual([{ value: "cherry", tag: "SELECT" }]);
    expect(trigger().textContent).toBe("Cherry");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await pickOption(trigger(), "cherry");
    expect(changes, "the same option again changes nothing").toHaveLength(1);
  });

  it("opens on a mouse press, and the click that ends it leaves the menu open", async () => {
    await mount(createElement(Controlled));
    await act(async () => {
      trigger().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }));
      trigger().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      trigger().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(menu());
    await act(async () => { trigger().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 })); });
    expect(menu(), "a second press closes it").toBeNull();
  });

  it("stays open while something else scrolls, and closes when the page under the button scrolls", async () => {
    await mount(createElement(Fragment, null, createElement("div", { id: "transcript" }), createElement(Controlled)));
    await openSelect(trigger());
    await act(async () => { document.getElementById("transcript")!.dispatchEvent(new Event("scroll")); });
    expect(menu()).not.toBeNull();
    await act(async () => { host.dispatchEvent(new Event("scroll")); });
    expect(menu()).toBeNull();
  });

  it("ignores a click on a disabled option", async () => {
    const onChange = vi.fn();
    await mount(createElement(Controlled, { onChange }));
    await openSelect(trigger());
    await act(async () => { menuOptions()[2]!.click(); });
    expect(onChange).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it("works from the keyboard: arrows past disabled options, Home, End, Enter, Space, Escape and typing", async () => {
    const onChange = vi.fn();
    await mount(createElement(Controlled, { onChange }));
    act(() => trigger().focus());
    await key("ArrowDown");
    expect(menu()).not.toBeNull();
    expect(active()).toBe("apple");
    await key("ArrowDown");
    expect(active()).toBe("banana");
    await key("ArrowDown");
    expect(active(), "skips the disabled one").toBe("cherry");
    await key("ArrowDown");
    expect(active(), "stops at the end").toBe("cherry");
    await key("Home");
    expect(active()).toBe("apple");
    await key("End");
    expect(active()).toBe("cherry");
    await key("Escape");
    expect(menu()).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger());

    await key("End");
    expect(active(), "End opens on the last option").toBe("cherry");
    await key("ArrowUp");
    await key(" ");
    expect(onChange.mock.calls.at(-1)![0].target.value).toBe("banana");
    expect(document.activeElement).toBe(trigger());

    await key("c");
    expect(active(), "typing opens the menu at the match").toBe("cherry");
    await key("Escape");
    await key("a");
    expect(active()).toBe("apple");
    await key(" ");
    expect(menu(), "a space while typing is part of the name").not.toBeNull();
    await key("Enter");
    expect(trigger().textContent).toBe("Apple");

    await act(async () => { trigger().click(); });
    await key("Tab");
    expect(menu(), "Tab closes it").toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("keeps Escape from closing the dialog around it", async () => {
    const closeDialog = vi.fn();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") closeDialog(); };
    window.addEventListener("keydown", onKey);
    try {
      await mount(createElement(Controlled));
      await openSelect(trigger());
      await key("Escape");
      expect(menu()).toBeNull();
      expect(closeDialog).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onKey);
    }
  });

  it("closes on a press outside without choosing, and leaves an enclosing popover open when an option is picked", async () => {
    const parentClosed = vi.fn();
    function Popover() {
      const inside = useRef<HTMLDivElement>(null);
      usePopoverDismiss(true, inside, parentClosed);
      return createElement("div", { ref: inside }, createElement(Controlled));
    }
    const onOutside = vi.fn();
    await mount(createElement(Fragment, null, createElement(Popover), createElement("button", { id: "outside", onClick: onOutside }, "Elsewhere")));
    await openSelect(trigger());
    const banana = menuOptions()[1]!;
    await act(async () => {
      banana.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 0 }));
      banana.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      banana.click();
    });
    expect(trigger().textContent).toBe("Banana");
    expect(parentClosed).not.toHaveBeenCalled();
    await openSelect(trigger());
    await act(async () => { document.getElementById("outside")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
    expect(menu()).toBeNull();
    expect(trigger().textContent).toBe("Banana");
  });

  it("lists option groups under their labels, a disabled group's options disabled", async () => {
    await mount(createElement(Controlled, { initial: "b" },
      option("a", "Loose"),
      createElement("optgroup", { key: "one", label: "First" }, option("b", "Bee")),
      createElement("optgroup", { key: "two", label: "Second", disabled: true }, option("c", "Sea"))));
    const list = await openSelect(trigger());
    const groups = [...list.querySelectorAll('[role="group"]')];
    expect(groups.map((group) => document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent)).toEqual(["First", "Second"]);
    expect(groups[1]!.querySelector('[role="option"]')!.getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps a label, a ref, a form's value and a disabled state working", async () => {
    const ref: { current: HTMLSelectElement | null } = { current: null };
    await mount(createElement("form", { id: "f" },
      createElement("label", { htmlFor: "pick" }, "Pick a fruit"),
      createElement(Select, { id: "pick", name: "fruit", ref, defaultValue: "banana" }, fruit)));
    const button = trigger();
    expect(button.id, "the label names the button").toBe("pick");
    expect(ref.current).toBe(selectBehind(button));
    expect(new FormData(host.querySelector("form")!).get("fruit")).toBe("banana");
    await pickOption(button, "apple");
    expect(new FormData(host.querySelector("form")!).get("fruit")).toBe("apple");
    expect(button.textContent, "an uncontrolled select shows the new choice").toBe("Apple");
    act(() => ref.current!.focus());
    expect(document.activeElement, "focusing the select through a ref focuses the button").toBe(button);

    await mount(createElement(Select, { "aria-label": "Off", value: "apple", disabled: true, onChange: () => {} }, fruit));
    expect(trigger().disabled).toBe(true);
    await act(async () => { trigger().click(); });
    expect(menu()).toBeNull();
  });

  it("follows a label that changes, as when the language does", async () => {
    await mount(createElement(Controlled, { initial: "x" }, option("x", "Any status")));
    expect(trigger().textContent).toBe("Any status");
    await mount(createElement(Controlled, { initial: "x" }, option("x", "Qualquer estado")));
    expect(trigger().textContent).toBe("Qualquer estado");
  });

  it("opens from the start edge in a right-to-left language, and long labels wrap in the menu", async () => {
    document.documentElement.dir = "rtl";
    const long = "A very long option label that would never fit in the width of the button that opens the menu";
    await mount(createElement(Controlled, { initial: "long" }, option("short", "کوتاه"), option("long", long)));
    expect(selectTrigger(selectBehind(trigger()))!.textContent).toBe(long);
    const list = await openSelect(trigger());
    expect(list.getAttribute("dir")).toBe("rtl");
    expect(menuOptions()[1]!.querySelector("span:last-child")!.className).toContain("break-words");
    expect(menuOptions()[1]!.className.split(" "), "a row grows with its label").not.toContain("h-[30px]");
  });
});

describe("Select on a touch screen", () => {
  const original = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query === TOUCH_SCREEN, media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
    })) as typeof window.matchMedia;
  });
  afterEach(() => { window.matchMedia = original; });

  it("keeps the platform's own picker, in the skin's light or dark scheme", async () => {
    const picked: string[] = [];
    await mount(createElement(Select, { id: "pick", "aria-label": "Fruit", value: "apple", onChange: (event: ChangeEvent<HTMLSelectElement>) => picked.push(event.target.value) }, fruit));
    expect(host.querySelector("[data-select-trigger]")).toBeNull();
    const select = host.querySelector("select")!;
    expect(select.id).toBe("pick");
    expect(select.getAttribute("aria-hidden")).toBeNull();
    expect(select.className.split(/\s+/)).toEqual(expect.arrayContaining(["[color-scheme:var(--code-color-scheme)]", "[&_option]:bg-menu", "[&_option]:text-ink"]));
    await act(async () => {
      select.value = "cherry";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(picked).toEqual(["cherry"]);
  });
});
