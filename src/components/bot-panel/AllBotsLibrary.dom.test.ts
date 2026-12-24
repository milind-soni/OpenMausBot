// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { BotLibrary } from "../../../shared/bot-library";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), opened: [] as string[], bots: [] as Bot[] }));
vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreDispatch: () => fixture.dispatch,
  useStoreSelector: <T,>(select: (state: { bots: Bot[] }) => T) => select({ bots: fixture.bots }),
}));
vi.mock("@/lib/page-open", () => ({ usePageOpener: () => (url: string) => fixture.opened.push(url) }));

const { AllBotsButton } = await import("./AllBotsLibrary");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const makeBot = (id: string, name: string, over: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-main`, name, title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "x", model: "x" }, tasks: [], messages: [], ...over,
}) as Bot;

const libraries: Record<string, BotLibrary> = {
  scout: { pages: [{ threadId: "scout-main", messageId: "p1", at: 90, title: "Price sheet", url: "https://bbbbbbbbbbbbbbbbbbbb.mausbot.page/" }], apps: [], files: [] },
  writer: { pages: [], apps: [
    { threadId: "writer-main", messageId: "a1", at: 80, title: "Quote calculator" },
    { threadId: "writer-old", messageId: "a0", at: 70, title: "Old calculator" },
  ], files: [] },
  quiet: { pages: [], apps: [], files: [] },
};
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.dispatch.mockReset();
  fixture.opened.length = 0;
  fixture.bots = [makeBot("scout", "Scout"), makeBot("writer", "Writer", { tasks: [{ threadId: "writer-old", title: "Older chat" }] as Bot["tasks"] }), makeBot("quiet", "Quiet"), makeBot("gone", "Gone", { hidden: true })];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const id = /^\/api\/bots\/([\w-]+)\/library$/.exec(new URL(input, "http://x").pathname)?.[1];
    const body = id ? libraries[id] : undefined;
    return new Response(JSON.stringify(body ?? { error: "no such bot" }), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
const dialog = () => document.querySelector<HTMLElement>("[data-all-bots-library]");
const sections = () => [...document.querySelectorAll<HTMLElement>("[data-all-bots-library-bot]")];
const open = async () => {
  await act(async () => root.render(createElement(AllBotsButton)));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-library-all-bots]")!.click());
  await settle();
};

it("shows every bot's Library under its name, leaving archived bots out and hiding bots that made nothing", async () => {
  await open();
  expect(dialog()?.getAttribute("role")).toBe("dialog");
  expect(sections().map((section) => section.dataset.allBotsLibraryBot)).toEqual(["scout", "writer", "quiet"]);
  const [scout, writer, quiet] = sections();
  expect(scout!.textContent).toContain("Scout");
  expect(scout!.textContent).toContain("Price sheet");
  expect(writer!.textContent).toContain("Quote calculator");
  // A bot with nothing yet only shows its empty line, which the section's class hides while every bot is shown.
  expect(quiet!.querySelector("[data-panel-empty]")).not.toBeNull();
  expect(quiet!.className).toContain("has-[[data-panel-empty]]:hidden");
  expect(scout!.querySelector("[data-panel-empty]")).toBeNull();
  // The window's own empty line follows the sections, hidden by its class while any of them shows something.
  expect(document.querySelector("[data-all-bots-library-empty]")?.className).toContain("[section:not(:has([data-panel-empty]))~&]:hidden");
});

it("filters to one bot, and opening something there opens that bot's chat and closes the window", async () => {
  await open();
  const select = dialog()!.querySelector("select")!;
  expect([...select.options].map((option) => option.textContent)).toEqual(["Every bot", "Scout", "Writer", "Quiet"]);
  await act(async () => {
    select.value = "quiet";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  expect(sections().map((section) => section.dataset.allBotsLibraryBot)).toEqual(["quiet"]);
  expect(sections()[0]!.className).toBe("");
  await act(async () => {
    select.value = "writer";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  expect(document.querySelector("[data-all-bots-library-empty]")).toBeNull();
  const app = document.querySelector<HTMLElement>('[data-panel-row="app"]')!;
  await act(async () => (app.querySelector("button") ?? app).click());
  // The bot's open chat only needs the bot selected: switching the task again would reload its messages.
  expect(fixture.dispatch.mock.calls).toEqual([
    [{ type: "select", id: "writer" }],
    [{ type: "focusMessage", threadId: "writer-main", messageId: "a1" }],
  ]);
  expect(dialog()).toBeNull();
});

it("opens an item from another of the bot's chats in that chat", async () => {
  await open();
  const app = [...document.querySelectorAll<HTMLElement>('[data-panel-row="app"]')].find((row) => row.textContent?.includes("Old calculator"))!;
  await act(async () => (app.querySelector("button") ?? app).click());
  expect(fixture.dispatch.mock.calls).toContainEqual([{ type: "switchTask", botId: "writer", threadId: "writer-old" }]);
  expect(fixture.dispatch.mock.calls.at(-1)).toEqual([{ type: "focusMessage", threadId: "writer-old", messageId: "a0" }]);
  expect(dialog()).toBeNull();
});

it("goes back to every bot when the picked bot is no longer offered", async () => {
  await open();
  const select = dialog()!.querySelector("select")!;
  await act(async () => {
    select.value = "quiet";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
  fixture.bots = fixture.bots.filter((bot) => bot.id !== "quiet");
  await act(async () => root.render(createElement(AllBotsButton)));
  await settle();
  expect(dialog()!.querySelector("select")!.value).toBe("");
  expect(sections().map((section) => section.dataset.allBotsLibraryBot)).toEqual(["scout", "writer"]);
});

it("opens a page from another bot and closes the window", async () => {
  await open();
  const page = document.querySelector<HTMLElement>('[data-panel-row="page"]')!;
  await act(async () => (page.querySelector("button") ?? page).click());
  expect(fixture.opened).toEqual(["https://bbbbbbbbbbbbbbbbbbbb.mausbot.page/"]);
  expect(dialog()).toBeNull();
});

it("is not offered while there is only one bot", async () => {
  fixture.bots = [makeBot("scout", "Scout"), makeBot("gone", "Gone", { hidden: true })];
  await act(async () => root.render(createElement(AllBotsButton)));
  expect(host.querySelector("[data-library-all-bots]")).toBeNull();
});
