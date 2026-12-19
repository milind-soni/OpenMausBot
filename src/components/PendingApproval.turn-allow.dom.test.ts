// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store-select", async (original) => ({ ...await original<typeof import("@/state/store-select")>(), useStoreDispatch: () => fixture.dispatch }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

import { pendingApprovals, PendingApprovalActions } from "./PendingApproval";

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
  fixture.dispatch.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("PendingApprovalActions turn-scoped allow", () => {
  it("renders Allow for this request and dispatches allowTurn without always/alwaysAllow", async () => {
    const pending = pendingApprovals([message({ allowSession: true })])[0]!;
    await act(async () => root.render(createElement(PendingApprovalActions, {
      pending,
      bot,
      threadId: "thread-1",
      onCancelTurn: () => {},
    })));
    const buttons = [...container.querySelectorAll("button")];
    const allowTurnBtn = buttons.find((btn) => btn.textContent === "Allow for this request");
    expect(allowTurnBtn).toBeTruthy();

    await act(async () => allowTurnBtn!.click());
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch.mock.calls[0]![0]).toMatchObject({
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
    await act(async () => root.render(createElement(PendingApprovalActions, {
      pending,
      bot,
      threadId: "thread-1",
      onCancelTurn: () => {},
    })));
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.find((btn) => btn.textContent === "Allow for this request")).toBeUndefined();
  });
});
