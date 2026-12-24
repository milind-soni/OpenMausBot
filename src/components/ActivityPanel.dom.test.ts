// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { initialState, StoreContext, type Bot } from "@/state/store";
import { ActivityPanel } from "./ActivityPanel";

vi.mock("@/lib/live-events", () => ({ listenLiveFrames: () => () => {} }));
const bot = { id: "one", name: "One", threadId: "main", messages: [] } as unknown as Bot;
const other = { ...bot, id: "two", name: "Two", threadId: "second", tasks: [
  { threadId: "work", title: "Check report", busy: true, createdAt: 1 },
  { threadId: "second", title: "Finished report", unread: true, createdAt: 2 },
] };
const dispatch = vi.fn();
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;

async function show(bots: Bot[], remote = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json({ rows: [] }));
  vi.stubGlobal("ogb", { remoteClient: { active: remote }, cloudAccount: { files: {
    state: async () => ({ phase: "ready" }), onState: () => () => {},
  } } });
  const value = { state: { ...initialState, bots, selectedId: bot.id }, dispatch,
    flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  root = createRoot(container);
  await act(async () => root.render(createElement(StoreContext.Provider, { value }, createElement(ActivityPanel, { bot }))));
}
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  dispatch.mockClear();
});

it("opens Files and a working chat on another bot from Activity", async () => {
  await show([bot, other]);
  const buttons = [...container.querySelectorAll("button")];
  const files = buttons.find((button) => button.textContent === "Files");
  expect(files).toBeDefined();
  files!.click();
  expect(dispatch).toHaveBeenCalledWith({ type: "showFiles" });
  expect(container.textContent).not.toContain("Finished report");
  const chat = buttons.find((button) => button.textContent?.includes("Check report"));
  expect(chat).toBeDefined();
  chat!.click();
  expect(dispatch).toHaveBeenCalledWith({ type: "toggleActivity", open: false });
  expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "two", threadId: "work" });
});

it("omits unavailable Files and hidden bots without an empty active section", async () => {
  await show([bot, { ...other, hidden: true }, { ...other, id: "off", defaultBot: {}, sidebarHidden: true }], true);
  expect(container.textContent).toContain("Activity");
  expect(container.textContent).not.toContain("Files");
  expect(container.textContent).not.toContain("Check report");
  expect(container.textContent).not.toContain("Active Threads");
});
