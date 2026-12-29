// @vitest-environment happy-dom
// A bot's menu offers to delete its conversations when what it has besides one chat is finished automation runs that
// the list left out: they are counted once the item is pressed.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ advanced: false, bots: [] as Bot[], config: {} as object }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: async () => ({}), useStore: () => ({ state: { ...original.initialState, bots: fixture.bots, config: fixture.config }, dispatch: vi.fn() }) };
});
vi.mock("@/lib/session", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/session")>(), readSessionState: async () => ({ kind: "loopback" }) }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, readAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => fixture.advanced }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));

const { BotContextMenu } = await import("./SidebarBotMenu");

const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "morning", threadId: "main", name: "Morning", title: "", description: "", notifications: true, color: "green", unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "m" }, tasks: [{ threadId: "main", title: "Main", createdAt: 1 }], ...extra,
});
const runs = (count: number) => ({ threadCounts: { open: 1, settled: 0, archived: 0, runs: count, settledMore: 0 } });
let root: Root;

beforeEach(() => {
  document.documentElement.dataset.reducedMotion = "true";
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); document.body.innerHTML = ""; });

function offered(shown: Bot, advanced: boolean): string[] {
  fixture.advanced = advanced;
  fixture.bots = [shown];
  flushSync(() => root.render(createElement(BotContextMenu, { menu: { botId: shown.id, x: 10, y: 10 }, onClose: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onMoveToSection: vi.fn(), onNewFolder: vi.fn(), onNewTaskFolder: vi.fn() })));
  const more = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((row) => row.textContent?.trim() === "More");
  if (more) flushSync(() => more.click());
  return [...document.querySelectorAll('[role="menuitem"]')].map((row) => row.textContent?.trim() ?? "").filter((label) => /^Delete (all|closed) /.test(label));
}

it("the Simple menu offers both for one chat and finished runs, and neither for one chat alone", () => {
  expect(offered(bot(runs(3)), false)).toEqual(["Delete all conversations…", "Delete closed conversations…"]);
  expect(offered(bot(), false)).toEqual([]);
  expect(offered(bot(runs(0)), false)).toEqual([]);
});

it("the Advanced menu offers the closed ones for finished runs too", () => {
  expect(offered(bot(runs(3)), true)).toEqual(["Delete all threads…", "Delete closed threads…"]);
  expect(offered(bot(), true)).toEqual(["Delete all threads…"]);
});
