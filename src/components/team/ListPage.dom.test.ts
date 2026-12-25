// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { EmptyList, ListPage, ListRow, useRowFocus } from "./ListPage";
import type { RowMenuItem } from "./RowMenu";

let host: HTMLDivElement, root: Root;
const opened = vi.fn(), renamed = vi.fn();
const menu: RowMenuItem[] = [{ label: "Rename", icon: null, onSelect: renamed }, { label: "Delete", icon: null, danger: true, onSelect: vi.fn() }];
const draw = (node: unknown) => act(async () => root.render(node as never));
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent);
const buttons = () => [...host.querySelectorAll("button")];
const press = (target: Element | undefined, type = "click", extra = {}) => act(async () => { target!.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...extra })); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  opened.mockReset();
  renamed.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const row = (extra: object = {}) => createElement("ul", null, createElement(ListRow, { face: null, name: "Brand", line: "Made by Bob", menu, onOpen: opened, ...extra }));

it("opens from anywhere on the row and keeps the rest in its menu", async () => {
  await draw(row());
  await press(buttons()[0]);
  expect(opened).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[title=Brand]")).not.toBeNull();
  expect(buttons()[1]!.getAttribute("aria-haspopup")).toBe("menu");
  buttons()[1]!.focus();
  await press(buttons()[1]);
  expect(items()).toEqual(["Rename", "Delete"]);
  expect(document.activeElement?.textContent, "the keyboard starts on the first").toBe("Rename");
  await press(document.activeElement!);
  expect(renamed).toHaveBeenCalledTimes(1);
  expect(items()).toEqual([]);
});
it("gives a right click the same menu, and closes on Escape", async () => {
  await draw(row());
  await press(host.querySelector("[data-list-row] > div")!, "contextmenu", { clientX: 20, clientY: 20 });
  expect(items()).toEqual(["Rename", "Delete"]);
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(items()).toEqual([]);
});
it("reads its line out from the moment its menu opens, and stays quiet until then", async () => {
  await draw(row());
  const live = () => host.querySelector("[title='Made by Bob']")!.getAttribute("aria-live");
  expect(live()).toBeNull();
  await press(buttons()[1]);
  expect(live()).toBe("polite");
  await press(document.activeElement!);
  expect(live()).toBe("polite");
});
it("has no menu button for someone who may do nothing more", async () => {
  await draw(row({ menu: [] }));
  expect(buttons()).toHaveLength(1);
  await press(host.querySelector("[data-list-row] > div")!, "contextmenu");
  expect(items()).toEqual([]);
});

it("takes the keyboard to its name as it opens, but never out of a dialog", async () => {
  const page = createElement(ListPage, { key: "page", title: "Automations", children: null }), dialog = createElement("div", { key: "dialog", "aria-modal": true }, createElement("input"));
  await draw([dialog]);
  host.querySelector("input")!.focus();
  await draw([dialog, page]);
  expect(document.activeElement?.tagName).toBe("INPUT");
  await draw([]);
  await draw([page]);
  expect(document.activeElement).toBe(host.querySelector("h1"));
});

let leaving: (id: string, next?: string) => void;
function List({ ids }: { ids: string[] }) {
  const focused = useRowFocus(ids);
  leaving = focused.leaving;
  return createElement("div", { ref: focused.list }, ids.length ? createElement("ul", null, ids.map((id) => createElement(ListRow, { key: id, face: null, name: id, onOpen: opened })))
    : createElement(EmptyList, { line: "Nothing", children: createElement("button", null, "Add") }));
}
const focusedOn = () => document.activeElement?.textContent;
it("moves the keyboard to the row that took a deleted one's place, then up, then to what an empty list offers", async () => {
  const list = (...ids: string[]) => draw(createElement(List, { ids }));
  await list("a", "b", "c");
  leaving("b"); await list("a", "c");
  expect(focusedOn()).toBe("c");
  (document.activeElement as HTMLElement).blur();
  leaving("c"); await list("a");
  expect(focusedOn()).toBe("a");
  (document.activeElement as HTMLElement).blur();
  leaving("a"); await list();
  expect(focusedOn()).toBe("Add");
});
it("stays with a row that only changed its name", async () => {
  await draw(createElement(List, { ids: ["a", "b", "c"] }));
  leaving("a", "z");
  await draw(createElement(List, { ids: ["b", "c", "z"] }));
  expect(focusedOn()).toBe("z");
});
it("leaves the keyboard where someone put it meanwhile", async () => {
  await draw(createElement(List, { ids: ["a", "b", "c"] }));
  leaving("a");
  buttons()[2]!.focus();
  await draw(createElement(List, { ids: ["b", "c"] }));
  expect(focusedOn()).toBe("c");
});
