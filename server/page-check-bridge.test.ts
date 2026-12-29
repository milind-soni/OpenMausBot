import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

import { APP_LIMITS, type AppConnectorUse, type AppUse } from "../shared/app.ts";
import { botHtmlDocument } from "../shared/app-frame/document.ts";
import { APP_HELPER_SOURCE } from "../shared/app-frame/helper.ts";
import { PAGE_IN_REPLY_MAX_HEIGHT } from "../shared/app-frame/page-rules.ts";
import { checkHostContext, createCheckBridge, NOT_IN_A_CHECK } from "./page-check-bridge.ts";

const closing: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of closing.splice(0)) await close(); });

interface Mausbot {
  theme: string;
  send(text: string): Promise<void>;
  open(url: string): Promise<void>;
  setContext(text: string): Promise<void>;
  data: { query(sql: string): Promise<unknown> };
  state: { get(key: string): Promise<unknown>; set(key: string, value?: unknown): Promise<void>; keys(): Promise<string[]> };
  connectors: { call(name: string, tool: string): Promise<unknown>; list(): Promise<unknown[]> };
}

/** A page with the reply's own helper in it, talking to a check's bridge. */
function checkedPage(declared: { uses?: AppUse[]; connectors?: AppConnectorUse[] } = {}) {
  const page = new Window();
  Object.defineProperty(page.document, "readyState", { value: "complete" });
  const listeners = new Set<(event: { source: unknown; data: unknown }) => void>();
  const parent = { postMessage: (data: unknown) => { const copy = structuredClone(data); queueMicrotask(() => bridge.receive(copy)); } };
  const frame: Record<string, unknown> = {
    parent, innerWidth: 728, innerHeight: 80,
    addEventListener: (type: string, listener: (event: { source: unknown; data: unknown }) => void) => { if (type === "message") listeners.add(listener); },
    getComputedStyle: () => ({ position: "static" }),
  };
  const bridge = createCheckBridge({
    doc: botHtmlDocument({ messageId: "check", rev: 0, html: "<p>x</p>", ...declared }), width: 728, theme: "light",
    post: (message) => { const copy = structuredClone(message); queueMicrotask(() => { for (const listener of listeners) listener({ source: parent, data: copy }); }); },
    resize: () => {},
  });
  closing.push(() => bridge.close(), () => page.happyDOM.close());
  new Function("window", "document", "ResizeObserver", "requestAnimationFrame", APP_HELPER_SOURCE)(
    frame, page.document, undefined, (run: () => void) => setTimeout(run, 0));
  return { mausbot: frame.mausbot as Mausbot, root: page.document.documentElement };
}

describe("the bridge a page is checked with", () => {
  it("tells the page what the reply's frame does: the stock skin on the chat's ground, its width and how tall it may be", () => {
    expect(checkHostContext(728, "dark")).toMatchObject({
      theme: "dark", displayMode: "inline", containerDimensions: { width: 728, maxHeight: PAGE_IN_REPLY_MAX_HEIGHT },
      styles: { variables: { "--color-background-primary": "#171717", "--color-text-primary": "#f5f5f5", "--color-text-info": "#7fc0ff" } },
    });
    expect(checkHostContext(390, "light")).toMatchObject({
      theme: "light", containerDimensions: { width: 390 }, styles: { variables: { "--color-background-primary": "#ffffff", "--color-text-primary": "#0b0b0c" } },
    });
  });

  it("settles what the page waits for, and does nothing only a click may do", async () => {
    const { mausbot, root } = checkedPage();
    await mausbot.setContext("Zoomed on March");
    expect(mausbot.theme).toBe("light");
    expect(root.getAttribute("data-theme")).toBe("light");
    expect(root.style.getPropertyValue("--color-background-primary")).toBe("#ffffff");
    await expect(mausbot.send("Book it")).rejects.toThrow("only after the person clicks");
    await expect(mausbot.open("https://example.com/")).rejects.toThrow("only after the person clicks");
  });

  it("keeps the page's state for this check only, within what a page may keep", async () => {
    const { mausbot } = checkedPage({ uses: ["state"] });
    await mausbot.state.set("filter", { month: "March" });
    await mausbot.state.set("gone", 1);
    await mausbot.state.set("gone");
    expect(await mausbot.state.get("filter")).toEqual({ month: "March" });
    expect(await mausbot.state.get("toString")).toBeUndefined();
    expect(await mausbot.state.keys()).toEqual(["filter"]);
    await expect(mausbot.state.set("big", "x".repeat(APP_LIMITS.pageStateValueBytes))).rejects.toThrow(/at most/);
    expect(await checkedPage({ uses: ["state"] }).mausbot.state.keys()).toEqual([]);
  });

  it("reaches neither the bot's data nor a connected app, and refuses what the page did not declare as the reply does", async () => {
    const { mausbot } = checkedPage({ uses: ["data"], connectors: [{ connector: "gmail", tools: ["GMAIL_FETCH_EMAILS"] }] });
    await expect(mausbot.data.query("select 1")).rejects.toThrow(`mausbot.data.query ${NOT_IN_A_CHECK}`);
    await expect(mausbot.connectors.call("gmail", "GMAIL_FETCH_EMAILS")).rejects.toThrow(`mausbot.connectors.call ${NOT_IN_A_CHECK}`);
    await expect(mausbot.connectors.list()).rejects.toThrow(`mausbot.connectors.list ${NOT_IN_A_CHECK}`);
    await expect(mausbot.connectors.call("gmail", "GMAIL_SEND_EMAIL")).rejects.toThrow("did not declare GMAIL_SEND_EMAIL");
    const undeclared = checkedPage().mausbot;
    await expect(undeclared.data.query("select 1")).rejects.toThrow('did not declare "data"');
    await expect(undeclared.state.keys()).rejects.toThrow('did not declare "state"');
  });
});
