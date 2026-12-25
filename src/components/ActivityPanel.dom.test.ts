// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { initialState, StoreContext, type Bot } from "@/state/store";
import { ActivityPanel } from "./ActivityPanel";

const liveHandlers: Array<{ onFrame: (frame: unknown) => void; onMissedFrames: () => void }> = [];
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: (h: never) => { liveHandlers.push(h); return () => {}; } }));
import { focusActivityRun } from "@/lib/activity-focus";
const bot = { id: "one", name: "One", threadId: "main", messages: [] } as unknown as Bot;
const other = { ...bot, id: "two", name: "Two", threadId: "second", tasks: [
  { threadId: "work", title: "Check report", busy: true, createdAt: 1 },
  { threadId: "second", title: "Finished report", unread: true, createdAt: 2 },
] };
const dispatch = vi.fn();
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;

async function show(bots: Bot[], remote = false, fetchImpl?: (input: RequestInfo | URL) => Promise<Response>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchImpl ?? (async () => Response.json({ rows: [] })));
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

it("scrolls to the focused run once, not on every live refresh", async () => {
  const row = { at: new Date().toISOString(), threadId: "main", turnId: "t1", tool: "shell", app: null, label: "Run", outcome: "ran" };
  let served = 0;
  const activityFetches = () => served;
  const fetchImpl = async (input: RequestInfo | URL) => {
    if (!String(input).includes("/activity")) return Response.json({});
    served += 1;
    return Response.json({ rows: [{ ...row, at: new Date(Date.now() + served).toISOString() }] });
  };
  const scrolls: string[] = [];
  for (const proto of [Element.prototype, HTMLElement.prototype]) {
    (proto as unknown as { scrollIntoView?: (options?: { block?: string }) => void }).scrollIntoView = function (options?: { block?: string }) { scrolls.push(options?.block ?? ""); };
  }
  try {
    focusActivityRun({ botId: "one", threadId: "main", turnId: "t1" });
    await show([bot], false, fetchImpl);
    expect(container.querySelector("[data-activity-focused]")).toBeDefined();
    expect(scrolls).toEqual(["nearest"]);
    const handler = liveHandlers.at(-1);
    expect(handler).toBeDefined();
    handler!.onFrame({ kind: "runtime", event: { threadId: "main", type: "item.completed" } });
    const before = activityFetches();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
    expect(activityFetches()).toBeGreaterThan(before);
    expect(scrolls).toEqual(["nearest"]);
  } finally {
    delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    delete (HTMLElement.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
  }
});
