// A chat's own window: `popout=1` on the address says this page is one and keeps the chat on the address, and the page asks
// for a window only where the desktop can open one.
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

/** A page opened at `search`, with `ogb` for its desktop bridge: a fresh module registry each time, as a load is. */
async function page(search: string, ogb?: unknown) {
  const replaceState = vi.fn();
  vi.stubGlobal("window", { location: { pathname: "/", search, hash: "" }, history: { replaceState }, ogb });
  vi.resetModules();
  return { ...(await import("./chat-popout")), ...(await import("./thread-refs")), replaceState };
}

it("popout=1 on the address says this page is a chat's own window, which keeps the chat on its address", async () => {
  const own = await page("?thread=t-1&bot=scout&popout=1");
  expect(own.popoutAddress()).toBe(true);
  expect(own.popoutChat()).toEqual({ thread: "t-1", bot: "scout" });
  expect(own.takeThreadLinkFromLocation()).toBe("openmausbot://thread/t-1?bot=scout");
  expect(own.replaceState).toHaveBeenCalledWith(null, "", "/?thread=t-1&bot=scout&popout=1");
  const main = await page("?thread=t-1&bot=scout");
  expect(main.popoutAddress()).toBe(false);
  expect(main.popoutChat()).toBeNull();
  expect(main.takeThreadLinkFromLocation()).toBe("openmausbot://thread/t-1?bot=scout");
  expect(main.replaceState).toHaveBeenCalledWith(null, "", "/");
  const spelled = await page("?popout=true");
  expect(spelled.popoutAddress()).toBe(false);
  expect(await page("?popout=1").then((page) => page.popoutChat())).toBeNull();
  expect(await page("?thread=t-2&popout=1").then((page) => page.popoutChat())).toEqual({ thread: "t-2", bot: null });
});

it("asks for a window only where the desktop can open one, with the chat's link", async () => {
  const open = vi.fn().mockResolvedValue(true);
  const browser = await page("/");
  expect(browser.openChatWindow({ chatWindows: true })).toBeNull();
  const desktop = await page("/", { chatPopout: { open } });
  expect(desktop.openChatWindow(undefined)).toBeNull();
  expect(desktop.openChatWindow({ chatWindows: false })).toBeNull();
  const ask = desktop.openChatWindow({ chatWindows: true });
  expect(ask).toBeTypeOf("function");
  ask!("t 1", "scout & co");
  expect(open).toHaveBeenCalledWith("openmausbot://thread/t%201?bot=scout%20%26%20co");
  open.mockRejectedValueOnce(new Error("The window could not be made"));
  expect(() => ask!("t", "b")).not.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

it("only the page's own switch to its chat, failing, is news of the chat", async () => {
  const own = await page("?thread=t-1&bot=scout&popout=1");
  expect(own.ownChatFailedToOpen()).toBe(false);
  own.ownChatSwitchFailed({ botId: "scout", threadId: "t-2" });
  own.ownChatSwitchFailed({ botId: "other", threadId: "t-1" });
  expect(own.ownChatFailedToOpen()).toBe(false);
  own.ownChatSwitchFailed({ botId: "scout", threadId: "t-1" });
  expect(own.ownChatFailedToOpen()).toBe(true);
  // An address naming only the chat: whichever bot's switch to it failed.
  const unbound = await page("?thread=t-1&popout=1");
  unbound.ownChatSwitchFailed({ botId: "other", threadId: "t-1" });
  expect(unbound.ownChatFailedToOpen()).toBe(true);
  const main = await page("?thread=t-1&bot=scout");
  main.ownChatSwitchFailed({ botId: "scout", threadId: "t-1" });
  expect(main.ownChatFailedToOpen()).toBe(false);
});

it("a chat's own window stops waiting for its chat once told, and no other page waits", async () => {
  const own = await page("?thread=t-1&bot=scout&popout=1");
  expect(own.ownChatWaitOver()).toBe(false);
  own.ownChatWaitEnded();
  expect(own.ownChatWaitOver()).toBe(true);
  const main = await page("/?thread=t-1&bot=scout");
  expect(main.ownChatWaitOver()).toBe(false);
});
