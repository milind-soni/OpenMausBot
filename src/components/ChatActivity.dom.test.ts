// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => dispatch }));

const { ChatActivityControls } = await import("./ChatActivity");

const activity = { routines: true, tools: true, toggleRoutines: vi.fn(), toggleTools: vi.fn() };
let host: HTMLDivElement, root: Root;
beforeEach(() => { dispatch.mockClear(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

const open = (botId: string) => {
  flushSync(() => root.render(createElement(ChatActivityControls, { activity, botId })));
  flushSync(() => host.querySelector<HTMLButtonElement>("button")!.click());
};

describe("the Chat activity menu", () => {
  it("opens the bot's run history", () => {
    open("pepper");
    flushSync(() => [...host.querySelectorAll("button")].find((button) => button.textContent === "Open run history")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "showRoutines", section: "history", botId: "pepper" });
  });

  it("does not offer it for a bot of another place, whose runs are not kept here", () => {
    open("cloud:pepper");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Open run history")).toBe(false);
  });
});
