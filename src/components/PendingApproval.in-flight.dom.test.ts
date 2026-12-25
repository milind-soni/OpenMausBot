// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import { inStore } from "@/testing/in-store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), team: false }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/team-shell", async (original) => ({ ...await original<typeof import("@/lib/team-shell")>(), useTeamShell: () => fixture.team }));

import { ApprovalCard } from "./ApprovalCard";
import { pendingApprovals, PendingApprovalActions, PendingApprovalPanel } from "./PendingApproval";

const bot = { id: "bot-1", name: "Scout" } as Bot;
const message = (card: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id: "approval-1", at: 1, role: "bot", kind: "options",
  card: { title: "Approval needed", subtitle: "git push", options: ["Allow", "Deny"], tool: "Bash", requestId: "request-1", allowSession: true, ...card },
});

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.dispatch.mockReset();
  fixture.team = false;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const draw = (card: ReactElement) => act(async () => root.render(inStore(card, { dispatch: fixture.dispatch })));

async function waitingCard() {
  const pending = pendingApprovals([message()])[0]!;
  await draw(createElement(PendingApprovalPanel, {
    pending, botName: bot.name, count: 1, index: 0,
    actions: createElement(PendingApprovalActions, { part: "primary", pending, threadId: "thread-1", bot, onCancelTurn: () => {} }),
  }));
  const button = (label: string) => [...container.querySelectorAll("button")].find((one) => one.textContent === label)!;
  return { approve: button("Approve"), decline: button("Decline"), session: button("Allow for this session") };
}
const click = (button: HTMLButtonElement) => act(async () => button.click());

describe("a waiting approval", () => {
  it("explains one-time file access without calling it a send", async () => {
    const tool = "GOOGLEDRIVE_DOWNLOAD_FILE";
    const pending = pendingApprovals([message({
      tool, allowSession: false, heldCode: "approval.held.fileLink", held: "File link",
      outboundRequest: { tool, app: "Google Drive", calls: [{ app: "Google Drive", label: "Download file" }] },
    })])[0]!;
    await draw(createElement(PendingApprovalPanel, { pending, botName: bot.name, count: 1, index: 0, actions: null }));
    expect(container.textContent).toContain("Anyone with the link");
    expect(container.textContent).toContain("one download tool");
    expect(container.textContent).not.toContain("May send");
  });

  it("offers a standing app permission separately from approving once", async () => {
    const tool = "GOOGLEDRIVE_DOWNLOAD_FILE";
    const allowKey = "app-tool:" + tool;
    const pending = pendingApprovals([message({ tool, allowKey, outboundRequest: { tool, app: "Google Drive", calls: [{ app: "Google Drive", label: "Download file" }] } })])[0]!;
    await draw(createElement(PendingApprovalActions, { pending, bot, threadId: "t", onCancelTurn: () => {} }));
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map(b => b.textContent)).toContain("Always allow for this bot");
    await click(buttons.find(b => b.textContent === "Always allow for this bot")!);
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ behavior: "allow", alwaysAllow: { botId: bot.id, key: allowKey } }));
  });

  it("says what it is, who asks and what would run, and sends nothing until answered", async () => {
    const { approve, decline } = await waitingCard();
    expect(container.querySelector("[data-approval-title]")?.textContent).toBe("Approval required");
    expect(container.textContent).toContain("Scout wants to run a command");
    expect(container.textContent).toContain("git push");
    expect(approve.disabled).toBe(false);
    expect(decline.disabled).toBe(false);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("sends one answer however often it is clicked, with every answer off while it is on its way", async () => {
    const { approve, decline, session } = await waitingCard();
    await click(approve);
    await click(approve);
    await click(decline);
    await click(session);
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch.mock.calls[0]![0]).toMatchObject({ type: "decideRequest", requestId: "request-1", behavior: "allow" });
    expect([approve.disabled, decline.disabled, session.disabled]).toEqual([true, true, true]);
    expect(approve.getAttribute("aria-busy")).toBe("true");
  });

  it("declines with one answer too", async () => {
    const { decline } = await waitingCard();
    await click(decline);
    await click(decline);
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch.mock.calls[0]![0]).toMatchObject({ behavior: "deny" });
  });

  it("can be answered again when sending the answer failed", async () => {
    const { approve } = await waitingCard();
    await click(approve);
    await act(async () => (fixture.dispatch.mock.calls[0]![0] as { onError(message: string): void }).onError("offline"));
    expect(approve.disabled).toBe(false);
    await click(approve);
    expect(fixture.dispatch).toHaveBeenCalledTimes(2);
  });
});

describe("a waiting approval in a team's own layout", () => {
  const show = async (card: Partial<NonNullable<Message["card"]>>, asker?: Bot, extra: Partial<Message> = {}) => {
    fixture.team = true;
    const pending = pendingApprovals([{ ...message(card), ...extra }])[0]!;
    await draw(createElement(PendingApprovalPanel, { pending, botName: bot.name, asker, count: 1, index: 0, actions: null }));
    return { title: container.querySelector("[data-approval-title]")?.textContent, asker: container.querySelector("[data-ask-header]")?.textContent };
  };
  const send = { tool: "GMAIL_SEND_EMAIL", outboundRequest: { tool: "GMAIL_SEND_EMAIL", app: "Gmail", calls: [{ app: "Gmail", label: "Send email" }] } };

  it("says what is asked once, as its title", async () => {
    expect(await show({})).toEqual({ title: "Scout wants to run a command", asker: undefined });
    expect(container.textContent).not.toContain("Approval required");
    expect(container.textContent).toContain("git push");
  });

  it("says on the card that the answer did not go, with the server's reason when it gave one", async () => {
    fixture.team = true;
    const { approve } = await waitingCard();
    const said = () => container.querySelector('[role="alert"]')?.textContent;
    const fail = async (reason: string) => {
      await click(approve);
      await act(async () => (fixture.dispatch.mock.lastCall![0] as { onError(message: string): void }).onError(reason));
      return said();
    };
    expect(await fail("TypeError: Failed to fetch")).toBe("Couldn't send your answer. Try again.");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "error", message: null });
    expect(await fail("Only the person who asked can answer this card.")).toBe("Only the person who asked can answer this card.");
    await click(approve);
    expect(said()).toBeUndefined();
  });

  it("names who asks in a chat with more than one bot, unless the title does", async () => {
    expect(await show({}, bot)).toEqual({ title: "Scout wants to run a command", asker: undefined });
    expect(await show(send, bot)).toEqual({ title: "Send to Gmail?", asker: "Scout" });
    expect(await show(send)).toEqual({ title: "Send to Gmail?", asker: undefined });
  });
});

describe("an answered approval, in the conversation", () => {
  const settled = async (card: Partial<NonNullable<Message["card"]>>) => {
    await draw(createElement(ApprovalCard, { bot, message: message(card), threadId: "thread-1" }));
    return container.querySelector("[data-approval-row]")!;
  };

  it("reads approved, declined or expired on one quiet line", async () => {
    expect((await settled({ answered: "allow" })).textContent).toContain("Approved");
    expect((await settled({ answered: "deny" })).textContent).toContain("Declined");
    const expired = await settled({ expired: true });
    expect(expired.textContent).toContain("No answer in time. It did not run");
    expect(expired.getAttribute("data-approval-row")).toBe("settled");
    expect(container.querySelector("button[data-approval-action], [data-ask-card]")).toBeNull();
  });
});
