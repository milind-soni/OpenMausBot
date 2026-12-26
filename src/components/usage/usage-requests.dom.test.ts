// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pickOption } from "@/testing/select";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Asked = { path: string; signal: AbortSignal; answer: (value: unknown) => void };
const fixture = vi.hoisted(() => ({ asked: [] as Asked[], frame: (() => {}) as (frame: unknown) => void }));

vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({ state: actual.initialState, dispatch: vi.fn() }),
    api: vi.fn((path: string, { signal }: { signal: AbortSignal }) => new Promise((answer, reject) => {
      fixture.asked.push({ path, signal, answer });
      signal.addEventListener("abort", () => reject(signal.reason));
    })),
  };
});
vi.mock("@/lib/live-events", async (original) => ({
  ...await original<typeof import("@/lib/live-events")>(),
  listenLiveFrames: (listener: { onFrame: (frame: unknown) => void }) => { fixture.frame = listener.onFrame; return () => { fixture.frame = () => {}; }; },
}));
vi.mock("../PlanUsage", () => ({ PlanUsage: () => null }));

const { UsageSection } = await import("../UsageSection");
const { useTrace } = await import("./TraceView");

let root: Root;
const render = (element: Parameters<Root["render"]>[0]) => act(async () => root.render(element));
const answered = (asked: Asked, value: unknown) => act(async () => asked.answer(value));
beforeEach(() => {
  vi.useFakeTimers();
  fixture.asked = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("cancels what it asked for when another period is chosen, and when it is left", async () => {
  await render(createElement(UsageSection));
  const month = fixture.asked.splice(0);
  expect(month.length).toBeGreaterThan(2);

  await pickOption(document.querySelector('[data-testid="usage-controls"]')!.querySelector("select")!, "today");
  const today = fixture.asked.splice(0);
  expect(month.every(({ signal }) => signal.aborted)).toBe(true);
  expect(today.map(({ path }) => path.split("?")[0])).toEqual(month.map(({ path }) => path.split("?")[0]));
  expect(today.some(({ signal }) => signal.aborted)).toBe(false);
  expect(document.querySelector('[role="alert"]')).toBeNull();

  await act(async () => root.unmount());
  expect(today.every(({ signal }) => signal.aborted)).toBe(true);
});

it("asks for a live run again only once the last answer is in", async () => {
  const Run = () => { useTrace("t:1", 5); return null; };
  const live = { root: { running: true }, turns: [] };
  const step = async () => {
    fixture.frame({ kind: "runtime" });
    await act(() => vi.advanceTimersByTimeAsync(5_000));
  };
  await render(createElement(Run));
  await answered(fixture.asked[0], live);
  await step();
  expect(fixture.asked).toHaveLength(2);
  await step();
  await step();
  expect(fixture.asked).toHaveLength(2);
  await answered(fixture.asked[1], live);
  expect(fixture.asked).toHaveLength(3);
});
