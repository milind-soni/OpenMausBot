// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotPendingItem } from "../../../shared/bot-pending";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatched: [] as unknown[], reply: null as null | Promise<unknown>, paths: [] as string[], wide: false }));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (path: string) => { fixture.paths.push(path); return fixture.reply; },
    useStore: () => ({ state: original.initialState, dispatch: (action: unknown) => fixture.dispatched.push(action) }),
  };
});
vi.mock("@/lib/use-media-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/use-media-query")>(),
  useMediaQuery: () => fixture.wide,
}));

const { PendingCard } = await import("./Pending");

const HOUR = 60 * 60_000;
let root: Root;
let host: HTMLElement;
const scout = { id: "scout", name: "Scout", threadId: "t1", tasks: [{ threadId: "t1", title: "Release watch" }, { threadId: "t2", title: "Deploys" }] } as unknown as Bot;
const render = (bot: Bot = scout) => flushSync(() => root.render(createElement(PendingCard, { bot })));
const rows = () => [...host.querySelectorAll("[data-panel-pending]")];
const items: BotPendingItem[] = [
  { kind: "checkBack", id: "c1", threadId: "t1", text: "Look at the build", at: Date.now() + HOUR },
  { kind: "wait", id: "w1", threadId: "t2", text: "Wait for the deploy", at: Date.now() + 2 * HOUR },
];

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.dispatched = [];
  fixture.paths = [];
  fixture.wide = false;
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("Waiting to happen", () => {
  it("lists each check-back and wait with its conversation, soonest first", async () => {
    fixture.reply = Promise.resolve({ items });
    render();
    expect(fixture.paths).toEqual(["/api/bots/scout/pending"]);
    expect(host.innerHTML).toBe("");
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(host.querySelector("section")?.getAttribute("aria-label")).toBe("Waiting to happen");
    expect(rows().map((row) => row.getAttribute("data-panel-pending"))).toEqual(["checkBack", "wait"]);
    expect(rows()[0]!.textContent).toMatch(/^Look at the buildWill check back .+ · Release watch$/);
    expect(rows()[1]!.textContent).toMatch(/^Wait for the deployWaiting, until .+ at the latest · Deploys$/);
  });

  it("opens another conversation on click and closes the panel on a phone", async () => {
    fixture.reply = Promise.resolve({ items });
    render();
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    flushSync(() => (rows()[1] as HTMLElement).click());
    expect(fixture.dispatched).toContainEqual({ type: "switchTask", botId: "scout", threadId: "t2" });
    expect(fixture.dispatched).toContainEqual({ type: "toggleSettings", open: false });
  });

  it("leaves the open conversation and a wide panel as they are", async () => {
    fixture.wide = true;
    fixture.reply = Promise.resolve({ items });
    render();
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    flushSync(() => (rows()[0] as HTMLElement).click());
    expect(fixture.dispatched).toEqual([]);
  });

  it("goes back to the open conversation when a switch away from it is still pending, and does not restart that switch", async () => {
    fixture.wide = true;
    fixture.reply = Promise.resolve({ items });
    render({ ...scout, switchingTo: "t2" } as Bot);
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    flushSync(() => (rows()[0] as HTMLElement).click());
    expect(fixture.dispatched).toContainEqual({ type: "switchTask", botId: "scout", threadId: "t1" });
    fixture.dispatched = [];
    flushSync(() => (rows()[1] as HTMLElement).click());
    expect(fixture.dispatched).toEqual([]);
  });

  it("reads the list again when a turn ends, and hides once nothing waits", async () => {
    fixture.reply = Promise.resolve({ items });
    render();
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    fixture.reply = Promise.resolve({ items: [] });
    render({ ...scout, busy: true } as Bot);
    render();
    expect(fixture.paths).toHaveLength(3);
    await vi.waitFor(() => expect(host.innerHTML).toBe(""));
  });

  it("reads the list again when one conversation starts or ends while another keeps the bot busy", async () => {
    const busy = (working: string[]) => ({ ...scout, busy: true, tasks: scout.tasks!.map((task) => ({ ...task, busy: working.includes(task.threadId) })) }) as Bot;
    fixture.reply = Promise.resolve({ items: [] });
    render(busy(["t1"]));
    render(busy(["t1", "t2"]));
    fixture.reply = Promise.resolve({ items });
    render(busy(["t1"]));
    expect(fixture.paths).toHaveLength(3);
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
  });

  it("says when the list could not load, and tries again on request", async () => {
    fixture.reply = Promise.reject(new Error("offline"));
    render();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't load what this bot has waiting. Try again"));
    fixture.reply = Promise.resolve({ items });
    flushSync(() => (host.querySelector("[data-panel-pending-retry]") as HTMLElement).click());
    expect(fixture.paths).toHaveLength(2);
    await vi.waitFor(() => expect(rows()).toHaveLength(2));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
