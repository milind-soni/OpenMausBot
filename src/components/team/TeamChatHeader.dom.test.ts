// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, Bot, Message, Task } from "@/state/store";

const now = vi.hoisted(() => ({ live: new Set<string>(), call: false, sheet: vi.fn() }));
vi.mock("@/hooks/use-live-tool-ids", () => ({ useLiveToolIds: () => now.live }));
vi.mock("@/lib/team-sheets", async (original) => ({ ...await original<typeof import("@/lib/team-sheets")>(), openTeamSheet: now.sheet }));
vi.mock("@/lib/live-call-media", async (original) => {
  const real = await original<typeof import("@/lib/live-call-media")>();
  return { ...real, useLiveMedia: () => (now.call ? { ...real.liveMedia(), phase: "live", botId: "helpdesk", threadId: "help" } : real.liveMedia()) };
});

const { TeamChatHeader } = await import("./TeamChatHeader");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");

const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "triage", name: "Prod triage", threadId: "mine", title: "", description: "", color: "green", unread: false, notifications: true, messages: [],
  modelSelection: { instanceId: "test", model: "test" }, access: { everyone: "chat", people: {} }, yourAccess: "edit",
  tasks: [{ threadId: "mine", title: "Mine", createdAt: 1, updatedAt: 2, private: true } as Task], ...extra,
} as Bot);
const NOBODY = { access: { everyone: "none", people: {} } } as Partial<Bot>;
const BROWSING = { id: "open-page", at: 1, role: "bot", kind: "tool", tool: { name: "mcp__browser__browser_navigate" } } as unknown as Message;

const dispatch = vi.fn();
let host: HTMLDivElement, root: Root;
const q = (selector: string) => host.querySelector<HTMLElement>(selector);
const reach = () => { const node = q("[data-bot-reach]"); return node && [node.dataset.botReach, node.textContent, node.tagName]; };
const draw = async (value: Bot, { own = true, state = {} }: { own?: boolean; state?: Partial<AppState> } = {}) => act(async () => root.render(createElement(BotEditorStore, {
  value: { state: { ...initialState, bots: [value], selectedId: value.id, ...state } as unknown as AppState, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: createElement(TeamChatHeader, { bot: value, messages: [BROWSING], own, avatar: {} as never }),
})));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  setLocale("en");
  now.live = new Set();
  now.call = false;
  now.sheet.mockReset();
  dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("who can use the bot", () => {
  it("is Share for a team's bot and Private for one's own, and both open its sharing", async () => {
    await draw(bot());
    expect(reach()).toEqual(["share", "Share", "BUTTON"]);
    await draw(bot(NOBODY));
    expect(reach()).toEqual(["private", "Private", "BUTTON"]);
    await act(async () => q("[data-bot-reach]")!.click());
    expect(now.sheet).toHaveBeenCalledWith({ kind: "share", botId: "triage" });
  });

  it("does not call someone else's unshared bot private to the admin who reads its main chat", async () => {
    await draw(bot(NOBODY), { own: false });
    expect(reach()).toEqual(["share", "Share", "BUTTON"]);
  });

  it("is a plain word on the person's own MausBot, which cannot be shared", async () => {
    await draw(bot({ defaultBot: { person: "ada@acme.test" }, access: undefined }));
    expect(reach()).toEqual(["own", "Private", "SPAN"]);
  });

  it("is absent for someone who may only use the bot", async () => {
    await draw(bot({ yourAccess: "chat", access: undefined }));
    expect(reach()).toBeNull();
  });
});

describe("who else reads the conversation", () => {
  const pill = () => q("[data-chathead-pill]")!.textContent;
  const reading = (extra: Partial<Task>) => bot({ tasks: [{ threadId: "mine", title: "Mine", createdAt: 1, updatedAt: 2, ...extra } as Task] });

  it("stands beside the name, and beside none that is the person's own or on a bot nobody shares", async () => {
    await draw(reading({ private: true }));
    expect(pill()).toBe("Prod triage");
    await draw(reading({ sharedChat: true }), { own: false });
    expect(pill()).toBe("Prod triageShared chat");
    await draw(reading({ shared: true }), { own: false });
    expect(pill()).toBe("Prod triageShared");
    await draw(reading({ shared: true, sharedWith: { name: "Bob Chen", byYou: true } }), { own: false });
    expect(pill()).toBe("Prod triageShared with Bob Chen");
    await draw({ ...reading({ sharedChat: true }), ...NOBODY }, { own: false });
    expect(pill()).toBe("Prod triage");
  });
});

describe("the bot's screen", () => {
  it("can be watched only while a tool is using it and its panel is closed", async () => {
    await draw(bot());
    expect(q('[data-testid="watch-screen"]')).toBeNull();
    now.live = new Set(["open-page"]);
    await draw(bot());
    await act(async () => q('[data-testid="watch-screen"]')!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true });
    await draw(bot(), { state: { computerOpen: true } });
    expect(q('[data-testid="watch-screen"]')).toBeNull();
  });
});

it("puts a call with another bot first, which leads back to it, then a live screen, then who can use the bot", async () => {
  const helpdesk = { ...bot(), id: "helpdesk", name: "Helpdesk", threadId: "help", tasks: [{ threadId: "help", title: "Help", createdAt: 1, updatedAt: 2 } as Task] };
  now.live = new Set(["open-page"]);
  now.call = true;
  await draw(bot(), { state: { bots: [bot(), helpdesk] } });
  const [call, ...rest] = [...q("[data-bot-reach]")!.parentElement!.children] as HTMLElement[];
  expect(call!.title).toContain("Helpdesk");
  expect(rest.map((part) => part.dataset.testid ?? part.dataset.botReach)).toEqual(["watch-screen", "share"]);
  await act(async () => call!.click());
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ botId: "helpdesk", threadId: "help" }));
});
