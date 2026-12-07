// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory")>();
  return { ...actual, fetchMemoryCapacity: vi.fn() };
});

import { fetchMemoryCapacity, publishMemoryCapacity, type MemoryCapacity, type MemoryOverview } from "@/lib/memory";
import { loadLocale, setLocale } from "@/lib/i18n";
import { MemoryLimitMark, useMemoryLimitLabel } from "./MemoryLimitMark";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const overview = (truncated: boolean): MemoryOverview => ({
  botId: "coolify",
  workspacePath: "/w",
  index: {
    lines: truncated ? 51 : 40,
    bytes: truncated ? 28_000 : 2_000,
    maxLines: 200,
    maxBytes: 24_000,
    loadedLines: truncated ? 51 : 40,
    loadedBytes: truncated ? 24_000 : 2_000,
    truncated,
    hash: "h",
  } satisfies MemoryCapacity,
  topics: [],
  logs: [],
});

function Probe({ botId }: { botId: string }) {
  const label = useMemoryLimitLabel(botId, false, false);
  return label ? createElement(MemoryLimitMark, { label }) : createElement("span", { "data-memory-ok": "" });
}

let host: HTMLDivElement;
let root: Root;

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(fetchMemoryCapacity).mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setLocale("en");
});

it("shows the red mark only once memory is past the limit", async () => {
  vi.mocked(fetchMemoryCapacity).mockResolvedValue({ index: overview(true).index });
  await act(async () => { root.render(createElement(Probe, { botId: "coolify" })); });
  await settle();
  expect(host.querySelector("[data-memory-limit]")).not.toBeNull();
  expect(host.querySelector("[data-memory-limit]")?.getAttribute("aria-label")).toContain("not being loaded");

  vi.mocked(fetchMemoryCapacity).mockResolvedValue({ index: overview(false).index });
  await act(async () => { root.render(createElement(Probe, { botId: "other" })); });
  await settle();
  expect(host.querySelector("[data-memory-limit]")).toBeNull();
  expect(host.querySelector("[data-memory-ok]")).not.toBeNull();
});

it("does not ask a placed bot", async () => {
  await act(async () => { root.render(createElement(Probe, { botId: "cloud:abc" })); });
  await settle();
  expect(fetchMemoryCapacity).not.toHaveBeenCalled();
  expect(host.querySelector("[data-memory-limit]")).toBeNull();
});

it("derives the warning in the active language instead of keeping the fetched one", async () => {
  vi.mocked(fetchMemoryCapacity).mockResolvedValue({ index: overview(true).index });
  await act(async () => { root.render(createElement(Probe, { botId: "coolify" })); });
  await settle();
  expect(host.querySelector("[data-memory-limit]")?.getAttribute("aria-label")).toContain("not being loaded");
  await act(async () => { await loadLocale("it"); });
  expect(host.querySelector("[data-memory-limit]")?.getAttribute("aria-label")).toContain("Il resto non viene caricato");
});

it("refreshes when a memory mutation publishes the capacity the server returned", async () => {
  vi.mocked(fetchMemoryCapacity).mockResolvedValue({ index: overview(true).index });
  await act(async () => { root.render(createElement(Probe, { botId: "coolify" })); });
  await settle();
  expect(host.querySelector("[data-memory-limit]")).not.toBeNull();
  act(() => publishMemoryCapacity("coolify", overview(false).index));
  expect(host.querySelector("[data-memory-limit]")).toBeNull();
  expect(vi.mocked(fetchMemoryCapacity)).toHaveBeenCalledTimes(1);
  act(() => publishMemoryCapacity("coolify", overview(true).index));
  expect(host.querySelector("[data-memory-limit]")).not.toBeNull();
});

it("keeps a capacity published by a mutation when the older initial fetch fails afterwards", async () => {
  let rejectFetch!: (cause: unknown) => void;
  vi.mocked(fetchMemoryCapacity).mockReturnValue(new Promise((_, reject) => { rejectFetch = reject; }));
  await act(async () => { root.render(createElement(Probe, { botId: "coolify" })); });
  await settle();
  act(() => publishMemoryCapacity("coolify", overview(true).index));
  expect(host.querySelector("[data-memory-limit]")).not.toBeNull();
  rejectFetch(new Error("old fetch failed"));
  await settle();
  expect(host.querySelector("[data-memory-limit]")).not.toBeNull();
});

it("sizes a clickable mark like the other header controls and keeps the icon small", async () => {
  await act(async () => { root.render(createElement(MemoryLimitMark, { label: "memory full", onOpen: () => {} })); });
  const mark = host.querySelector("button[data-memory-limit]");
  expect(mark).not.toBeNull();
  expect(mark!.className.split(/\s+/)).toEqual(expect.arrayContaining(["size-9", "touch:size-11", "items-center", "justify-center"]));
});
