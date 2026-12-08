// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DevPreviewCheck, DevPreviewLink } from "../../shared/dev-preview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  answers: [] as Array<DevPreviewCheck | Error>,
  asked: [] as string[],
  dispatched: [] as unknown[],
}));
vi.mock("@/state/api", () => ({
  api: async (path: string) => {
    fixture.asked.push(path);
    const answer = fixture.answers.length > 1 ? fixture.answers.shift()! : fixture.answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => (action: unknown) => fixture.dispatched.push(action) }));

const { usePanelPage } = await import("@/lib/page-open");
const { DEV_PREVIEW_RECHECK_MS, DevPreviewCard, devPreviewPath } = await import("./DevPreviewCard");

const LINK: DevPreviewLink = { url: "http://localhost:4321/", port: 4321 };
const check = (fields: Partial<DevPreviewCheck> & Pick<DevPreviewCheck, "state">) => ({ url: LINK.url, machine: "MSI", ...fields }) as DevPreviewCheck;

let root: Root;
let host: HTMLElement;
const panelPages: Array<{ botId: string; url: string }> = [];
function Panel() { usePanelPage("pepper", (page) => panelPages.push({ botId: page.botId, url: page.url })); return null; }

beforeEach(() => {
  fixture.answers = [];
  fixture.asked.length = 0;
  fixture.dispatched.length = 0;
  panelPages.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const show = () => act(async () => root.render(createElement("div", null, createElement(Panel), createElement(DevPreviewCard, { botId: "pepper", threadId: "t1", links: [LINK] }))));
const row = () => host.querySelector<HTMLElement>("[data-dev-preview]")!;
const button = () => row().querySelector("button")!;
const settle = () => act(async () => { await Promise.resolve(); });

describe("a dev server's preview offer in the chat", () => {
  it("asks the thread's machine about the address and offers to open it there while it runs", async () => {
    fixture.answers = [check({ state: "running" })];
    await show();
    expect(fixture.asked).toEqual([devPreviewPath("pepper", "t1", LINK.url)]);
    expect(fixture.asked[0]).toBe("/api/bots/pepper/browser/preview?threadId=t1&url=http%3A%2F%2Flocalhost%3A4321%2F");
    expect(row().dataset.state).toBe("running");
    expect(row().textContent).toContain("localhost:4321");
    expect(row().textContent).toContain("Running on MSI");
    expect(button().textContent).toBe("Open preview on MSI");
  });

  it("opens the address as written in the bot's own browser, after checking it still runs", async () => {
    fixture.answers = [check({ state: "running" })];
    await show();
    await act(async () => button().click());
    await settle();
    expect(fixture.asked).toEqual([devPreviewPath("pepper", "t1", LINK.url), devPreviewPath("pepper", "t1", LINK.url, true)]);
    expect(fixture.asked[1], "only Open asks to open it").toBe("/api/bots/pepper/browser/preview?threadId=t1&url=http%3A%2F%2Flocalhost%3A4321%2F&open=1");
    expect(panelPages).toEqual([{ botId: "pepper", url: LINK.url }]);
    expect(fixture.dispatched).toEqual([{ type: "toggleComputer", open: true }]);
  });

  it("opens nothing for a chat left while Open was still checking", async () => {
    fixture.answers = [check({ state: "running" })];
    await show();
    let answer!: (check: DevPreviewCheck) => void;
    fixture.answers = [new Promise<DevPreviewCheck>((resolve) => { answer = resolve; }) as unknown as DevPreviewCheck];
    await act(async () => button().click());
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => answer(check({ state: "running" })));
    await settle();
    expect(fixture.dispatched).toEqual([]);
  });

  it("does not open a server that stopped since the offer was drawn, and says so", async () => {
    fixture.answers = [check({ state: "running" }), check({ state: "stopped" })];
    await show();
    await act(async () => button().click());
    await settle();
    expect(panelPages).toEqual([]);
    expect(fixture.dispatched).toEqual([]);
    expect(row().dataset.state).toBe("stopped");
    expect(row().textContent).toContain("Stopped on MSI");
    expect(button().textContent).toBe("Check again");
  });

  it("notices a server that stops while the offer is on screen", async () => {
    vi.useFakeTimers();
    fixture.answers = [check({ state: "running" }), check({ state: "stopped" })];
    await show();
    expect(row().dataset.state).toBe("running");
    await act(async () => { await vi.advanceTimersByTimeAsync(DEV_PREVIEW_RECHECK_MS); });
    expect(row().dataset.state).toBe("stopped");
  });

  it("says why the machine's browser cannot show it, and offers no Open", async () => {
    for (const [reason, words] of [
      ["browser-off", "Turn on this bot’s browser"],
      ["sandbox", "sandbox"],
      ["cloud", "MausBot Cloud"],
      ["omb-port", "OpenMausBot’s own"],
      ["refused", "Your own computer’s settings"],
    ] as const) {
      fixture.answers = [check({ state: "unavailable", reason })];
      await show();
      expect(row().textContent, reason).toContain(words);
      expect(button().textContent, reason).toBe("Check again");
      act(() => root.unmount());
      root = createRoot(host);
    }
  });

  it("says when the machine cannot be reached, never falling back to this device's own localhost", async () => {
    fixture.answers = [new Error("offline")];
    await show();
    expect(row().dataset.state).toBe("failed");
    expect(row().textContent).toContain("Couldn’t reach the computer running this chat");
    expect(host.querySelector("a")).toBeNull();
    await act(async () => button().click());
    expect(panelPages).toEqual([]);
  });
});
