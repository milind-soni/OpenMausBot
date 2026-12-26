// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api }));
const { SEEN_MS, useSeenRows } = await import("./use-seen-rows");

type Rows = NonNullable<Parameters<typeof useSeenRows>[1]["rows"]>;
const row = (threadId: string, extra: Partial<Rows[number]> = {}): Rows[number] => ({ threadId, mark: "unread", held: false, at: 1, lastReplyAt: null, ...extra });
/** Where each row's foot stands; the feed is 500 tall. */
let feet: Record<string, number>, focused: boolean, root: Root, host: HTMLElement;
const onGroup = vi.fn();
function Feed({ rows }: { rows: Rows }) {
  const scroller = useRef<HTMLDivElement>(null);
  useSeenRows(scroller, { groupId: "g", rows, bottomInset: 60, enabled: true, onGroup });
  return createElement("div", { ref: scroller, "data-scroller": "" }, rows.map((one) => createElement("li", { key: one.threadId, "data-feed-thread": one.threadId, "data-feed-mark": one.mark ?? undefined })));
}
const show = (rows: Rows) => act(async () => root.render(createElement(Feed, { rows })));
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = () => api.mock.calls.map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  api.mockReset().mockResolvedValue({ group: { id: "g" } });
  feet = {};
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const foot = this.dataset.feedThread ? feet[this.dataset.feedThread] ?? 100 : 500, top = this.dataset.feedThread ? foot - 40 : 0;
    return { top, bottom: foot, left: 0, right: 300, width: 300, height: foot - top, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  document.elementFromPoint = () => host.querySelector("[data-scroller]");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("reads everything that stood on screen for a moment in one request, and asks once", async () => {
  feet = { low: 480 };
  await show([row("a"), row("b"), row("low"), row("waits", { mark: "waiting" }), row("old", { mark: null })]);
  await wait(SEEN_MS - 50);
  expect(api).not.toHaveBeenCalled();
  await wait(100);
  expect(sent()).toEqual([{ threadIds: ["a", "b"] }]);
  expect(onGroup).toHaveBeenCalledWith({ id: "g" });
  await show([row("a"), row("b"), row("low")]);
  await wait(SEEN_MS * 2);
  expect(api).toHaveBeenCalledTimes(1);
  await show([row("a", { lastReplyAt: 9 }), row("b"), row("low")]);
  await wait(SEEN_MS * 2);
  expect(sent().at(-1), "something new came").toEqual({ threadIds: ["a"] });
});
it("waits for the person to be in the window, with nothing over the feed", async () => {
  focused = false;
  await show([row("a")]);
  await wait(SEEN_MS * 2);
  expect(api).not.toHaveBeenCalled();
  focused = true;
  document.elementFromPoint = () => document.body;
  window.dispatchEvent(new Event("focus"));
  await wait(SEEN_MS * 2);
  expect(api).not.toHaveBeenCalled();
  document.elementFromPoint = () => host.querySelector("[data-scroller]");
  window.dispatchEvent(new Event("focus"));
  await wait(SEEN_MS * 2);
  expect(sent()).toEqual([{ threadIds: ["a"] }]);
});
it("keeps a mark the person made while they stay, and ends it when they come back", async () => {
  await show([row("a", { mark: null })]);
  await show([row("a", { held: true })]);
  await wait(SEEN_MS * 2);
  expect(api).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  root = createRoot(host);
  await show([row("a", { held: true })]);
  await wait(SEEN_MS * 2);
  expect(sent()).toEqual([{ threadId: "a" }]);
});
