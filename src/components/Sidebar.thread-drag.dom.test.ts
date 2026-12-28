// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Bot } from "@/state/store";
import { forgetSidebarCollapsedFoldersForTests, forgetSidebarShowAllForTests } from "@/lib/sidebar-preferences";
import { forgetHandledRevealForTests } from "./sidebar-folder-reveal";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));

const { BotThreadList, botRowProps } = await import("./Sidebar");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: Bot = {
  id: "maus", threadId: "loose", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  projects: [{ id: "taxes", name: "Taxes" }, { id: "trips", name: "Trips" }],
  tasks: [
    { threadId: "loose", title: "Loose chat", createdAt: 300 },
    { threadId: "filed", title: "Filed chat", createdAt: 200, projectId: "taxes" },
    { threadId: "other", title: "Other chat", createdAt: 100 },
  ],
};

const dispatch = vi.fn();
let host: HTMLElement;
let root: Root;
const render = async (candidate: Bot = bot) => act(async () => {
  root.render(createElement(BotThreadList, { ...botRowProps(initialState, dispatch, candidate, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true }));
});

function transfer() {
  const data = new Map<string, string>();
  return {
    effectAllowed: "all", dropEffect: "none",
    get types() { return [...data.keys()]; },
    setData: (type: string, value: string) => { data.set(type, value); },
    getData: (type: string) => data.get(type) ?? "",
  };
}
async function fire(target: Element, type: string, carrying: ReturnType<typeof transfer>) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: carrying });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}
const row = (threadId: string) => host.querySelector(`[data-sidebar-thread-row="${threadId}"]`)!;
const folder = (id: string) => host.querySelector(`[data-sidebar-folder-row="${id}"]`)!;
const moves = () => dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "updateTask");

beforeEach(() => {
  dispatch.mockReset();
  localStorage.clear();
  forgetSidebarShowAllForTests();
  forgetSidebarCollapsedFoldersForTests();
  forgetHandledRevealForTests();
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("dragging a conversation in the sidebar", () => {
  it("files a conversation in the folder it is dropped on, and marks that folder while it hovers", async () => {
    await render();
    expect(row("other").getAttribute("draggable")).toBe("true");
    const carrying = transfer();
    await fire(row("other"), "dragstart", carrying);
    expect((await fire(folder("trips"), "dragover", carrying)).defaultPrevented).toBe(true);
    expect(folder("trips").className).toContain("outline-accent");
    await fire(folder("trips"), "drop", carrying);
    expect(moves()).toEqual([{ type: "updateTask", botId: "maus", threadId: "other", patch: { projectId: "trips" } }]);
    expect(folder("trips").className).not.toContain("outline-accent");
  });

  it("takes a filed conversation out on the drop place shown while it is dragged, and refuses its own folder", async () => {
    await render();
    expect(host.querySelector("[data-thread-drop-unfiled]")).toBeNull();
    const carrying = transfer();
    await fire(row("filed"), "dragstart", carrying);
    expect(host.querySelector("[data-thread-drop-unfiled]")?.textContent).toBe("Remove from folder");
    expect((await fire(folder("taxes"), "dragover", carrying)).defaultPrevented).toBe(false);
    await fire(folder("taxes"), "drop", carrying);
    expect(moves()).toEqual([]);

    await fire(row("filed"), "dragstart", carrying);
    await fire(host.querySelector("[data-thread-drop-unfiled]")!, "drop", carrying);
    expect(moves()).toEqual([{ type: "updateTask", botId: "maus", threadId: "filed", patch: { projectId: null } }]);
    expect(host.querySelector("[data-thread-drop-unfiled]")).toBeNull();
  });

  it("leaves the main conversation and a bot without folders undraggable", async () => {
    await render({ ...bot, mainThreadId: "loose" });
    expect(row("loose").hasAttribute("draggable")).toBe(false);
    expect(row("other").getAttribute("draggable")).toBe("true");
    await render({ ...bot, projects: [] });
    expect(row("other").hasAttribute("draggable")).toBe(false);
  });

  it("does not take a drag that carries no conversation", async () => {
    await render();
    const files = transfer();
    files.setData("Files", "");
    expect((await fire(folder("trips"), "dragover", files)).defaultPrevented).toBe(false);
    await fire(folder("trips"), "drop", files);
    expect(moves()).toEqual([]);
  });
});
