// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryOverview } from "@/lib/memory";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  fetchMemoryDoc: vi.fn(),
  saveMemoryDoc: vi.fn(),
}));

const LOG = "memory/log/2026-12-08.md";
const overview: MemoryOverview = {
  botId: "scout",
  workspacePath: "/tmp/scout",
  index: { lines: 1, bytes: 4, maxLines: 200, maxBytes: 24_000, loadedLines: 1, loadedBytes: 4, truncated: false, hash: "index-hash" },
  topics: [],
  logs: [{ path: LOG, name: "2026-12-08.md", bytes: 60, modifiedAt: 0 }],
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
  fetchMemoryOverview: async () => overview,
  fetchMemoryJournal: async () => [],
  fetchMemoryDoc: (...args: unknown[]) => fixture.fetchMemoryDoc(...args),
  saveMemoryDoc: (...args: unknown[]) => fixture.saveMemoryDoc(...args),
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

const WRONG = "- 05:10 · my GitHub is read-only\n";
const RIGHT = "- 05:12 · posted the comment\n";
const ADDED = "- 05:20 · added while editing\n";

let host: HTMLDivElement;
let root: Root;

const textarea = () => host.querySelector("textarea")!;
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent === label);
const saved = (text: string, hash: string) => ({ ok: true, doc: { path: LOG, text, hash, exists: true }, overview });
const changed = (current: string, currentHash: string) => ({ ok: false, conflict: true, current, currentHash });

async function type(value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea(), value);
    textarea().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const click = (label: string) => act(async () => button(label)!.click());

beforeEach(async () => {
  setLocale("en");
  fixture.saveMemoryDoc.mockReset();
  fixture.fetchMemoryDoc.mockReset();
  fixture.fetchMemoryDoc.mockImplementation(async (_bot: string, path: string) =>
    path === LOG ? { path, text: WRONG + RIGHT, hash: "h1", exists: true } : { path, text: "", hash: "i1", exists: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(MemorySection, { bot, active: true, onToggle: vi.fn() })));
  await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("2026-12-08.md"))!.click());
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("editing a daily log", () => {
  it("removes a wrong line and saves the rest", async () => {
    expect(textarea().readOnly).toBe(false);
    fixture.saveMemoryDoc.mockResolvedValue(saved(RIGHT, "h2"));

    await type(RIGHT);
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls).toEqual([["scout", LOG, RIGHT, "h1"]]);
    expect(textarea().value).toBe(RIGHT);
  });

  it("keeps the lines the bot added while you were editing, each on its own line", async () => {
    const edited = RIGHT.trimEnd();
    fixture.saveMemoryDoc
      .mockResolvedValueOnce(changed(WRONG + RIGHT + ADDED, "h2"))
      .mockResolvedValueOnce(saved(RIGHT + ADDED, "h3"));

    await type(edited);
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls[1]).toEqual(["scout", LOG, RIGHT + ADDED, "h2"]);
    expect(textarea().value).toBe(RIGHT + ADDED);
    expect(host.textContent).not.toContain("changed this file");
  });

  it("counts only what arrived since the last save as added", async () => {
    fixture.saveMemoryDoc.mockResolvedValueOnce(saved(RIGHT, "h2"));
    await type(RIGHT);
    await click(t("memory.save"));

    fixture.saveMemoryDoc
      .mockResolvedValueOnce(changed(RIGHT + ADDED, "h3"))
      .mockResolvedValueOnce(saved(ADDED, "h4"));
    await type("");
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls[2]).toEqual(["scout", LOG, ADDED, "h3"]);
  });

  it("saves nothing and offers no overwrite when earlier lines changed", async () => {
    fixture.saveMemoryDoc.mockResolvedValue(changed(RIGHT + ADDED, "h2"));

    await type(RIGHT);
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Nothing has been saved.");
    expect(button(t("memory.reload"))).toBeDefined();
    expect(button(t("memory.overwrite"))).toBeUndefined();
    expect(textarea().value).toBe(RIGHT);
  });
});

describe("a slow or lost save", () => {
  const pending = () => {
    let resolve!: (value: unknown) => void;
    fixture.saveMemoryDoc.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    return (value: unknown) => act(async () => resolve(value));
  };

  it("locks the editor so nothing typed meanwhile is thrown away", async () => {
    const reply = pending();
    await type(RIGHT);
    await click(t("memory.save"));

    expect(textarea().readOnly).toBe(true);
    await reply(saved(RIGHT, "h2"));
    expect(textarea().readOnly).toBe(false);
  });

  it("leaves the file you switched to alone", async () => {
    const reply = pending();
    await type(RIGHT);
    await click(t("memory.save"));
    await click(t("memory.backToIndex"));
    await reply(saved(RIGHT, "h2"));

    expect(textarea().getAttribute("aria-label")).toBe(t("memory.botMemory"));
    expect(textarea().value).toBe("");
  });

  it("does not show one file's conflict over another", async () => {
    const reply = pending();
    await type(RIGHT);
    await click(t("memory.save"));
    await click(t("memory.backToIndex"));
    await reply(changed(ADDED, "h2"));

    expect(host.textContent).not.toContain("changed this file");
  });

  it("does not repeat your own lines when the first reply never arrived", async () => {
    const edited = `${WRONG}${RIGHT}- my own note\n`;
    fixture.saveMemoryDoc
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockResolvedValueOnce(changed(edited, "h2"))
      .mockResolvedValueOnce(saved(edited, "h2"));

    await type(edited);
    await click(t("memory.save"));
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls[2]).toEqual(["scout", LOG, edited, "h2"]);
  });
});
