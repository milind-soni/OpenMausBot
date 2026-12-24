// A refused address must leave the page as it is: an open confirm/prompt stays open, and the bot hears only
// the refusal. Before the fix, `leaving` answered the dialog first and only then did `agentUrl` reject the
// credentialed URL, so a refused navigate still dismissed what the page was asking.
import { describe, expect, it } from "vitest";

import { executeTool, type ToolContext } from "./dispatch.ts";
import type { Tab } from "./tabs.ts";

interface FakeDialog { type: string; message: string }

function fixture() {
  let dialog: FakeDialog | null = { type: "confirm", message: "Leave?" };
  const navigated: string[] = [];
  const page = {
    dialogs: {
      get pending() { return dialog; },
      async answer() { dialog = null; },
    },
    url: () => "https://news.example/",
    title: () => "News",
    frames: { mainFrameId: "main" },
    navigate: async (url: string) => { navigated.push(url); return { url, status: 200 }; },
    back: async () => ({ url: "https://news.example/back", status: 200 }),
    forward: async () => ({ url: "https://news.example/fwd", status: 200 }),
    reload: async () => ({ url: "https://news.example/", status: 200 }),
    bringToFront: async () => {},
  };
  const tab = { id: "t1", page, control: { agent: (_id: string, run: () => Promise<unknown>) => run() } } as unknown as Tab;
  const context = {
    control: { agent: (_tab: unknown, run: () => Promise<unknown>) => run() },
    tabs: { get: () => tab, list: () => [tab] },
    active: () => tab,
    deadline: Date.now() + 20_000,
    secretOnPage: async () => false,
    health: () => null,
    paused: async (_tab: Tab, work: () => Promise<unknown>) => work(),
  } as unknown as ToolContext;
  const stillOpen = () => dialog !== null;
  return { context, tab, stillOpen, navigated };
}

// The service turns the thrown refusal into an error result; what this file pins is the side effect, which
// must not run when the address is refused.
const refusal = async (run: () => Promise<unknown>) => {
  try { await run(); return null; } catch (error) { return error as Error; }
};

describe("a refused address", () => {
  it("leaves an open dialog in place on navigate", async () => {
    const { context, stillOpen, navigated } = fixture();
    const error = await refusal(() => executeTool(context, { name: "agent_browser_navigate", input: { url: "https://user:pass@example.com/" } } as never));
    expect(error?.message).toContain("username or password");
    expect(stillOpen()).toBe(true);
    expect(navigated).toEqual([]);
  });

  it("leaves an open dialog in place on a read that names an address", async () => {
    const { context, stillOpen, navigated } = fixture();
    const error = await refusal(() => executeTool(context, { name: "agent_browser_read", input: { url: "https://user:pass@example.com/" } } as never));
    expect(error?.message).toContain("username or password");
    expect(stillOpen()).toBe(true);
    expect(navigated).toEqual([]);
  });

  it("still dismisses the dialog for an accepted address", async () => {
    const { context, stillOpen, navigated } = fixture();
    await executeTool(context, { name: "agent_browser_navigate", input: { url: "https://news.example/story" } } as never);
    expect(stillOpen()).toBe(false);
    expect(navigated).toEqual(["https://news.example/story"]);
  });
});
