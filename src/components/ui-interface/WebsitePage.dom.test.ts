// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const dispatched: unknown[] = [];
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => (action: unknown) => dispatched.push(action) }));
vi.mock("@/state/api", () => ({ api: async () => ({ framing: "unknown" }) }));
import { WebsitePage } from "./WebsitePage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { dispatched.length = 0; document.body.innerHTML = ""; });

it("saves a public address and displays it in an isolated frame", async () => {
  const bot = { id: "test", yourAccess: "edit" } as Bot;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(WebsitePage, { bot })); });
  const input = host.querySelector("input")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "https://example.com/page");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(dispatched).toEqual([{ type: "updateBot", botId: "test", patch: { uiInterfaceWebsiteUrl: "https://example.com/page" } }]);
  await act(async () => { root.render(createElement(WebsitePage, { bot: { ...bot, uiInterfaceWebsiteUrl: "https://example.com/page" } })); });
  const frame = host.querySelector("iframe")!;
  expect(frame.getAttribute("src")).toBe("https://example.com/page");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  await act(async () => { root.unmount(); });
});
