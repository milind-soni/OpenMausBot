// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store-select", async (original) => ({ ...await original<object>(), useStoreDispatch: () => fixture.dispatch }));
vi.mock("./app/LivePage", () => ({ LivePage: ({ page }: { page: { messageId: string } }) => createElement("div", { "data-page": page.messageId }) }));

import { answerTo, AppSwitcher, RemotePanel } from "./RemotePanel";

const remotes = [{ threadId: "now", messageId: "room", at: 2, title: "Room" }, { threadId: "old", messageId: "mail", at: 1, title: "Mail" }];
const bot = (patch: object = {}) => ({ id: "scout", name: "Scout", threadId: "now", messages: [], tasks: [{ threadId: "now" }, { threadId: "old" }], ...patch }) as unknown as Bot;

let root: Root, host: HTMLElement;
const show = (patch: object = {}, onExpand = vi.fn()) => act(() => root.render(createElement("div", null,
  createElement(AppSwitcher, { botId: "scout", remotes, screen: false, expanded: true, onView: () => {}, onReload: () => {}, onExpand }),
  createElement(RemotePanel, { bot: bot(patch), remotes, reloads: 0, onShowChat: () => onExpand(false) }))));
const button = (words: string) => [...host.querySelectorAll("button")].find((one) => one.textContent === words)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); localStorage.clear(); });

describe("an app's easy version in the side panel", () => {
  it("switches apps, and sends a change to that app's own conversation naming its page", () => {
    show();
    expect(host.querySelector("[data-page]")?.getAttribute("data-page")).toBe("room");
    act(() => button("Mail").click());
    expect(host.querySelector("[data-page]")?.getAttribute("data-page")).toBe("mail");
    expect(button("Mail").getAttribute("aria-pressed")).toBe("true");

    const field = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, " Bigger buttons ");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    const sent = fixture.dispatch.mock.calls[0]![0];
    expect(sent).toMatchObject({ type: "send", botId: "scout", threadId: "old", text: "Bigger buttons", openPage: { appId: "mail", rev: 0 } });
    expect(field.value).toBe("");

    act(() => sent.onError());
    expect(field.value).toBe("Bigger buttons");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("says when the bot is working or asking, and brings the chat back", () => {
    const onExpand = vi.fn();
    localStorage.setItem("omb-remote:scout", "room");
    show({ tasks: [{ threadId: "now", activity: "waiting-on-you", busy: true }, { threadId: "old", activity: "waiting-on-you", busy: true }] }, onExpand);
    expect(host.querySelector("[data-remote-status]")?.textContent).toContain("question");
    act(() => button("Show the chat").click());
    expect(onExpand).toHaveBeenCalledWith(false);
  });

  it("finds the bot's last words after what was sent, and none from another conversation", () => {
    const messages = [{ role: "bot", kind: "text", text: "Before" }, { role: "user", kind: "text", text: "Go", sendId: "s1" }, { role: "bot", kind: "app", text: "Page" }, { role: "bot", kind: "text", text: "Done" }] as unknown as Message[];
    expect(answerTo({ threadId: "now", messages }, "now", "s1")).toBe("Done");
    expect(answerTo({ threadId: "now", messages }, "old", "s1")).toBeNull();
    expect(answerTo({ threadId: "now", messages }, "now", "s2")).toBeNull();
  });
});
