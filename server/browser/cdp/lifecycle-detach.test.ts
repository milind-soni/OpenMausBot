import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeChrome } from "../testing/fake-chrome.ts";
import { CdpBrowser } from "./browser.ts";
import type { CdpTransport } from "./transport.ts";

const browsers: CdpBrowser[] = [];
afterEach(() => {
  for (const browser of browsers.splice(0)) browser.disconnect();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open() {
  const chrome = new FakeChrome();
  let loading = false;
  const transport: CdpTransport = {
    send: (message) => chrome.send(message),
    onClose: (listener) => chrome.onClose(listener),
    close: () => chrome.close(),
    onMessage: (listener) => chrome.onMessage((message) => {
      const event = JSON.parse(message) as { method?: string; params?: { name?: string } };
      if (loading && event.method === "Page.lifecycleEvent" && event.params?.name === "load") return;
      listener(message);
    }),
  };
  const browser = await CdpBrowser.connect(transport, { permissions: false, viewport: null });
  browsers.push(browser);
  const page = await browser.waitForPage();
  return { chrome, page, holdLoad: () => { loading = true; } };
}

describe("navigation when its renderer goes away", () => {
  it.each(["tab", "browser"])("rejects an in-flight navigation immediately when the %s closes", async (closing) => {
    const { chrome, page, holdLoad } = await open();
    vi.useFakeTimers();
    holdLoad();
    const wait = vi.spyOn(page.lifecycle, "waitFor");
    let result: unknown;
    void page.navigate("https://example.test/loading", { timeoutMs: 15_000 }).then(
      (value) => { result = value; }, (error: unknown) => { result = error; },
    );
    await vi.waitFor(() => expect(wait).toHaveBeenCalledWith("load", expect.anything()));
    expect(result).toBeUndefined();
    if (closing === "browser") chrome.exit();
    else chrome.event("Target.detachedFromTarget", { sessionId: page.session.id, targetId: page.targetId });
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toMatchObject({ code: "closed" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases document waits on detach and refuses later waits without arming timers", async () => {
    const { chrome, page } = await open();
    vi.useFakeTimers();
    const results: unknown[] = [];
    void page.lifecycle.nextDocument(15_000).catch((error: unknown) => results.push(error));
    void page.lifecycle.waitFor("networkidle", { timeoutMs: 15_000 }).catch((error: unknown) => results.push(error));
    expect(vi.getTimerCount()).toBe(2);
    chrome.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([expect.objectContaining({ code: "closed" }), expect.objectContaining({ code: "closed" })]);
    expect(vi.getTimerCount()).toBe(0);
    await expect(page.lifecycle.nextDocument(15_000)).rejects.toMatchObject({ code: "closed" });
    await expect(page.lifecycle.waitFor("load", { timeoutMs: 15_000 })).rejects.toMatchObject({ code: "closed" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still resolves current-document events and times out a live page that never finishes", async () => {
    const { chrome, page } = await open();
    vi.useFakeTimers();
    const next = page.lifecycle.nextDocument(1_000);
    const load = page.lifecycle.waitFor("load", { loaderId: "new", timeoutMs: 1_000 });
    chrome.event("Page.lifecycleEvent", { frameId: page.targetId, loaderId: "new", name: "init" }, page.session.id!);
    chrome.event("Page.lifecycleEvent", { frameId: page.targetId, loaderId: "new", name: "load" }, page.session.id!);
    await vi.advanceTimersByTimeAsync(0);
    await expect(next).resolves.toBe("new");
    await expect(load).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    const idle = page.lifecycle.waitFor("networkidle", { timeoutMs: 100 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    await expect(idle).resolves.toMatchObject({ code: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
