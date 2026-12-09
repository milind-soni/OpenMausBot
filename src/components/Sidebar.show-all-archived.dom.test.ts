// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Bot } from "@/state/store";
import { forgetSidebarCollapsedFoldersForTests, forgetSidebarShowAllForTests } from "@/lib/sidebar-preferences";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));

const { BotThreadList, botRowProps } = await import("./Sidebar");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Eight open loose chats (the short list keeps six), one archived loose chat and one archived chat in a folder.
const bot: Bot = {
  id: "maus", threadId: "open-7", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  projects: [{ id: "taxes", name: "Taxes" }],
  tasks: [
    ...Array.from({ length: 8 }, (_, index) => ({ threadId: `open-${index}`, title: `Open chat ${index}`, createdAt: 100 + index })),
    { threadId: "old-loose", title: "Old loose chat", createdAt: 50, archivedAt: 60 },
    { threadId: "old-filed", title: "Old filed chat", createdAt: 40, projectId: "taxes", archivedAt: 60 },
  ],
};

let host: HTMLElement;
let root: Root;
const render = (candidate: Bot) => act(async () => {
  root.render(createElement(BotThreadList, { ...botRowProps(initialState, vi.fn(), candidate, { density: "comfortable", query: "", onMenu: vi.fn() }), selected: true }));
});
beforeEach(() => {
  localStorage.clear();
  forgetSidebarShowAllForTests();
  forgetSidebarCollapsedFoldersForTests();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
});

const listedIds = () => [...host.querySelectorAll<HTMLElement>("[data-sidebar-thread-row]")]
  .filter((row) => !row.closest("[data-sidebar-archived-threads]")).map((row) => row.dataset.sidebarThreadRow);
const archivedGroup = () => host.querySelector("[data-sidebar-archived-threads]");
const showAllButton = () => [...host.querySelectorAll("button")].find((element) => /^Show all \d+ threads$/.test(element.textContent?.trim() ?? ""));
const folderCount = () => host.querySelectorAll('[data-sidebar-folder-label="taxes"] > span')[1]?.textContent;

describe("Show all with archived threads", () => {
  it("keeps archived threads in the Archived group instead of mixing them into the list", async () => {
    await render(bot);
    expect(showAllButton()?.textContent).toBe("Show all 8 threads");
    await act(async () => { showAllButton()!.click(); });

    expect(listedIds()).toHaveLength(8);
    expect(listedIds()).not.toContain("old-loose");
    expect(listedIds()).not.toContain("old-filed");
    expect(archivedGroup()?.textContent).toContain("2");
    expect(folderCount()).toBe("0");
  });

  it("does not offer Show all when only archived threads are hidden", async () => {
    await render({ ...bot, tasks: bot.tasks!.filter((task) => !task.threadId.startsWith("open-") || task.threadId === "open-7") });
    expect(showAllButton()).toBeUndefined();
    expect(host.querySelector('[data-sidebar-folder-show-all="taxes"]')).toBeNull();
    expect(archivedGroup()?.textContent).toContain("2");
  });
});
