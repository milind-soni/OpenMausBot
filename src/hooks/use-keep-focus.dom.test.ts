// @vitest-environment happy-dom
import { act, createElement as h, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useKeepFocus } from "./use-keep-focus";

let root: Root, host: HTMLElement;

function List({ rows }: { rows: string[] }) {
  const list = useRef<HTMLDivElement>(null);
  useKeepFocus(list);
  return h("div", { ref: list, tabIndex: -1, "data-list": "" }, rows.map((row) => h("button", { key: row, "data-row": row })));
}

const show = (...rows: string[]) => act(async () => root.render(h(List, { rows })));
const list = () => host.querySelector<HTMLElement>("[data-list]");
const row = (name: string) => host.querySelector<HTMLElement>(`[data-row="${name}"]`)!;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show("a", "b", "c");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("takes the focus when the row that had it goes away", async () => {
  row("b").focus();
  await show("a", "c");
  expect(document.activeElement).toBe(list());
});

it("leaves the focus alone when another row goes away", async () => {
  row("a").focus();
  await show("a", "c");
  expect(document.activeElement).toBe(row("a"));
});

it("takes nothing once the person has left the row", async () => {
  row("b").focus();
  await act(async () => row("b").blur());
  await show("a", "c");
  expect(document.activeElement).toBe(document.body);
});
