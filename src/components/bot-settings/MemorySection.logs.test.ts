// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryOverview } from "@/lib/memory";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  fetchMemoryDoc: vi.fn(),
  saveMemoryDoc: vi.fn(),
  revertMemoryChange: vi.fn(),
  tidyMemoryNow: vi.fn(),
  deleteMemoryDoc: vi.fn(),
  journal: [] as unknown[],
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
  fetchMemoryJournal: async () => fixture.journal,
  revertMemoryChange: (...args: unknown[]) => fixture.revertMemoryChange(...args),
  tidyMemoryNow: (...args: unknown[]) => fixture.tidyMemoryNow(...args),
  deleteMemoryDoc: (...args: unknown[]) => fixture.deleteMemoryDoc(...args),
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
  fixture.revertMemoryChange.mockReset();
  fixture.tidyMemoryNow.mockReset();
  fixture.deleteMemoryDoc.mockReset();
  fixture.journal = [{ id: "r1", at: 0, botId: "scout", path: LOG, actor: "person", via: "ui", kind: "edited", beforeHash: "a", afterHash: "b", diff: "", added: 0, removed: 1, canRevert: true }];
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

  it("does not repeat your own lines when the first reply never arrived", async () => {
    const edited = `${WRONG}${RIGHT}- my own note\n`;
    fixture.saveMemoryDoc
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockResolvedValueOnce(changed(edited, "h2"))
      .mockResolvedValueOnce(saved(edited, "h2"));

    await type(edited);
    await click(t("memory.save"));
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc).toHaveBeenCalledTimes(2);
    expect(button(t("memory.save"))!.disabled).toBe(true);
    expect(textarea().value).toBe(edited);
  });
});

describe("typing while something else is running", () => {
  const later = (mock: ReturnType<typeof vi.fn>) => {
    let resolve!: (value: unknown) => void;
    mock.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    return (value: unknown) => act(async () => resolve(value));
  };

  it("is kept when an Undo finishes", async () => {
    const reply = later(fixture.revertMemoryChange);
    await click(t("memory.undo"));
    await type(RIGHT);
    await reply({ ok: true, text: WRONG, hash: "h9", overview });

    expect(textarea().value).toBe(RIGHT);
  });

  it("is kept when a tidy-up finishes", async () => {
    const reply = later(fixture.tidyMemoryNow);
    await click(t("memory.upkeep.tidyNow"));
    await type(RIGHT);
    await reply({ report: {}, overview });

    expect(textarea().value).toBe(RIGHT);
  });

  it("is kept when the file is read again as the panel comes back", async () => {
    const show = (active: boolean) => act(async () => root.render(createElement(MemorySection, { bot, active, onToggle: vi.fn() })));
    await show(false);
    const reply = later(fixture.fetchMemoryDoc);
    await show(true);
    await type(RIGHT);
    await reply({ path: LOG, text: WRONG + RIGHT, hash: "h1", exists: true });

    expect(textarea().value).toBe(RIGHT);
  });
});

describe("telling your unsent lines from the bot's", () => {
  it("does not swallow a bot line that starts like your unfinished one", async () => {
    const unfinished = `${WRONG}${RIGHT}- `;
    fixture.saveMemoryDoc
      .mockResolvedValueOnce(changed(WRONG + RIGHT + ADDED, "h2"))
      .mockResolvedValueOnce(saved("merged", "h3"));

    await type(unfinished);
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls[1][2]).toBe(`${unfinished}\n${ADDED}`);
  });

  it("does not bring back a line you removed when that save never landed", async () => {
    fixture.saveMemoryDoc
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockResolvedValueOnce(changed(WRONG + RIGHT + ADDED, "h2"))
      .mockResolvedValueOnce(saved(WRONG + ADDED, "h3"));

    await type(WRONG);
    await click(t("memory.save"));
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls[2][2]).toBe(WRONG + ADDED);
  });

  it("does not repeat lines from a lost reply after you typed more", async () => {
    const first = `${WRONG}${RIGHT}- my note\n`;
    const second = `${first}- and another\n`;
    fixture.saveMemoryDoc
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockResolvedValueOnce(changed(first + ADDED, "h2"))
      .mockResolvedValueOnce(saved(second + ADDED, "h3"));

    await type(first);
    await click(t("memory.save"));
    await type(second);
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls[2][2]).toBe(second + ADDED);
  });
});

describe("saves whose reply never arrived", () => {
  const BASE = WRONG + RIGHT;
  const MINE = `${BASE}- my note\n`;
  const MORE = `${MINE}- and another\n`;
  const lost = new Error("Failed to fetch");
  const sent = (call: number) => fixture.saveMemoryDoc.mock.calls[call][2];
  const save = () => click(t("memory.save"));

  it("keeps a bot line that was merged into the save that got no reply", async () => {
    fixture.saveMemoryDoc
      .mockResolvedValueOnce(changed(BASE + ADDED, "h2"))
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce(changed(MINE + ADDED, "h3"))
      .mockResolvedValueOnce(saved(MINE + ADDED, "h3"));

    await type(MINE);
    await save();
    expect(textarea().value).toBe(MINE + ADDED);
    await save();

    expect(sent(fixture.saveMemoryDoc.mock.calls.length - 1)).toBe(MINE + ADDED);
  });

  it("does not repeat a merged bot line when that save never landed", async () => {
    fixture.saveMemoryDoc
      .mockResolvedValueOnce(changed(BASE + ADDED, "h2"))
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce(saved(MINE + ADDED, "h3"));

    await type(MINE);
    await save();
    await save();

    expect(fixture.saveMemoryDoc.mock.calls[2]).toEqual(["scout", LOG, MINE + ADDED, "h2"]);
  });

  it("remembers an earlier save that landed after a later one failed", async () => {
    fixture.saveMemoryDoc
      .mockRejectedValueOnce(lost)
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce(changed(MINE, "h2"))
      .mockResolvedValueOnce(saved(MORE, "h3"));

    await type(MINE);
    await save();
    await type(MORE);
    await save();
    await save();

    expect(sent(3)).toBe(MORE);
  });

  it("does not bring back a line you replaced after it had landed", async () => {
    const replaced = `${BASE}- my better note\n`;
    fixture.saveMemoryDoc
      .mockRejectedValueOnce(lost)
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce(changed(MINE + ADDED, "h2"))
      .mockResolvedValueOnce(saved(replaced + ADDED, "h3"));

    await type(MINE);
    await save();
    await type(replaced);
    await save();
    await save();

    expect(sent(3)).toBe(replaced + ADDED);
  });
});

describe("a reply that arrives late", () => {
  const later = (mock: ReturnType<typeof vi.fn>) => {
    let resolve!: (value: unknown) => void;
    mock.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    return (value: unknown) => act(async () => resolve(value));
  };

  it("from a re-read does not replace the file you switched to", async () => {
    const show = (active: boolean) => act(async () => root.render(createElement(MemorySection, { bot, active, onToggle: vi.fn() })));
    await show(false);
    const reply = later(fixture.fetchMemoryDoc);
    await show(true);
    await click(t("memory.backToIndex"));
    await type("- my index draft\n");
    await reply({ path: LOG, text: WRONG + RIGHT, hash: "h1", exists: true });

    expect(textarea().value).toBe("- my index draft\n");
  });

  it("from a re-read does not put older text over a save made meanwhile", async () => {
    const show = (active: boolean) => act(async () => root.render(createElement(MemorySection, { bot, active, onToggle: vi.fn() })));
    await show(false);
    const reply = later(fixture.fetchMemoryDoc);
    fixture.saveMemoryDoc.mockResolvedValueOnce(saved(RIGHT, "h2"));
    await show(true);
    await type(RIGHT);
    await click(t("memory.save"));
    await reply({ path: LOG, text: WRONG + RIGHT, hash: "h1", exists: true });

    expect(textarea().value).toBe(RIGHT);
  });

  it("from an Undo does not put older text over a newer save", async () => {
    const reply = later(fixture.revertMemoryChange);
    fixture.saveMemoryDoc.mockResolvedValueOnce(saved(RIGHT, "h2"));
    await click(t("memory.undo"));
    await type(RIGHT);
    await click(t("memory.save"));
    await reply({ ok: true, text: WRONG, hash: "h0", overview });

    expect(textarea().value).toBe(RIGHT);
  });
});

describe("a late reply after you saved and then saved the old text again", () => {
  const later = (mock: ReturnType<typeof vi.fn>) => {
    let resolve!: (value: unknown) => void;
    mock.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    return (value: unknown) => act(async () => resolve(value));
  };
  const saveThereAndBack = async () => {
    fixture.saveMemoryDoc
      .mockResolvedValueOnce(saved(RIGHT, "h2"))
      .mockResolvedValueOnce(saved(WRONG + RIGHT, "h1"));
    for (const text of [RIGHT, WRONG + RIGHT]) {
      await type(text);
      await click(t("memory.save"));
    }
  };
  const between = { path: LOG, text: RIGHT, hash: "h2", exists: true };

  it("does not apply a re-read", async () => {
    const show = (active: boolean) => act(async () => root.render(createElement(MemorySection, { bot, active, onToggle: vi.fn() })));
    await show(false);
    const reply = later(fixture.fetchMemoryDoc);
    await show(true);
    await saveThereAndBack();
    await reply(between);

    expect(textarea().value).toBe(WRONG + RIGHT);
  });

  it("does not apply a tidy-up's re-read", async () => {
    const reply = later(fixture.tidyMemoryNow);
    await click(t("memory.upkeep.tidyNow"));
    await saveThereAndBack();
    fixture.fetchMemoryDoc.mockResolvedValueOnce(between);
    await reply({ report: {}, overview });

    expect(textarea().value).toBe(WRONG + RIGHT);
  });
});

describe("switching files during a save", () => {
  const fileRow = () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("2026-12-08.md"))!;

  it("waits for the reply, so it can only reach the file it was for", async () => {
    let resolve!: (value: unknown) => void;
    fixture.saveMemoryDoc.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await type(RIGHT);
    await click(t("memory.save"));

    expect(fileRow().disabled).toBe(true);
    expect(button(t("memory.backToIndex"))!.disabled).toBe(true);
    await click(t("memory.backToIndex"));
    expect(textarea().value).toBe(RIGHT);

    await act(async () => resolve(saved(RIGHT, "h2")));
    expect(fileRow().disabled).toBe(false);
    await click(t("memory.backToIndex"));
    expect(textarea().getAttribute("aria-label")).toBe(t("memory.botMemory"));
  });
});

describe("a blank line the bot added", () => {
  it("stays in the merged save", async () => {
    fixture.saveMemoryDoc
      .mockResolvedValueOnce(changed(`${WRONG}${RIGHT}\n${ADDED}`, "h2"))
      .mockResolvedValueOnce(saved("merged", "h3"));

    await type(RIGHT);
    await click(t("memory.save"));

    expect(fixture.saveMemoryDoc.mock.calls[1][2]).toBe(`${RIGHT}\n${ADDED}`);
  });
});

describe("a file being read while you carry on", () => {
  const NEWER = WRONG + RIGHT + ADDED;
  const later = (mock: ReturnType<typeof vi.fn>) => {
    let resolve!: (value: unknown) => void;
    mock.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    return (value: unknown) => act(async () => resolve(value));
  };
  const logDoc = (text: string, hash: string) => ({ path: LOG, text, hash, exists: true });
  const clickLogRow = () => act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("2026-12-08.md"))!.click());
  const show = (active: boolean) => act(async () => root.render(createElement(MemorySection, { bot, active, onToggle: vi.fn() })));

  it("keeps what you typed while it loaded", async () => {
    const reply = later(fixture.fetchMemoryDoc);
    await clickLogRow();
    await type(RIGHT);
    await reply(logDoc(NEWER, "h5"));

    expect(textarea().value).toBe(RIGHT);
  });

  it("does not replace your text once you have saved", async () => {
    const read = later(fixture.fetchMemoryDoc);
    const write = later(fixture.saveMemoryDoc);
    await type(RIGHT);
    await clickLogRow();
    await click(t("memory.save"));
    await read(logDoc(NEWER, "h5"));
    expect(textarea().value).toBe(RIGHT);
    await write(saved(RIGHT, "h2"));

    expect(textarea().value).toBe(RIGHT);
  });

  it("shows the newest read when an older one answers first", async () => {
    await show(false);
    const older = later(fixture.fetchMemoryDoc);
    await show(true);
    await show(false);
    const newest = later(fixture.fetchMemoryDoc);
    await show(true);
    await older(logDoc(RIGHT, "h4"));
    await newest(logDoc(NEWER, "h5"));

    expect(textarea().value).toBe(NEWER);
  });

  it("does not turn the open file into the new topic's draft", async () => {
    const reply = later(fixture.fetchMemoryDoc);
    const name = host.querySelector<HTMLInputElement>(`input[aria-label="${t("memory.newTopicLabel")}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "clients");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(t("memory.newTopic"));
    await type(RIGHT);
    await reply({ path: "memory/clients.md", text: "", hash: "h0", exists: false });

    expect(textarea().getAttribute("aria-label")).toBe(t("memory.fileLabel", { path: LOG }));
    expect(textarea().value).toBe(RIGHT);
  });
});

describe("a click while something else is still running", () => {
  const deferred = (mock: ReturnType<typeof vi.fn>) => {
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    mock.mockImplementationOnce(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
    return { reply: (value: unknown) => act(async () => resolve(value)), fail: () => act(async () => reject(new Error("Failed to fetch"))) };
  };
  const index = { path: "MEMORY.md", text: "- index\n", hash: "i1", exists: true };
  const show = (active: boolean) => act(async () => root.render(createElement(MemorySection, { bot, active, onToggle: vi.fn() })));
  const label = () => textarea().getAttribute("aria-label");
  const clickLogRow = () => act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("2026-12-08.md"))!.click());

  it("keeps a draft when an earlier delete finishes", async () => {
    window.confirm = () => true;
    const gone = deferred(fixture.deleteMemoryDoc);
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("memory.deleteFile", { name: "2026-12-08.md" })}"]`)!.click());
    await click(t("memory.backToIndex"));
    await type("- my index draft\n");
    await gone.reply({ overview });

    expect(textarea()?.value).toBe("- my index draft\n");
  });

  it("opens the file even if an Undo redraws the old one first", async () => {
    const read = deferred(fixture.fetchMemoryDoc);
    fixture.revertMemoryChange.mockResolvedValueOnce({ ok: true, text: WRONG, hash: "h9", overview });
    await click(t("memory.backToIndex"));
    await click(t("memory.undo"));
    await read.reply(index);

    expect(label()).toBe(t("memory.botMemory"));
  });

  it("opens the file even if the panel is hidden and shown meanwhile", async () => {
    const read = deferred(fixture.fetchMemoryDoc);
    await click(t("memory.backToIndex"));
    await show(false);
    await show(true);
    await read.reply(index);

    expect(label()).toBe(t("memory.botMemory"));
  });

  it("still shows MEMORY.md if a file clicked during the first load fails", async () => {
    act(() => root.unmount());
    root = createRoot(host);
    const first = deferred(fixture.fetchMemoryDoc);
    await show(true);
    const clicked = deferred(fixture.fetchMemoryDoc);
    await clickLogRow();
    await clicked.fail();
    await first.reply(index);

    expect(label()).toBe(t("memory.botMemory"));
  });
});
