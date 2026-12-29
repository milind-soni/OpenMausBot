// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { JobNodeRead } from "@/lib/bot-exchanges";
import type { AppState, Bot } from "@/state/store";
import { SidebarChiefTopics } from "./SidebarChiefTopics";

const rootNode = (id: string, done: boolean): JobNodeRead => ({
  id, rootId: id, botId: "chief", botName: "Chief", threadId: "main", personRoot: true, sourceMessageId: "message-" + id,
  reply: "required", status: done ? "completed" : "waiting", createdAt: 1,
});
const worker = (id: string, threadTitle: string, done: boolean): JobNodeRead => ({
  id: "worker-" + id, rootId: id, parentId: id, botId: "hermes", botName: "Hermes", threadId: "worker",
  reply: "required", status: done ? "completed" : "running", createdAt: 2, threadTitle,
});
const fixture = vi.hoisted(() => ({ state: undefined as AppState | undefined }));
vi.mock("@/state/store-ref", () => ({ useStoreRef: () => ({ state: () => fixture.state }) }));
vi.mock("@/lib/use-bot-exchanges", () => ({
  useBotExchanges: () => ({
    job: { needsInput: [], nodes: [rootNode("tg", false), worker("tg", "Fix Telegram", false), rootNode("old", true), worker("old", "Check old task", true)] },
  }),
}));

it("opens the original request in the Chief's chat without opening a worker thread", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const dispatch = vi.fn(), onOpened = vi.fn();
  const bot = { id: "chief", threadId: "current", mainThreadId: "main", tasks: [{ threadId: "main" }] } as Bot;
  fixture.state = { bots: [bot], groups: [], transcriptGeneration: {} } as unknown as AppState;
  try {
    await act(async () => root.render(createElement(SidebarChiefTopics, { rows: { primary: null, unsectionedChief: bot, sectionChiefs: [] }, dispatch, onOpened })));
    expect(host.querySelector("details")?.open).toBe(false);
    expect(host.querySelector("details")?.textContent).toContain("Check old task");
    const row = host.querySelector<HTMLButtonElement>('button[title="Fix Telegram"]')!;
    expect(row.textContent).toContain("Hermes");
    await act(async () => row.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask", threadId: "main", botId: "chief", whole: true }));
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "main", messageId: "message-tg" });
    expect(dispatch.mock.calls.some(([action]) => action.threadId === "worker")).toBe(false);
    expect(onOpened).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows the main tile's Chief, else a department's only Chief, and nothing when there are several", async () => {
  const host = document.createElement("div"), root = createRoot(host);
  const bot = (id: string, chiefOfStaff: boolean) => ({ id, threadId: "main", chiefOfStaff, tasks: [{ threadId: "main" }] }) as Bot;
  const chief = bot("chief", true), helper = bot("helper", false), other = bot("other", true);
  const shows = async (primary: Bot | null, sectionChiefs: Bot[]) => {
    await act(async () => root.render(createElement(SidebarChiefTopics, { rows: { primary, unsectionedChief: null, sectionChiefs }, dispatch: vi.fn() })));
    return host.querySelector('button[title="Fix Telegram"]') !== null;
  };
  try {
    expect(await shows(chief, [])).toBe(true);
    expect(await shows(helper, [chief])).toBe(true);
    expect(await shows(helper, [chief, other])).toBe(false);
    expect(await shows(helper, [])).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
