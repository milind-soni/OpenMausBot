// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RoutineRun } from "@/lib/routines";
import type { Bot } from "@/state/store";
import { RoutineLogs } from "./RoutineLogs";

const bot = (id: string, name: string) => ({ id, name }) as Bot;
const bots = [bot("a", "Alpha"), bot("b", "Beta")];
const run = (id: string, over: Partial<RoutineRun> = {}): RoutineRun => ({
  id, routineId: `r-${id}`, routineName: `Job ${id}`, target: "bot", botId: "a", runOn: "maus", scheduledFor: Number(id.replace(/\D/g, "")) || 1,
  createdAt: Number(id.replace(/\D/g, "")) || 1, status: "completed", manual: false, ...over,
});

let host: HTMLDivElement, root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

const show = (props: Partial<Parameters<typeof RoutineLogs>[0]> = {}) => {
  const handlers = { onOpen: vi.fn(), onStatusChange: vi.fn(), onClearRoutine: vi.fn(), onClearBot: vi.fn() };
  flushSync(() => root.render(createElement(RoutineLogs, { runs: [], bots, status: "all", ...handlers, ...props })));
  return handlers;
};

describe("RoutineLogs", () => {
  it("opens the run that is clicked", () => {
    const runs = [run("1"), run("2")];
    const { onOpen } = show({ runs });
    flushSync(() => host.querySelectorAll<HTMLButtonElement>('section button[aria-label^="Open"]')[0]!.click());
    expect(onOpen).toHaveBeenCalledWith(runs[1]);
  });

  it("shows one bot's runs and a button that shows every bot's again", () => {
    const runs = [run("1"), run("2", { botId: "b" })];
    const { onClearBot } = show({ runs, botId: "b" });
    expect(host.textContent).toContain("Job 2");
    expect(host.textContent).not.toContain("Job 1");
    expect(host.textContent).toContain("Showing Beta’s runs.");
    flushSync(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Show all bots")!.click());
    expect(onClearBot).toHaveBeenCalledTimes(1);
  });

  it("filters by search words and shows more runs in steps of fifty", () => {
    const runs = Array.from({ length: 60 }, (_, index) => run(String(index + 1)));
    show({ runs });
    expect(host.querySelectorAll('section button[aria-label^="Open"]').length).toBe(50);
    flushSync(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Show more runs")!.click());
    expect(host.querySelectorAll('section button[aria-label^="Open"]').length).toBe(60);
  });

  it("shows a run that cannot be opened as disabled", () => {
    const runs = [run("1"), run("2")];
    const { onOpen } = show({ runs, canOpen: (candidate) => candidate.id === "1" });
    const rows = [...host.querySelectorAll<HTMLButtonElement>('section button[aria-label^="Open"]')];
    expect(rows.map((row) => row.disabled)).toEqual([true, false]);
    expect(host.textContent).toContain("This run can’t be opened: its automation is no longer here.");
    expect(rows[0]!.getAttribute("aria-describedby")).toBeTruthy();
    expect(host.querySelector(`#${rows[0]!.getAttribute("aria-describedby")}`)!.textContent).toContain("no longer here");
    expect(rows[1]!.getAttribute("aria-describedby")).toBeNull();
    flushSync(() => rows[0]!.click());
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("names a run by its day and time as well as its status", () => {
    show({ runs: [run("1", { scheduledFor: Date.UTC(2026, 11, 4, 12), createdAt: Date.UTC(2026, 11, 4, 12) })] });
    expect(host.querySelector('section button[aria-label^="Open"]')!.getAttribute("aria-label")).toMatch(/2026|Dec/);
  });

  it("notes that only the runs since a date are loaded", () => {
    show({ runs: [run("1")], since: Date.UTC(2026, 11, 4, 12) });
    expect(host.textContent).toContain("Showing runs from");
    show({ runs: [run("1")], since: null });
    expect(host.textContent).not.toContain("Showing runs from");
  });
});
