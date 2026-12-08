// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Bot, type InstanceInfo } from "@/state/store";
import { forgetSidebarCollapsedFoldersForTests, forgetSidebarShowAllForTests } from "@/lib/sidebar-preferences";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));

const { BotThreadList, botRowProps } = await import("./Sidebar");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

const claude = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
  models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet 4.5" }, { id: "opus", label: "Opus 4.1" }] },
} as InstanceInfo;

const bot: Bot = {
  id: "maus", threadId: "loose", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "claude", model: "sonnet" },
  projects: [{ id: "folder", name: "Taxes" }],
  tasks: [
    { threadId: "loose", title: "Loose chat", createdAt: 300 },
    { threadId: "filed", title: "Filed chat", createdAt: 200, projectId: "folder" },
    { threadId: "other", title: "Other chat", createdAt: 100 },
  ],
};

const dispatch = vi.fn();
let host: HTMLDivElement;
let root: Root;
const render = (candidate: Bot = bot) => flushSync(() => root.render(createElement(BotThreadList, {
  ...botRowProps({ ...initialState, instances: [claude] }, dispatch, candidate, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true,
})));

function dataTransfer() {
  const data = new Map<string, string>();
  return { effectAllowed: "all", dropEffect: "none", get types() { return [...data.keys()]; },
    setData: (type: string, value: string) => { data.set(type, value); }, getData: (type: string) => data.get(type) ?? "" };
}
function fire(target: Element, type: string, transfer: ReturnType<typeof dataTransfer>) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: transfer });
  flushSync(() => target.dispatchEvent(event));
  return event;
}
const row = (threadId: string) => host.querySelector(`[data-sidebar-thread-row="${threadId}"]`)!;
const folderRow = () => host.querySelector('[data-sidebar-folder-row="folder"]')!;
const moves = () => dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "updateTask");

beforeEach(() => {
  dispatch.mockReset();
  localStorage.clear();
  forgetSidebarShowAllForTests();
  forgetSidebarCollapsedFoldersForTests();
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("dragging a conversation row", () => {
  it("moves an unfiled conversation into the folder it is dropped on", () => {
    render();
    expect(row("other").getAttribute("draggable")).toBe("true");
    const transfer = dataTransfer();
    fire(row("other"), "dragstart", transfer);
    expect(fire(folderRow(), "dragover", transfer).defaultPrevented).toBe(true);
    fire(folderRow(), "drop", transfer);
    expect(moves()).toEqual([{ type: "updateTask", botId: "maus", threadId: "other", patch: { projectId: "folder" } }]);
  });

  it("takes a filed conversation out of its folder on the drop place below the list, and refuses its own folder", () => {
    render();
    expect(host.querySelector("[data-thread-drop-unfiled]")).toBeNull();
    const transfer = dataTransfer();
    fire(row("filed"), "dragstart", transfer);
    const slot = host.querySelector("[data-thread-drop-unfiled]")!;
    expect(slot.textContent).toBe("Remove from folder");
    expect(fire(folderRow(), "dragover", transfer).defaultPrevented).toBe(false);
    fire(folderRow(), "drop", transfer);
    expect(moves()).toEqual([]);

    fire(row("filed"), "dragstart", transfer);
    fire(host.querySelector("[data-thread-drop-unfiled]")!, "drop", transfer);
    expect(moves()).toEqual([{ type: "updateTask", botId: "maus", threadId: "filed", patch: { projectId: null } }]);
    expect(host.querySelector("[data-thread-drop-unfiled]")).toBeNull();
  });

  it("leaves the bot's main conversation and a list without folders undraggable", () => {
    render({ ...bot, mainThreadId: "loose" });
    expect(row("loose").hasAttribute("draggable")).toBe(false);
    render({ ...bot, projects: [] });
    expect(row("other").hasAttribute("draggable")).toBe(false);
  });
});

describe("a conversation row's quiet marks", () => {
  it("marks a closed conversation Done for screen readers and in its tooltip", () => {
    render({ ...bot, threadId: "other", tasks: [...bot.tasks!.slice(0, 2), { threadId: "other", title: "Other chat", createdAt: 100, closedBy: { botId: "pm", name: "Parker", at: 9 } }] });
    const done = host.querySelectorAll("[data-thread-done]");
    expect(done).toHaveLength(1);
    expect(done[0]!.getAttribute("aria-label")).toBe("Done");
    expect(row("other").getAttribute("title")).toContain("Done");
    expect(row("loose").getAttribute("title")).not.toContain("Done");
  });

  it("shows a conversation's model only when it is not the bot's own", () => {
    render({ ...bot, tasks: [
      { threadId: "loose", title: "Loose chat", createdAt: 300, modelSelection: { instanceId: "claude", model: "opus" } },
      { threadId: "filed", title: "Filed chat", createdAt: 200, projectId: "folder", modelSelection: { instanceId: "claude", model: "sonnet" } },
      { threadId: "other", title: "Other chat", createdAt: 100 },
    ] });
    const marks = host.querySelectorAll("[data-thread-model]");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.getAttribute("aria-label")).toBe("Model: Opus 4.1 (Claude)");
    expect(marks[0]!.getAttribute("title")).toBe("Model: Opus 4.1 (Claude)");
  });
});
