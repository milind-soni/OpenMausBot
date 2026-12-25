// @vitest-environment happy-dom
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { AppState, Bot, Message } from "@/state/store";

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

const { initialState, StoreContext } = await import("@/state/store");
const { AskReply } = await import("./AskCard");
const { pendingApprovals, PendingApprovalActions } = await import("./PendingApproval");

const bot = { id: "scout", name: "Scout", color: "teal" } as Bot;
const pending = pendingApprovals([{ id: "a", at: 1, role: "bot", kind: "options", card: { title: "Approval needed", subtitle: "git push", options: ["Allow", "Deny"], tool: "Bash", requestId: "r",
  commandAllowlist: { command: "git push", cwd: "/work/project", providerInstanceId: "claude" } } } as Message])[0]!;

const draw = (teamLayout: boolean, child: ReactElement, heldBots: string[] = []) => {
  const state = { ...initialState, config: { team: { id: "acme", name: "Acme", role: "member" }, features: { teamLayout }, heldBots } } as unknown as AppState;
  const drawn = document.createElement("div");
  drawn.innerHTML = renderToStaticMarkup(createElement(StoreContext.Provider, { value: { state, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, child));
  return drawn;
};
const approval = (teamLayout: boolean, heldBots?: string[]) => draw(teamLayout, createElement(PendingApprovalActions, { part: "primary", pending, bot, threadId: "t", onCancelTurn: () => {} }), heldBots);
const button = (drawn: HTMLElement, words: string) => [...drawn.querySelectorAll("button")].find((one) => one.textContent === words)!;

describe("answers in a team's own layout", () => {
  it("look the same whichever bot asks, and wear the bot's colour elsewhere", () => {
    const reply = createElement(AskReply, { label: "Answer", placeholder: "Answer", color: "teal", value: "Yes", onChange: () => {}, onSend: () => {} });
    expect(button(approval(true), "Approve").className).toContain("ui-button-primary");
    expect(button(approval(true), "Approve").className).not.toContain("bot-button");
    expect(draw(true, reply).querySelector("button")!.className).not.toContain("bot-button");
    expect(button(approval(false), "Approve").className).toContain("bot-button");
    expect(draw(false, reply).querySelector("button")!.className).toContain("bot-button");
  });

  it("keep Decline and Approve together, apart from what may wrap", () => {
    const drawn = approval(true), pair = button(drawn, "Approve").parentElement!;
    expect([...pair.children].map((one) => one.textContent)).toEqual(["Decline", "Approve"]);
    expect(pair.classList.contains("shrink-0")).toBe(true);
    expect(pair.contains(button(drawn, "Always allow"))).toBe(false);
  });

  it("are none while the bot that asks is paused", () => {
    expect(approval(true, ["scout"]).querySelector("button")).toBeNull();
    expect(approval(true, ["other"]).querySelectorAll("button")).toHaveLength(3);
    expect(approval(false, ["scout"]).querySelectorAll("button"), "outside the layout it stays as it is").toHaveLength(3);
  });

  it("leave a path out of the tooltip of Always allow", () => {
    expect(button(approval(true), "Always allow").title).toBe("");
    expect(button(approval(false), "Always allow").title).toContain("/work/project");
  });
});
