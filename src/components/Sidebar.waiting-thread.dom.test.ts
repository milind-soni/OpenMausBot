// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Bot, type Message } from "@/state/store";
import { forgetSidebarCollapsedFoldersForTests, forgetSidebarShowAllForTests } from "@/lib/sidebar-preferences";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));

const { BotThreadList, botRowProps } = await import("./Sidebar");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const question: Message = { id: "question", at: 1, role: "bot", kind: "options", card: { title: "Which report?", subtitle: "", options: ["Weekly"], requestId: "request" } };
const makeBot = (threadId: string, messages: Message[] = []): Bot => ({
  id: "maus", threadId, mainThreadId: "main", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, messages, modelSelection: { instanceId: "fake", model: "test" },
  tasks: [
    { threadId: "main", title: "Main chat", createdAt: 10 },
    { threadId: "report", title: "Weekly report", createdAt: 9, activity: "waiting-on-you" },
  ],
});

let host: HTMLElement;
let root: Root;
const clickRow = async (bot: Bot, threadId: string) => {
  const dispatch = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(BotThreadList, { ...botRowProps(initialState, dispatch, bot, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true }));
  });
  dispatch.mockClear();
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-sidebar-thread-row="${threadId}"]`)!.click());
  return dispatch.mock.calls.map(([action]) => action);
};

beforeEach(() => {
  localStorage.clear();
  forgetSidebarShowAllForTests();
  forgetSidebarCollapsedFoldersForTests();
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

describe("a click on a waiting thread's row in the sidebar", () => {
  it("opens the thread on the card it waits on", async () => {
    expect(await clickRow(makeBot("main"), "report")).toEqual([{ type: "switchTask", botId: "maus", threadId: "report", focusWait: true }]);
  });

  it("brings the card into view when that thread is already open", async () => {
    expect(await clickRow(makeBot("report", [question]), "report")).toEqual([
      { type: "select", id: "maus" },
      { type: "focusMessage", threadId: "report", messageId: "question" },
    ]);
  });

  it("opens a thread that is not waiting as before", async () => {
    expect(await clickRow(makeBot("report"), "main")).toEqual([{ type: "switchTask", botId: "maus", threadId: "main" }]);
  });
});
