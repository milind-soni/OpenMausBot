// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { setAdvancedMode } from "@/lib/interface-mode";
import { MessageActions } from "./MessageActions";
import { roomPin, userMessageMenu } from "./message-menu";

afterEach(() => setAdvancedMode(false));

it("offers Copy message ID in Advanced only", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const offered = (advanced: boolean) => {
    setAdvancedMode(advanced);
    flushSync(() => root.render(createElement(MessageActions, { side: "user", forceOpen: true, menu: userMessageMenu({ messageId: "m1", onEdit: () => {} }) })));
    flushSync(() => host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click());
    const labels = [...host.querySelectorAll("[role=menuitem]")].map((item) => item.textContent);
    flushSync(() => host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click());
    return labels;
  };
  expect(offered(false)).toEqual(["Edit message"]);
  expect(offered(true)).toEqual(["Edit message", "Copy message ID"]);
  flushSync(() => root.unmount());
  host.remove();
});

it("pins and unpins a room message on the thread it belongs to", () => {
  const dispatch = vi.fn();
  const message = { id: "m1", role: "bot", kind: "text", text: "Pin me", at: 1 } as const;
  const pin = roomPin({ id: "room", threadId: "side", pinnedMessageId: undefined }, message, dispatch)!;
  expect(pin.pinned).toBe(false);
  pin.onToggle();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "pinGroupMessage", groupId: "room", threadId: "side", messageId: "m1" });

  const unpin = roomPin({ id: "room", threadId: "side", pinnedMessageId: "m1" }, message, dispatch)!;
  expect(unpin.pinned).toBe(true);
  unpin.onToggle();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "pinGroupMessage", groupId: "room", threadId: "side", messageId: "" });
});
