// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DirectMessages } from "@/components/DirectMessages";
import { TeamDirect } from "@/components/lazy-views";
import { setLocale } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { setDirectChats, useDirectChats } from "@/state/direct-chats";
import { BotEditorStore, initialState, type AppState } from "@/state/store";
import { setTeamPeople } from "@/state/team-people";

vi.mock("../DesktopCapabilities", async (original) => ({
  ...await original<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { host: { packaged: true, platform: "other" } }, ready: true }),
}));

const server = vi.hoisted(() => ({ messages: [] as import("../../../shared/direct-messages").DirectMessage[], sends: 200, reads: 200, posts: [] as unknown[] }));
const bob = { email: "bob@acme.test", name: "Bob Chen", role: "member" };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

await TeamDirect.preload();
let root: Root, host: HTMLDivElement;
const dispatch = vi.fn();
const draw = async (teamLayout = true, directPeer: string | undefined = bob.email, extra: Partial<AppState> = {}) => {
  const state = { ...initialState, connected: true, activeView: "direct", directPeer, config: { team: { id: "acme", name: "Acme" }, features: { teamLayout } }, ...extra } as unknown as AppState;
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => { root.render(createElement(BotEditorStore, { value, children: [createElement(DirectMessages, { key: "d", teamId: "acme", active: true }), createElement(Dot, { key: "dot" })] })); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};
const Dot = () => createElement("i", { "data-dot": String(useDirectChats().some((chat) => chat.unread)) });
const q = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const type = async (text: string) => {
  const field = q<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = async (selector: string) => { await act(async () => { q(selector)!.click(); await new Promise((done) => setTimeout(done, 0)); }); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes("/api/team/direct")) return answer(404, {});
    if (url.includes("&file=")) return answer(404, {});
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { text?: string };
      server.posts.push(body);
      return body.text && server.sends !== 200 ? answer(server.sends, { error: "no" }) : answer(200, {});
    }
    return server.reads === 200 ? answer(200, url.includes("peer=") ? { messages: server.messages, earlier: false } : { chats: [] }) : answer(server.reads, { error: "no" });
  });
  Object.assign(server, { messages: [], sends: 200, reads: 200, posts: [] });
  localStorage.clear();
  setLocale("en");
  setAdvancedMode(false);
  setDirectChats([]);
  setTeamPeople({ directMessages: true, people: [bob], me: null, admin: false, needsYou: [] });
  dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); setTeamPeople(null); setDirectChats([]); vi.unstubAllGlobals(); });

describe("a conversation with a teammate", () => {
  it("is their name, the messages and a composer, without a second list of people", async () => {
    server.messages = [{ id: 1, mine: false, text: "Can you send the deck?", at: 1_000 }, { id: 2, mine: true, text: "Sent", at: 2_000 }];
    await draw();
    expect(q("[data-person-pill]")!.textContent).toBe("BBob Chen");
    expect(q("[data-person-pill]")!.closest("button")).toBeNull();
    expect([...host.querySelectorAll("[data-chat-bubble]")].map((one) => [one.textContent, one.getAttribute("data-look")])).toEqual([["Can you send the deck?", "bot-bubble"], ["Sent", "user-bubble"]]);
    expect([...host.querySelectorAll("[data-line-by]")].map((one) => one.textContent), "for a screen reader").toEqual(["Bob Chen", "You"]);
    expect(q("[data-direct-empty]")).toBeNull();
    expect(q("[data-direct-peer]")).toBeNull();
  });
  it("offers private files on demand and shows a retry if access has ended", async () => {
    server.messages = [{ id: 2, mine: false, text: "📎 plan.pdf", at: 1000, attachment: { name: "plan.pdf", bytes: 3 } }];
    await draw();
    expect(q("[data-direct-file]")?.textContent).toBe("plan.pdf");
    await press("[data-direct-file]");
    expect(q("[data-direct-file]")?.textContent).toBe("plan.pdf · Try again");
  });
  it("opens the first time with one sentence", async () => {
    await draw();
    expect(q("[data-direct-empty]")!.textContent).toBe("Say hello to Bob Chen. Only you two can see this in the app.");
  });
  it("counts as read in the list the moment it is on screen", async () => {
    setDirectChats([{ email: bob.email, at: 1, unread: true, preview: "hi" } as never]);
    await draw();
    expect(q("[data-dot]")!.dataset.dot).toBe("false");
  });
  it.each([true, false])("behind the Skills window it is read only once the window is closed (team layout: %s)", async (teamLayout) => {
    server.messages = [{ id: 7, mine: false, text: "Can you send the deck?", at: 1_000 }];
    await draw(teamLayout, bob.email, { skillsFinder: {} });
    expect(host.textContent).toContain("Can you send the deck?");
    expect(server.posts).toEqual([]);
    await draw(teamLayout);
    expect(server.posts).toEqual([{ peer: bob.email, through: 7 }]);
  });
  it("sends what was written, and offers no Send before that", async () => {
    await draw();
    expect(q("[data-composer-send]")).toBeNull();
    await type("on my way");
    await press("[data-composer-send]");
    expect(server.posts).toContainEqual(expect.objectContaining({ peer: bob.email, text: "on my way" }));
    expect(q<HTMLTextAreaElement>("textarea")!.value).toBe("");
  });
  it("says plainly that a teammate who never signed in did not get it, and keeps the words", async () => {
    server.sends = 404;
    await draw();
    await type("hello?");
    await press("[data-composer-send]");
    expect(q("[role=alert]")!.textContent).toBe("Bob Chen hasn't signed in yet, so this wasn't sent.");
    expect(q<HTMLTextAreaElement>("textarea")!.value).toBe("hello?");
  });
  it("offers another try when sending or reading failed", async () => {
    Object.assign(server, { sends: 500, reads: 500 });
    await draw();
    expect(q("[role=alert]")!.textContent).toContain("Couldn't load your messages.");
    server.reads = 200;
    await press("[role=alert] button");
    await type("hello");
    await press("[data-composer-send]");
    expect(q("[role=alert]")!.textContent).toBe("Your message wasn't sent. Try again");
    server.sends = 200;
    await press("[role=alert] button");
    expect(q("[role=alert]")).toBeNull();
  });
  it("reads the messages once the browser is back online", async () => {
    server.reads = 500;
    await draw();
    expect(q("[role=alert]")).not.toBeNull();
    server.reads = 200;
    await act(async () => { window.dispatchEvent(new Event("online")); await new Promise((done) => setTimeout(done, 0)); });
    expect(q("[role=alert]")).toBeNull();
  });
  it("goes back to the chat when nobody is chosen", async () => {
    await draw(true, "gone@acme.test");
    expect(dispatch).toHaveBeenCalledWith({ type: "showChat" });
  });
  it("keeps the list of teammates where the layout is off", async () => {
    await draw(false, "gone@acme.test");
    expect(q("[data-direct-peer]")!.dataset.directPeer).toBe(bob.email);
    expect(q("[data-team-chat]")).toBeNull();
  });
});
