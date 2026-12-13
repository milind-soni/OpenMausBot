// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";

import { setAdvancedMode } from "@/lib/interface-mode";
import { MessageActions } from "./MessageActions";
import { userMessageMenu } from "./message-menu";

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
