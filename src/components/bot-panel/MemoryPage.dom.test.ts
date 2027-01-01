// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, config: {} }, dispatch: vi.fn() }) };
});

const { MemoryPage } = await import("./pages");
const { AUTOSAVE_MS } = await import("./MemoryText");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bot = (threadId: string, extra: Partial<Bot> = {}) => ({ id: "counsel", threadId, name: "Counsel", title: "", description: "", notifications: true, color: "green",
  unread: false, messages: [], modelSelection: { instanceId: "x", model: "x" }, ...extra }) as unknown as Bot;
const files: Record<string, string> = {};
const scoped = new Set<string>();
let review: { token: string; changed: string[] } | null = null;
const puts: Array<{ url: string; text: string; expectedHash?: string }> = [];
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const hash = (text: string) => `h${text.length}:${text.split("\n").length}`;
const threadOf = (url: URL) => /\/memory\/thread\/([\w-]+)$/.exec(url.pathname)?.[1];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  puts.length = 0;
  for (const key of Object.keys(files)) delete files[key];
  scoped.clear();
  review = null;
  files["MEMORY.md"] = "- Prefers short replies.\n";
  // The memory routes with their hash check: a save against a stale hash is a 409 with the file as it is now.
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://x");
    const thread = threadOf(url);
    const path = thread ? `memory/threads/${thread}.md` : url.searchParams.get("path") ?? "MEMORY.md";
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { path?: string; text: string; expectedHash?: string };
      const target = body.path ?? path;
      puts.push({ url: url.pathname, text: body.text, expectedHash: body.expectedHash });
      const current = files[target] ?? "";
      if (body.expectedHash !== hash(current)) return reply(409, { error: "conflict", current, currentHash: hash(current) });
      files[target] = body.text;
      return reply(200, { path: target, text: body.text, hash: hash(body.text), exists: true, scoped: Boolean(thread && scoped.has(thread)), overview: {} });
    }
    if (url.pathname.endsWith("/memory/reviewed")) { review = null; return reply(200, { ok: true, lendingReview: false }); }
    if (url.pathname.endsWith("/memory")) return reply(200, { topics: [], logs: [], ...(review ? { lendingReview: review } : {}) });
    const text = files[path] ?? "";
    return reply(200, { path, text, hash: hash(text), exists: path in files, ...(thread ? { scoped: scoped.has(thread) } : {}) });
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
const show = async (shown: Bot) => {
  await act(async () => root.render(createElement(MemoryPage, { bot: shown, derived: {} as never })));
  await settle();
};
const field = (scope: string) => host.querySelector<HTMLTextAreaElement>(`[data-memory-scope="${scope}"] textarea`);
const type = (scope: string, text: string) => act(() => {
  const element = field(scope)!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(element, text);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const autosave = async () => {
  await act(async () => { vi.advanceTimersByTime(AUTOSAVE_MS + 10); });
  await settle();
};

it("offers Memory by job and automatically saves Everywhere in the main conversation", async () => {
  await show(bot("main"));
  expect(field("thread")).toBeNull();
  expect(field("everywhere")?.value).toBe("- Prefers short replies.\n");
  expect([...host.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Memory by job"]);
  await type("everywhere", "- Prefers short replies.\n- Works from Pune.\n");
  expect(puts).toEqual([]);
  await autosave();
  expect(puts).toEqual([{ url: "/api/bots/counsel/memory/file", text: "- Prefers short replies.\n- Works from Pune.\n", expectedHash: hash("- Prefers short replies.\n") }]);
  expect(host.textContent).toContain("Saved");
});

it("shows This thread above Everywhere in a conversation that keeps its own notes, and saves each to its own file", async () => {
  scoped.add("acme");
  files["memory/threads/acme.md"] = "- 2026-11-22 · Acme: NDA, 2-year term\n";
  await show(bot("acme"));
  const scopes = [...host.querySelectorAll("[data-memory-scope]")].map((element) => element.getAttribute("data-memory-scope"));
  expect(scopes).toEqual(["thread", "everywhere"]);
  expect(host.textContent).toContain("This thread");
  expect(host.textContent).toContain("Everywhere");
  await type("thread", "- 2026-11-22 · Acme: NDA, 3-year term\n");
  await autosave();
  expect(puts.map((put) => put.url)).toEqual(["/api/bots/counsel/memory/thread/acme"]);
  expect(files["memory/threads/acme.md"]).toBe("- 2026-11-22 · Acme: NDA, 3-year term\n");
  expect(files["MEMORY.md"]).toBe("- Prefers short replies.\n");
});

it("keeps what the person typed and what the bot wrote meanwhile", async () => {
  await show(bot("main"));
  files["MEMORY.md"] = "- Prefers short replies.\n- Counterparty is Supermouse Ltd\n";
  await type("everywhere", "- Prefers long replies.\n- Signing on Friday\n");
  await autosave();
  const both = "- Prefers long replies.\n- Signing on Friday\n- Counterparty is Supermouse Ltd\n";
  expect(field("everywhere")?.value).toBe(both);
  expect(files["MEMORY.md"]).toBe(both);
  expect(host.textContent).toContain("Saved");
});

it("keeps words typed while a save meets the bot's change, and the caret beside them", async () => {
  await show(bot("main"));
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let release = () => {};
  vi.mocked(fetch).mockImplementationOnce(async (...args) => {
    const response = await answer(...args);
    await new Promise<void>((resolve) => { release = resolve; });
    return response;
  });
  field("everywhere")!.focus();
  files["MEMORY.md"] = "- The bot's new first note\n- Prefers short replies.\n";
  await type("everywhere", "- Prefers short replies.\n- Signing");
  await autosave();
  await type("everywhere", "- Prefers short replies.\n- Signing on Friday");
  field("everywhere")!.setSelectionRange(9, 9);
  release();
  await settle();
  const both = "- The bot's new first note\n- Prefers short replies.\n- Signing on Friday";
  expect(field("everywhere")?.value).toBe(both);
  expect(field("everywhere")!.selectionStart).toBe(both.indexOf("- Prefers") + 9);
  await autosave();
  expect(files["MEMORY.md"]).toBe(both);
});

it("saves one draft at a time, so its own earlier save is never taken for the bot's change", async () => {
  await show(bot("main"));
  const answer = vi.mocked(fetch).getMockImplementation()!;
  const waiting: Array<() => void> = [];
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const response = await answer(input, init);
    if (init?.method === "PUT") await new Promise<void>((resolve) => { waiting.push(resolve); });
    return response;
  });
  const release = async () => {
    for (const resolve of waiting.splice(0)) resolve();
    await settle();
  };
  await type("everywhere", "- Prefers short replies.\n- Sign");
  await autosave();
  await type("everywhere", "- Prefers short replies.\n- Signing on Fri");
  await autosave();
  await act(async () => { field("everywhere")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await release();
  expect(waiting).toHaveLength(1);
  await type("everywhere", "- Prefers short replies.\n- Signing on Friday");
  await release();
  await autosave();
  await release();
  expect(field("everywhere")?.value).toBe("- Prefers short replies.\n- Signing on Friday");
  expect(files["MEMORY.md"]).toBe("- Prefers short replies.\n- Signing on Friday");
});

it("knows its own draft again when the answer to that save got lost", async () => {
  await show(bot("main"));
  const answer = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementationOnce(async (...args) => {
    await answer(...args);
    throw new TypeError("Failed to fetch");
  });
  await type("everywhere", "- Prefers short replies.\n- Signing on Fri");
  await autosave();
  expect(files["MEMORY.md"]).toBe("- Prefers short replies.\n- Signing on Fri");
  await type("everywhere", "- Prefers short replies.\n- Signing on Friday");
  await autosave();
  expect(field("everywhere")?.value).toBe("- Prefers short replies.\n- Signing on Friday");
  expect(files["MEMORY.md"]).toBe("- Prefers short replies.\n- Signing on Friday");
});

it("saves both when the panel closes right after typing", async () => {
  await show(bot("main"));
  files["MEMORY.md"] = "- Prefers short replies.\n- Counterparty is Supermouse Ltd\n";
  await type("everywhere", "- Prefers short replies.\n- Signing on Friday\n");
  act(() => root.render(null));
  await settle();
  expect(files["MEMORY.md"]).toBe("- Prefers short replies.\n- Counterparty is Supermouse Ltd\n- Signing on Friday\n");
});

it("keeps the typed text and says so when the file never stops changing", async () => {
  await show(bot("main"));
  let writes = 0;
  const answer = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (init?.method === "PUT") files["MEMORY.md"] += `- Note ${writes += 1}\n`;
    return answer(input, init);
  });
  await type("everywhere", "- Prefers short replies.\n- Signing on Friday\n");
  await autosave();
  expect(writes).toBe(3);
  expect(field("everywhere")?.value).toContain("- Signing on Friday\n");
  expect(host.textContent).toContain("Couldn't read the memory file");
});

it("leaves a word being composed alone until it is finished", async () => {
  await show(bot("main"));
  files["MEMORY.md"] = "- Prefers short replies.\n- Counterparty is Supermouse Ltd\n";
  const element = field("everywhere")!;
  await act(async () => { element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
  await type("everywhere", "- Prefers short replies.\n- に");
  await autosave();
  expect(element.value).toBe("- Prefers short replies.\n- に");
  await act(async () => { element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
  await settle();
  expect(files["MEMORY.md"]).toBe("- Prefers short replies.\n- Counterparty is Supermouse Ltd\n- に");
});

it("says memory is off and nothing else when it is off", async () => {
  await show(bot("main", { memoryEnabled: false }));
  expect(host.textContent).toBe("Memory is off for Counsel.");
  expect(host.querySelector("textarea")).toBeNull();
});

it("keeps the one review a lent computer needs: someone else's change to memory, until the owner has looked", async () => {
  review = { token: "a".repeat(64), changed: ["MEMORY.md"] };
  await show(bot("main"));
  expect(host.textContent).toContain("MEMORY.md");
  const looked = [...host.querySelectorAll("button")].at(-1)!;
  await act(async () => looked.click());
  await settle();
  expect(review).toBeNull();
  expect([...host.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Memory by job"]);
});
