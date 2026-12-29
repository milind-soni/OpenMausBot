// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, BrowserProfile } from "@/state/store";

const world = vi.hoisted(() => ({
  state: { config: null as unknown, bots: [] as unknown[] },
  calls: [] as Array<{ path: string; body: Record<string, unknown> }>,
  dispatch: vi.fn(),
  flush: vi.fn(async () => {}),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: vi.fn(async (path: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      world.calls.push({ path, body });
      if (path === "/api/config") return { browserProfiles: body.browserProfiles };
      return { bot: { id: "scout", browserProfile: body.browserProfile } };
    }),
  };
});
vi.mock("@/state/store-select", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store-select")>();
  return {
    ...original,
    useStoreSelector: (selector: (state: unknown) => unknown) => selector(world.state),
    useStoreActions: () => ({ dispatch: world.dispatch, flushBotPatches: world.flush }),
  };
});

const { BrowserChoice } = await import("./BrowserChoice");

const bot: Bot = {
  id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", soul: "",
  notifications: true, color: "green", unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const render = async (setup: { connected?: boolean; mausbot?: boolean; profiles?: BrowserProfile[]; bot?: Partial<Bot> }) => {
  const one = { ...bot, ...setup.bot };
  world.state = {
    config: { browserProfiles: setup.profiles ?? [], browserEngine: setup.mausbot === false ? {} : { mausbot: { connected: setup.connected ?? true } } },
    bots: [one],
  };
  flushSync(() => root.render(createElement(BrowserChoice, { bot: one })));
  await settle();
};
const option = (value: string) => host.querySelector<HTMLButtonElement>(`[data-browser-choice-option="${value}"]`);
const click = async (element: Element | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await settle();
};

beforeEach(() => {
  world.calls = [];
  world.dispatch.mockClear();
  world.flush.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("BrowserChoice", () => {
  it("stays out of the way without MausBot, or while it isn't connected and the bot doesn't use it", async () => {
    await render({ mausbot: false });
    expect(host.querySelector("[data-browser-choice]")).toBeNull();
    await render({ connected: false });
    expect(host.querySelector("[data-browser-choice]")).toBeNull();
  });

  it("puts the bot on a new My Chrome (MausBot) profile in one click when there is none", async () => {
    await render({ profiles: [{ id: "profile-work", name: "Work" }] });
    expect(option("builtIn")?.getAttribute("aria-pressed")).toBe("true");
    await click(option("myChrome"));
    expect(world.calls.map((call) => call.path)).toEqual(["/api/config", "/api/bots/scout"]);
    const made = (world.calls[0]!.body.browserProfiles as BrowserProfile[]).find((profile) => profile.browser === "mausbot");
    expect(made).toMatchObject({ name: "My Chrome (MausBot)" });
    expect(world.calls[0]!.body.expectedBrowserProfiles).toEqual([{ id: "profile-work", name: "Work" }]);
    expect(world.calls[1]!.body).toEqual({ browserProfile: made!.id });
    expect(world.flush).toHaveBeenCalledWith("scout");
    expect(world.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "botPatched" }));
  });

  it("reuses the My Chrome (MausBot) profile there is, and goes back to the bot's own browser", async () => {
    const chrome: BrowserProfile = { id: "profile-chrome", name: "Mine", browser: "mausbot" };
    await render({ profiles: [chrome] });
    await click(option("myChrome"));
    expect(world.calls).toEqual([{ path: "/api/bots/scout", body: { browserProfile: "profile-chrome" } }]);

    world.calls = [];
    await render({ profiles: [chrome], connected: false, bot: { browserProfile: "profile-chrome" } });
    expect(option("myChrome")?.getAttribute("aria-pressed")).toBe("true");
    await click(option("builtIn"));
    expect(world.calls).toEqual([{ path: "/api/bots/scout", body: { browserProfile: null } }]);
  });

  it("waits for the bot's turn to end before switching", async () => {
    await render({ bot: { busy: true } });
    expect(option("myChrome")?.disabled).toBe(true);
    expect(option("myChrome")?.title).toBe("Stop this bot's turn before switching browser profiles.");
  });
});
