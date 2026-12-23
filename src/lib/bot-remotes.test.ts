// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { mergeRemotes, openRemote } from "./bot-remotes";
import { takeComputerPanelView } from "./computer-panel-focus";
import { readComputerPanelView } from "./computer-panel-view";

const page = (id: string, at: number, patch: object) => ({ id, at, role: "bot", kind: "app", app: { v: 1, source: "html", title: id, doc: "d", rev: 0, bytes: 1, ...patch } }) as unknown as Message;

afterEach(() => localStorage.clear());

describe("a bot's remotes", () => {
  it("lists the pages that work a computer, newest first, trusting the open conversation over an older answer", () => {
    const bot = { threadId: "now", messages: [page("fresh", 30, { remote: true }), page("chart", 40, {}), page("was", 5, {})] };
    const listed = [
      { threadId: "old", messageId: "earlier", at: 10, title: "earlier", remote: true as const },
      { threadId: "old", messageId: "plain", at: 20, title: "plain" },
      { threadId: "now", messageId: "was", at: 5, title: "was", remote: true as const },
    ];
    expect(mergeRemotes(bot, listed).map((one) => one.messageId)).toEqual(["fresh", "earlier"]);
  });

  it("opens the panel on the page, once", () => {
    const dispatch = vi.fn();
    openRemote(dispatch, "scout", { threadId: "t", messageId: "fresh", at: 1, title: "Room" }, document.createElement("button"), false);
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true, botId: "scout" });
    expect(readComputerPanelView("scout")).toBe("remote");
    expect(takeComputerPanelView("scout")).toBe("remote");
    expect(takeComputerPanelView("scout")).toBeNull();
  });
});
