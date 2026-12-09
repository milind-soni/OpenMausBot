// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarThreadRow, threadRowActions } from "./SidebarThreadRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement, root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.innerHTML = ""; });

const draw = async (props: Record<string, unknown>) => {
  await act(async () => {
    root.render(createElement(SidebarThreadRow, {
      task: { threadId: "other", title: "Quarter numbers" }, ownerId: "bot", current: false,
      onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), locale: "en", ...props,
    }));
  });
};
const menu = async () => {
  await act(async () => { host.querySelector<HTMLElement>("button")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
  return [...document.querySelectorAll<HTMLButtonElement>("[data-thread-overlay] button")];
};

it("asks for a bot's existing conversation in the side panel beside the chat", async () => {
  const dispatch = vi.fn();
  await draw(threadRowActions("bot", dispatch));
  const openBeside = (await menu()).find((button) => button.textContent === "Open beside");
  expect(openBeside).toBeTruthy();
  await act(async () => { openBeside!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  expect(dispatch).toHaveBeenCalledWith({ type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "other", focusComposer: true, beside: true });
});

it("offers it on a bot's conversations only: a room's thread row has none", async () => {
  await draw({ ownerId: "room" });
  expect((await menu()).map((button) => button.textContent)).not.toContain("Open beside");
});
