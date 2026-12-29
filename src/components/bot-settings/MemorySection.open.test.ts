// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryOverview } from "@/lib/memory";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ canOpenHere: true as boolean | undefined }));

const overview: MemoryOverview = {
  botId: "scout",
  workspacePath: "/home/maus/.openmausbot/workspaces/scout",
  index: { lines: 1, bytes: 4, maxLines: 200, maxBytes: 24_000, loadedLines: 1, loadedBytes: 4, truncated: false, hash: "i1" },
  topics: [],
  logs: [],
};

vi.mock("../DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: { homeDir: undefined, platform: "other" } } }),
}));
vi.mock("@/state/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/api")>()),
  api: vi.fn(async () => ({})),
}));
vi.mock("../bot-panel/MemoryText", () => ({ ThreadMemoryCard: () => null }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/interface-mode")>()),
  useAdvancedMode: () => false,
  readAdvancedMode: () => false,
}));
vi.mock("./use-memory-upkeep-status", () => ({
  useMemoryUpkeepStatus: () => ({ status: null, readError: null, reload: vi.fn(async () => {}) }),
}));
vi.mock("@/state/store-select", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store-select")>()),
  useStoreSelector: (select: (state: unknown) => unknown) => select({ config: {} }),
  useStoreDispatch: () => vi.fn(),
}));
vi.mock("@/lib/memory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/memory")>()),
  fetchMemoryOverview: async () => ({ ...overview, canOpenHere: fixture.canOpenHere }),
  fetchMemoryJournal: async () => [],
  fetchMemoryDoc: async (_bot: string, path: string) => ({ path, text: "note", hash: "i1", exists: true }),
}));

const { setLocale, t } = await import("@/lib/i18n");
const { MemorySection } = await import("./MemorySection");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = {
  id: "scout",
  name: "Scout",
  memoryEnabled: true,
  memoryUpkeep: true,
  modelSelection: { instanceId: "openrouter", model: "vendor/auto" },
} as unknown as Bot;

let host: HTMLDivElement;
let root: Root;

const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
const shown = () => [button(t("memory.openObsidian")), button(t("memory.showFileManager"))].map(Boolean);
const mount = () => act(async () => root.render(createElement(MemorySection, { bot, active: true, onToggle: vi.fn() })));

beforeEach(() => {
  setLocale("en");
  fixture.canOpenHere = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Open in Obsidian and Show in the file manager", () => {
  it("are offered when the server says it can open the folder for this page", async () => {
    await mount();
    expect(shown()).toEqual([true, true]);
  });

  it("are not offered when the server says it cannot, and the path is still shown", async () => {
    fixture.canOpenHere = false;
    await mount();
    expect(shown()).toEqual([false, false]);
    expect(host.textContent).toContain("/home/maus/.openmausbot/workspaces/scout");
  });

  it("are not offered by a server that does not say", async () => {
    fixture.canOpenHere = undefined;
    await mount();
    expect(shown()).toEqual([false, false]);
  });
});
