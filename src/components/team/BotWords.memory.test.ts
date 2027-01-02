// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, config: {} }, dispatch: vi.fn() }) };
});

const { MemoryPage } = await import("./BotWords");
const { AUTOSAVE_MS } = await import("../bot-panel/MemoryText");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bot = { id: "scout", threadId: "t1", name: "Scout", title: "", description: "", notifications: true, color: "green", unread: false, messages: [],
  modelSelection: { instanceId: "x", model: "x" } } as unknown as Bot;
const head = (name: string) => `# ${name}\n\nLonger notes go in memory/<topic>.md\n\n`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("saves the person's notes under the head the bot's newer file has", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let file = `${head("Memory")}- Prefers short replies.\n`;
  const hash = () => `h:${file}`;
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (!new URL(input, "http://x").pathname.endsWith("/memory/file")) return reply(404, { error: "not here" });
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { text: string; expectedHash: string };
      if (body.expectedHash !== hash()) return reply(409, { error: "conflict", current: file, currentHash: hash() });
      file = body.text;
    }
    return reply(200, { path: "MEMORY.md", text: file, hash: hash(), exists: true, overview: {} });
  }));
  const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(MemoryPage, { bot, derived: {}, reach: {} } as never)));
  await settle();
  const field = host.querySelector<HTMLTextAreaElement>('[data-memory-scope="everywhere"] textarea')!;
  expect(field.value).toBe("- Prefers short replies.\n");

  file = `${head("Scout's memory")}- Prefers short replies.\n- Counterparty is Supermouse Ltd\n`;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "- Prefers short replies.\n- Signing on Friday\n");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { vi.advanceTimersByTime(AUTOSAVE_MS + 10); });
  await settle();
  const both = "- Prefers short replies.\n- Counterparty is Supermouse Ltd\n- Signing on Friday\n";
  expect(field.value).toBe(both);
  expect(file).toBe(head("Scout's memory") + both);
  act(() => root.unmount());
});
