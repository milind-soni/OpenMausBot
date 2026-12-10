import { afterEach, describe, expect, it } from "vitest";

import { FakeChrome } from "../testing/fake-chrome.ts";
import { CdpBrowser } from "./browser.ts";
import type { Params } from "./connection.ts";
import type { CdpTransport } from "./transport.ts";

const browsers: CdpBrowser[] = [];
afterEach(() => { for (const browser of browsers.splice(0)) browser.disconnect(); });

async function open(refuse: (params: Params) => string | undefined) {
  const chrome = new FakeChrome({
    startUrls: ["https://example.test/form"],
    documents: () => ({ title: "Form", text: "", elements: [{ role: "textbox", name: "Text", selector: "#field", editable: true }] }),
  });
  const keys: Params[] = [];
  let receive: (message: string) => void = () => {};
  const transport: CdpTransport = {
    send(message) {
      const command = JSON.parse(message) as { id: number; method: string; params: Params };
      if (command.method === "Input.dispatchKeyEvent") {
        keys.push(command.params);
        const error = refuse(command.params);
        if (error) {
          queueMicrotask(() => receive(JSON.stringify({ id: command.id, error: { message: error } })));
          return;
        }
      }
      chrome.send(message);
    },
    onMessage: (listener) => { receive = listener; chrome.onMessage(listener); },
    onClose: (listener) => chrome.onClose(listener),
    close: () => chrome.close(),
  };
  const browser = await CdpBrowser.connect(transport, { permissions: false, viewport: null });
  browsers.push(browser);
  return { page: await browser.waitForPage(), keys };
}

describe("keyboard actions that Chrome refuses partway through", () => {
  it("releases modifiers even when a later modifier's keydown fails", async () => {
    const { page, keys } = await open((event) => event.type === "rawKeyDown" && event.key === "Shift" ? "shift refused" : undefined);
    await expect(page.press("Control+Shift+A")).rejects.toThrow("shift refused");
    expect(keys.filter((event) => event.type === "keyUp").map((event) => event.key)).toEqual(["Shift", "Control"]);
    expect(page.keyboard.modifiers).toBe(0);
    await page.press("b");
    expect(keys.at(-2)).toMatchObject({ type: "keyDown", key: "b", text: "b", modifiers: 0, autoRepeat: false });
  });

  it("releases the main key as well as modifiers after its keydown fails", async () => {
    let failed = false;
    const { page, keys } = await open((event) => {
      if (!failed && event.type !== "keyUp" && event.code === "KeyA") { failed = true; return "key refused"; }
      if (event.type === "keyUp" && event.code === "ShiftLeft") return "shift release refused";
      return undefined;
    });
    await expect(page.press("Control+Shift+A")).rejects.toThrow("key refused");
    expect(keys.filter((event) => event.type === "keyUp").map((event) => event.code)).toEqual(["KeyA", "ShiftLeft", "ControlLeft"]);
    await page.press("a");
    expect(keys.at(-2)).toMatchObject({ key: "a", text: "a", modifiers: 0, autoRepeat: false });
  });

  it("attempts every release and preserves the first error when several keyups fail", async () => {
    const { page, keys } = await open((event) => event.type === "keyUp" && event.code !== "ControlLeft" ? `${String(event.code)} release refused` : undefined);
    await expect(page.press("Control+Shift+A")).rejects.toThrow("KeyA release refused");
    expect(keys.filter((event) => event.type === "keyUp").map((event) => event.code)).toEqual(["KeyA", "ShiftLeft", "ControlLeft"]);
    expect(page.keyboard.modifiers).toBe(0);
  });

  it("cleans up shifted text input and keeps the next character from auto-repeating", async () => {
    let failed = false;
    const { page, keys } = await open((event) => {
      if (!failed && event.type === "keyDown" && event.code === "KeyA") { failed = true; return "text refused"; }
      return undefined;
    });
    await expect(page.type({ selector: "#field" }, "A")).rejects.toThrow("text refused");
    expect(keys.filter((event) => event.type === "keyUp").map((event) => event.code)).toEqual(["KeyA", "ShiftLeft"]);
    await page.type({ selector: "#field" }, "a");
    expect(keys.at(-2)).toMatchObject({ key: "a", text: "a", modifiers: 0, autoRepeat: false });
  });
});
