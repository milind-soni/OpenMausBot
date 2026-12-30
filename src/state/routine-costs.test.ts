// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { markCloudAsleep, markCloudResumed, resetCloudPowerForTests } from "@/lib/cloud-power";
import { setAdvancedMode } from "@/lib/interface-mode";
import type { Routine, RoutineRun } from "@/lib/routines";
import { COSTS_RETRY_MS, COSTS_SETTLE_MS, usageCapsSaved, useRoutineCosts } from "./routine-costs";
import type { AppState } from "./store";

const routine = { id: "brief", updatedAt: 1 } as Routine;
const run = (id: string, finishedAt?: number) => ({ id, finishedAt }) as RoutineRun;
const answer = (...runs: string[]) => ({ runs: Object.fromEntries(runs.map((id) => [id, { tokens: 1, costUsd: 0.1 }])), routines: {} });
const dispatch = vi.fn();
let answers: object[], asked: number, root: Root;

function Probe({ state }: { state: AppState }) { useRoutineCosts(state, dispatch); return null; }
const show = (extra: Partial<AppState> = {}) => flushSync(() => root.render(createElement(Probe, {
  state: { routines: [routine], routineRuns: [run("one", 10)], routineRunsSince: 0, routinesLoadState: "ready", ...extra } as AppState,
})));
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  answers = []; asked = 0; dispatch.mockClear();
  root = createRoot(document.createElement("div"));
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    expect(String(path)).toBe("/api/routine-costs");
    expect(new Headers(init?.headers).get("x-omb-background")).toBe("1");
    asked += 1;
    return new Response(JSON.stringify(answers.shift() ?? answer("one", "two")));
  });
  setAdvancedMode(true);
});
afterEach(() => { flushSync(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); resetCloudPowerForTests(); });

it("loads costs after the routines, and again after an edit and after a run ends, not while it runs", async () => {
  show({ routinesLoadState: "loading" });
  await wait(COSTS_SETTLE_MS);
  expect(asked).toBe(0);
  show();
  await wait(COSTS_SETTLE_MS);
  expect(dispatch).toHaveBeenLastCalledWith({ type: "routineCostsLoaded", costs: answer("one", "two") });
  expect(asked).toBe(1);
  show({ routines: [{ ...routine, updatedAt: 2 }] });
  await wait(COSTS_SETTLE_MS);
  expect(asked).toBe(2);
  show({ routines: [{ ...routine, updatedAt: 2 }], routineRuns: [run("two"), run("one", 10)] });
  await wait(COSTS_SETTLE_MS);
  expect(asked).toBe(2);
  show({ routines: [{ ...routine, updatedAt: 2 }], routineRuns: [run("two", 20), run("one", 10)] });
  await wait(COSTS_SETTLE_MS);
  expect(asked).toBe(3);
});

it("asks again while the run that just ended has no cost, and then stops", async () => {
  answers = [answer(), answer("one")];
  show();
  await wait(COSTS_SETTLE_MS);
  expect(dispatch).toHaveBeenLastCalledWith({ type: "routineCostsLoaded", costs: answer() });
  await wait(COSTS_RETRY_MS[0]!);
  expect(dispatch).toHaveBeenLastCalledWith({ type: "routineCostsLoaded", costs: answer("one") });
  await wait(60_000);
  expect(asked).toBe(2);
});

it("gives up on a run that never books a cost", async () => {
  answers = Array.from({ length: 9 }, () => answer());
  show();
  await wait(60_000);
  expect(asked).toBe(1 + COSTS_RETRY_MS.length);
});

it("loads costs again after the usage caps are saved", async () => {
  show();
  await wait(COSTS_SETTLE_MS);
  expect(asked).toBe(1);
  flushSync(() => usageCapsSaved());
  await wait(COSTS_SETTLE_MS);
  expect(asked).toBe(2);
});

it("waits while a Cloud home sleeps, and loads once it is awake", async () => {
  flushSync(() => markCloudAsleep(undefined));
  show();
  flushSync(() => usageCapsSaved());
  await wait(60_000);
  expect(asked).toBe(0);
  flushSync(() => markCloudResumed());
  await wait(COSTS_SETTLE_MS);
  expect(asked).toBe(1);
});

it("loads nothing in Simple mode", async () => {
  setAdvancedMode(false);
  show();
  flushSync(() => usageCapsSaved());
  await wait(60_000);
  expect(asked).toBe(0);
});
