// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SearchHit } from "@/lib/search-hit";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), land: vi.fn<(hit: SearchHit) => Promise<void>>(async () => {}) }));
vi.mock("@/lib/focus-message", () => ({ landOnSearchHit: fixture.land }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: fixture.api, useStore: () => ({ state: original.initialState, dispatch: fixture.dispatch }) };
});
import { ChatFindBar } from "./ChatFindBar";

const hit = (messageId: string): SearchHit => ({
  botId: "bot", name: "Pepper", threadId: "thread", messageId, role: "bot", kind: "text", at: 1,
  snippet: "A match", matchStart: 2, matchLength: 5, onActivePath: true,
});
let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(ChatFindBar, { threadId: "thread", onClose: () => {} })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
async function type(value: string) {
  const input = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const next = () => host.querySelector<HTMLButtonElement>('button[aria-label="Next result"]')!;

it("disables old matches during a new search and ignores replies from an older query", async () => {
  let reply: (body: { hits: SearchHit[] }) => void = () => {};
  fixture.api.mockResolvedValueOnce({ hits: [hit("first")] })
    .mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }))
    .mockResolvedValueOnce({ hits: [hit("latest")] });
  await type("first");
  await act(async () => { await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(1)); });
  expect(next().disabled).toBe(false);
  await type("old query");
  expect(next().disabled).toBe(true);
  await act(async () => { await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(2)); });
  await type("latest");
  await act(async () => { await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(3)); });
  await act(async () => reply({ hits: [hit("stale")] }));
  expect(fixture.land.mock.calls.map(([result]) => (result as SearchHit).messageId)).toEqual(["first", "latest"]);
  expect(next().disabled).toBe(false);
});

it.each(["button", "Enter"])("keeps the query after failure and retries via %s", async (method) => {
  fixture.api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ hits: [hit("recovered")] });
  await type("match");
  await act(async () => { await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(1)); });
  expect(host.textContent).toContain("Search didn't work");
  expect(host.textContent).not.toContain("No results");
  expect(next().disabled).toBe(true);
  if (method === "Enter") {
    await act(async () => { host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  } else {
    const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
    retry.focus();
    await act(async () => retry.click());
  }
  expect(document.activeElement).toBe(host.querySelector("input"));
  await act(async () => { await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(2)); });
  expect(host.querySelector("input")!.value).toBe("match");
  expect(host.textContent).not.toContain("Search didn't work");
  expect(next().disabled).toBe(false);
  expect(fixture.api).toHaveBeenCalledTimes(2);
  expect(fixture.api.mock.calls[0]).toEqual(fixture.api.mock.calls[1]);
});
