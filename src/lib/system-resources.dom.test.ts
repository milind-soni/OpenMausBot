// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { computerLine, fullest, resourceRows, sizeWords, SYSTEM_RESOURCES_PATH, useSystemResources, type SystemResources } from "./system-resources";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const GB = 1024 ** 3;
const reading: SystemResources = { memory: { totalBytes: 48 * GB, freeBytes: 4.4 * GB }, cpu: { cores: 18, usedPercent: 5 }, disk: { totalBytes: 994.6 * GB, freeBytes: 12.9 * GB }, at: 0 };

it("lists memory, CPU and disk as whole percents used, and keeps a part with no reading as null", () => {
  const rows = resourceRows(reading);
  expect(rows.map((row) => [row.kind, row.usedPercent])).toEqual([["memory", 90], ["cpu", 5], ["disk", 98]]);
  expect(fullest(rows)).toBe(98);
  expect(resourceRows({ ...reading, cpu: { cores: 18, usedPercent: null }, disk: null }).map((row) => row.usedPercent), "CPU before two reads, a disk that could not be read").toEqual([90, null, null]);
  expect(fullest(resourceRows({ ...reading, cpu: { cores: 18, usedPercent: null }, disk: null }))).toBe(90);
  expect(fullest([{ usedPercent: null }, { usedPercent: null }])).toBeNull();
  expect(resourceRows({ ...reading, disk: { totalBytes: GB, freeBytes: 0 } })[2]!.usedPercent, "a disk that is full").toBe(100);
});

it("says the bytes to one decimal and terabytes past 1024 GB, and a line for a screen reader that leaves out what has no reading", () => {
  setLocale("en");
  expect(sizeWords(43.6 * GB)).toBe("43.6 GB");
  expect(sizeWords(48 * GB)).toBe("48.0 GB");
  expect(sizeWords(2.5 * 1024 ** 4)).toBe("2.50 TB");
  const rows = resourceRows(reading);
  expect(computerLine(rows)).toBe("This computer, Memory 90% used, CPU 5% used, Disk 98% used");
  expect(computerLine([{ kind: "memory", usedPercent: 90 }, { kind: "cpu", usedPercent: null }, { kind: "disk", usedPercent: null }])).toBe("This computer, Memory 90% used");
});

it("reads now and again while enabled and the page is in sight, and stops asking at an answer that says there is nothing to read", async () => {
  vi.useFakeTimers();
  const asked: string[] = [];
  let reply = () => Response.json(reading);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://127.0.0.1").pathname;
    if (path === SYSTEM_RESOURCES_PATH) asked.push(path);
    return path === "/api/auth/session" ? Response.json({}) : reply();
  }));
  function Probe({ enabled }: { enabled: boolean }) {
    const { state } = useSystemResources({ enabled, everyMs: 1_000 });
    return createElement("span", { "data-status": state.status }, state.status === "ready" ? state.answer.cpu.cores : "");
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const shown = () => host.querySelector("span")!;
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  await act(async () => { root.render(createElement(Probe, { enabled: false })); });
  expect(shown().dataset.status, "disabled: nothing is asked").toBe("none");
  expect(asked).toEqual([]);

  await act(async () => { root.render(createElement(Probe, { enabled: true })); });
  expect(shown().textContent, "the first read is on mounting").toBe("18");
  expect(asked).toEqual([SYSTEM_RESOURCES_PATH]);

  await tick(1_000);
  expect(asked, "read again every interval").toEqual([SYSTEM_RESOURCES_PATH, SYSTEM_RESOURCES_PATH]);

  reply = () => new Response(JSON.stringify({ error: "no" }), { status: 401, headers: { "content-type": "application/json" } });
  await tick(1_000);
  expect(shown().dataset.status, "a refusal: nothing to read here").toBe("none");
  await tick(5_000);
  expect(asked, "and never asked again").toHaveLength(3);

  await act(async () => { root.unmount(); });
});
