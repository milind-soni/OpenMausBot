// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryOverview } from "@/lib/memory";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  fetchMemoryOverview: vi.fn(),
  fetchMemoryJournal: vi.fn(),
  fetchMemoryDoc: vi.fn(),
}));

vi.mock("../DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: { homeDir: undefined, platform: "other" } } }),
}));
vi.mock("../bot-panel/MemoryText", () => ({
  ThreadMemoryCard: () => null,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  api: vi.fn(async () => ({})),
}));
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
  fetchMemoryOverview: (...args: unknown[]) => fixture.fetchMemoryOverview(...args),
  fetchMemoryJournal: (...args: unknown[]) => fixture.fetchMemoryJournal(...args),
  fetchMemoryDoc: (...args: unknown[]) => fixture.fetchMemoryDoc(...args),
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

const overview: MemoryOverview = {
  botId: "scout",
  workspacePath: "/tmp/scout",
  index: {
    lines: 10,
    bytes: 400,
    maxLines: 200,
    maxBytes: 24_000,
    loadedLines: 10,
    loadedBytes: 400,
    truncated: false,
    hash: "index-hash",
  },
  topics: [],
  logs: [],
};

let host: HTMLDivElement;
let root: Root;

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
  descriptor.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("MemorySection new-topic IME guard", () => {
  beforeEach(() => {
    setLocale("en");
    fixture.fetchMemoryOverview.mockReset();
    fixture.fetchMemoryJournal.mockReset();
    fixture.fetchMemoryDoc.mockReset();
    fixture.fetchMemoryOverview.mockResolvedValue(overview);
    fixture.fetchMemoryJournal.mockResolvedValue([]);
    fixture.fetchMemoryDoc.mockResolvedValue({ path: "memory/clients.md", text: "", hash: "doc-hash", exists: false });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("ignores Enter while IME composition is active (isComposing or keyCode 229) and submits on plain Enter", async () => {
    await act(async () => {
      root.render(createElement(MemorySection, { bot, active: true, onToggle: vi.fn() }));
    });
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${t("memory.newTopicLabel")}"]`);
    expect(input).not.toBeNull();
    fixture.fetchMemoryDoc.mockClear();

    await act(async () => {
      setInputValue(input!, "clients");
    });

    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    });
    expect(fixture.fetchMemoryDoc).not.toHaveBeenCalled();
    expect(input!.value).toBe("clients");

    await act(async () => {
      const webkitImeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(webkitImeEnter, "keyCode", { value: 229 });
      input!.dispatchEvent(webkitImeEnter);
    });
    expect(fixture.fetchMemoryDoc).not.toHaveBeenCalled();
    expect(input!.value).toBe("clients");

    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(fixture.fetchMemoryDoc).toHaveBeenCalledWith("scout", "memory/clients.md");
    expect(input!.value).toBe("");
  });
});
