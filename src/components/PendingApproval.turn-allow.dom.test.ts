// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import { inStore } from "@/testing/in-store";

const dispatch = vi.fn();
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

import { pendingApprovals, PendingApprovalActions, type Pending } from "./PendingApproval";

const bot = { id: "bot-1", name: "Scout" } as Bot;
const message = (card: Partial<NonNullable<Message["card"]>> = {}): Message => ({
  id: "approval-turn-1",
  at: 1,
  role: "bot",
  kind: "options",
  card: {
    title: "Approval needed",
    subtitle: "Read README.md",
    options: ["Allow", "Deny"],
    tool: "Read",
    requestId: "request-turn-1",
    allowTurn: true,
    ...card,
  },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  dispatch.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const draw = (pending: Pending) => act(async () => root.render(inStore(
  createElement(PendingApprovalActions, { pending, bot, threadId: "thread-1", onCancelTurn: () => {} }), { dispatch },
)));

describe("PendingApprovalActions turn-scoped allow", () => {
  it("renders Allow for this request and dispatches allowTurn without always/alwaysAllow", async () => {
    const pending = pendingApprovals([message({ allowSession: true })])[0]!;
    await draw(pending);
    const buttons = [...container.querySelectorAll("button")];
    const allowTurnBtn = buttons.find((btn) => btn.textContent === "Allow for this request");
    expect(allowTurnBtn).toBeTruthy();

    await act(async () => allowTurnBtn!.click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({
      type: "decideRequest",
      threadId: "thread-1",
      requestId: "request-turn-1",
      behavior: "allow",
      allowTurn: true,
      always: undefined,
      alwaysAllow: undefined,
    });
  });

  it("omits Allow for this request when allowTurn is absent", async () => {
    const pending = pendingApprovals([message({ allowTurn: undefined })])[0]!;
    await draw(pending);
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.find((btn) => btn.textContent === "Allow for this request")).toBeUndefined();
  });
});
