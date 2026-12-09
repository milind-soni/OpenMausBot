import { describe, expect, it, vi } from "vitest";

import { ConnectedBackend, type OpenRequest } from "./backends.ts";
import { FakeChrome } from "./testing/fake-chrome.ts";

const request: OpenRequest = {
  key: "bot:connected", mode: "headless", fresh: false,
  viewport: { width: 1280, height: 800 }, downloadDir: "/unused-downloads",
};

function backend() {
  const chrome = new FakeChrome();
  const close = vi.spyOn(chrome, "close");
  const connected = new ConnectedBackend("cdp-url", async () => "ws://example.test/devtools/browser/fixture", async () => chrome);
  return { chrome, close, connected };
}

describe("connected browser startup", () => {
  it.each(["Target.setDiscoverTargets", "Browser.getVersion"])("releases the DevTools connection when %s fails", async (method) => {
    const { chrome, close, connected } = backend();
    const send = chrome.send.bind(chrome);
    const failure = new Error("the browser refused startup");
    chrome.send = (message) => {
      if ((JSON.parse(message) as { method: string }).method === method) throw failure;
      send(message);
    };
    await expect(connected.open(request)).rejects.toBe(failure);
    expect(close).toHaveBeenCalledTimes(1);
    expect(chrome.sent.some((sent) => sent.method === "Browser.close")).toBe(false);
  });

  it("keeps a successful connection open until its owner disconnects", async () => {
    const { chrome, close, connected } = backend();
    const opened = await connected.open(request);
    expect(opened.browser.connected).toBe(true);
    expect(close).not.toHaveBeenCalled();
    await opened.close();
    await expect(opened.exited).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(1);
    expect(chrome.sent.some((sent) => sent.method === "Browser.close")).toBe(false);
  });
});
