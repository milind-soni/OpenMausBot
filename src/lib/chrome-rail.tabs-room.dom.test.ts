// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useTabsInSidebar, useTabsRoom } from "./chrome-rail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Rooms({ sidebar }: { sidebar: boolean }) {
  const inBar = !useTabsInSidebar();
  return createElement("div", null, sidebar && createElement(Side), inBar && createElement(Bar));
}
function Side() { return createElement("div", { ref: useTabsRoom(true, true), "data-side": "" }); }
function Bar() { return createElement("div", { ref: useTabsRoom(true), "data-bar": "" }); }

it("one room for the rail's tabs at a time: the sidebar's while it is on screen, the top bar's otherwise, and none tells main to put the rail back", async () => {
  vi.useFakeTimers();
  const top = vi.fn(async (_room: unknown) => {});
  Object.assign(window, { ogb: { rail: { top } } });
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  await act(async () => root.render(createElement(Rooms, { sidebar: true })));
  await act(async () => { vi.runAllTimers(); });
  expect(host.querySelector("[data-side]")).not.toBeNull();
  expect(host.querySelector("[data-bar]")).toBeNull();
  expect(top.mock.calls.at(-1)![0]).toEqual({ x: expect.any(Number), y: expect.any(Number), width: expect.any(Number), height: expect.any(Number) });
  expect(top.mock.calls.some(([room]) => room === null), "the bar's room giving way doesn't drop the strip").toBe(false);
  await act(async () => root.render(createElement(Rooms, { sidebar: false })));
  await act(async () => { vi.runAllTimers(); });
  expect(host.querySelector("[data-bar]")).not.toBeNull();
  expect(top.mock.calls.at(-1)![0], "the bar's room took over").not.toBeNull();
  await act(async () => root.unmount());
  vi.runAllTimers();
  expect(top.mock.calls.at(-1)![0]).toBeNull();
  vi.useRealTimers();
});
