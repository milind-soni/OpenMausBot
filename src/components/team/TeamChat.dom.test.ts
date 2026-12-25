// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";

const viewer = vi.hoisted(() => ({ canWrite: true, admin: true }));
const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api }));
vi.mock("../DesktopCapabilities", async (original) => ({
  ...await original<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", async (original) => ({
  ...await original<typeof import("@/lib/cloud-guest")>(),
  useCanWriteIn: () => viewer.canWrite, useReactor: () => "p_ada", useSpeakerViewer: () => "p_ada",
}));
vi.mock("@/lib/use-owner-or-admin", async (original) => ({ ...await original<typeof import("@/lib/use-owner-or-admin")>(), useOwnerOrAdmin: () => viewer.admin }));
vi.mock("../ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("../ChatView");
const { teamGreeting } = await import("./TeamGreeting");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setAdvancedMode } = await import("@/lib/interface-mode");
const { setLocale } = await import("@/lib/i18n");
const { setInboxHome } = await import("@/state/inbox");
const { setTeamPeople } = await import("@/state/team-people");

const instances = [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" }, capabilities: { agentsMcp: true } } as InstanceInfo];
const says = (id: string, role: "user" | "bot", text: string, extra: Partial<Message> = {}): Message => ({ id, role, kind: "text", at: 1_000 + Number(id.slice(1)), text, ...extra });
const from = (name: string) => ({ sender: { name, id: `p_${name.toLowerCase()}` } });
const triage = (messages: Message[], extra: Partial<Bot> = {}, busy = false): Bot => ({
  id: "triage", threadId: "main", name: "Prod triage", title: "", description: "I look after production", color: "teal", notifications: true, unread: false,
  busy, messages, modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "main", title: "Main", createdAt: 1, busy, activity: busy ? "working" : "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
  ...extra,
});

let root: Root, host: HTMLDivElement;
const draw = async (bot: Bot, teamLayout = true, config: object = {}) => {
  const state: AppState = { ...initialState, connected: true, selectedId: bot.id, bots: [bot], instances, config: { team: { id: "acme", name: "Acme" }, features: { teamLayout }, ...config } as AppState["config"] };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => { root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })); });
};
const q = (selector: string) => host.querySelector<HTMLElement>(selector);
const greeting = () => q("[data-team-greeting]")?.textContent;
const bubble = (text: string) => [...host.querySelectorAll<HTMLElement>("[data-message-row]")].find((row) => row.textContent?.includes(text))!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  localStorage.clear();
  setLocale("en");
  setAdvancedMode(false);
  viewer.canWrite = viewer.admin = true;
  api.mockReset().mockReturnValue(new Promise(() => {}));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("a bot's first words", () => {
  const bot = (description: string, extra: Partial<Bot> = {}) => triage([], { description, ...extra });
  it("say its name, what it does as a sentence, and a question", () => {
    expect(teamGreeting(bot("i look after production"), true)).toBe("Hi, I'm Prod triage. I look after production. What would you like me to do?");
    expect(teamGreeting(bot("Watching the pager!\nMore about it"), true)).toBe("Hi, I'm Prod triage. Watching the pager! What would you like me to do?");
    expect(teamGreeting(bot("  "), true)).toBe("Hi, I'm Prod triage. What would you like me to do?");
  });
  it("ask nothing of someone who can only read", () => {
    expect(teamGreeting(bot("I look after production."), false)).toBe("Hi, I'm Prod triage. I look after production.");
    expect(teamGreeting(bot(""), false)).toBe("Hi, I'm Prod triage.");
  });
  it("cut a long description at a word, and leave a person's own helper its name", () => {
    const long = teamGreeting(bot("word ".repeat(80)), true);
    expect(long).toContain("word… What would");
    expect(long.length).toBeLessThan(270);
    expect(teamGreeting(bot("Runs the team's bots", { defaultBot: { person: "ada@acme.test" } } as Partial<Bot>), true)).toBe("Hi, I'm Prod triage. What would you like me to do?");
  });
});

describe("a chat in the team layout", () => {
  it("opens with the bot's hello, which stays above the first message and gives way to a stored one", async () => {
    await draw(triage([]));
    expect(q("main")!.hasAttribute("data-team-chat")).toBe(true);
    expect(greeting()).toContain("Hi, I'm Prod triage.");
    await draw(triage([says("m1", "user", "any alerts?", from("Ada"))]));
    expect(greeting()).toContain("Hi, I'm Prod triage.");
    await draw(triage([says("m1", "bot", "Hi, I'm new here."), says("m2", "user", "any alerts?", from("Ada"))]));
    expect(greeting()).toBeUndefined();
  });
  it("says under the hello that only this person reads it, on a bot others use too", async () => {
    const blank = (task: object, everyone = "chat") => triage([], { access: { everyone, people: {} } as Bot["access"], tasks: triage([]).tasks!.map((one) => ({ ...one, ...task })) });
    await draw(blank({ private: true }));
    expect(q("[data-only-you]")?.textContent).toBe("Only you can see this conversation.");
    for (const other of [blank({ sharedChat: true }), blank({ shared: true }), blank({ private: true }, "none")]) {
      await draw(other);
      expect(greeting()).toContain("Hi, I'm Prod triage.");
      expect(q("[data-only-you]")).toBeNull();
    }
  });
  it("waits for the conversation before it greets", async () => {
    await draw(triage([], { awaitingThreadSnapshot: true }));
    expect(greeting()).toBeUndefined();
  });
  it("names everybody but the viewer once per run in the shared chat, in the bot's quiet bubble", async () => {
    await draw(triage([says("m1", "user", "checkout is down", from("Dan")), says("m2", "user", "still down", from("Dan")), says("m3", "bot", "On it."), says("m4", "user", "looking", from("Ada"))]));
    expect([...host.querySelectorAll("[data-said-name]")].map((one) => one.textContent)).toEqual(["Prod triage", "Dan", "Prod triage"]);
    expect(bubble("checkout is down").closest("[data-said]")!.getAttribute("data-said")).toBe("person:p_dan");
    expect(bubble("looking").closest("[data-said]")).toBeNull();
    expect(bubble("checkout is down").querySelector("[data-chat-bubble]")!.className).not.toContain("bg-bubble-user");
    expect(bubble("looking").querySelector("[data-chat-bubble]")!.className).toContain("bg-bubble-user");
  });
  it("names nobody in a person's own conversation", async () => {
    const own = { ...triage([says("m1", "user", "hello", from("Ada")), says("m2", "bot", "Hi.")]) };
    await draw({ ...own, tasks: own.tasks!.map((task) => ({ ...task, private: true })) });
    expect(host.textContent).toContain("Hi.");
    expect(host.querySelector("[data-said]")).toBeNull();
  });
  it("draws no time under a bubble, no setup card and no note on a line sent while the bot worked", async () => {
    const messages = [says("m1", "user", "hello", from("Ada")), says("m2", "bot", "Hi."), says("m3", "user", "and this", { ...from("Ada"), steered: true })];
    await draw(triage(messages));
    expect(host.querySelector("[data-message-time]")).toBeNull();
    expect(host.textContent).not.toContain("sent mid-turn");
    await draw(triage(messages), false);
    expect(host.textContent).toContain("sent mid-turn");
  });
  it("offers a handful of things on a message, and a pin only where there is one to take off", async () => {
    const offered = async (text: string) => {
      const more = bubble(text).querySelector<HTMLButtonElement>('[aria-label="Message actions"][aria-haspopup=menu]')!;
      await act(async () => more.click());
      const names = [...bubble(text).querySelectorAll("[role=menuitem]")].map((one) => one.textContent);
      await act(async () => more.click());
      return names;
    };
    const messages = [says("m1", "user", "any alerts?", from("Ada")), says("m2", "bot", "Two, both cleared.")];
    onTestFinished(setInboxHome(() => {}));
    await draw(triage(messages));
    expect(await offered("any alerts?")).toEqual(["Reply", "Copy message", "Edit message", "Save to team memory", "Assign work"]);
    expect(await offered("both cleared")).toEqual(["Reply", "Copy message", "Regenerate response", "Save to team memory", "Assign work"]);
    const pinned = triage(messages);
    await draw({ ...pinned, tasks: pinned.tasks!.map((task) => ({ ...task, pinnedMessageId: "m2" })) });
    expect(await offered("both cleared")).toContain("Unpin message");
  });
  it("keeps the note when it is not sure the line arrived", async () => {
    await draw(triage([says("m1", "user", "and this", { ...from("Ada"), steered: true, steerUnconfirmed: true })]));
    expect(bubble("and this").textContent!.length).toBeGreaterThan("and this".length);
  });
  it("has one + at the start and one round button at the end, and no context gauge", async () => {
    await draw(triage([]));
    expect(host.querySelectorAll("[data-composer-plus]")).toHaveLength(1);
    expect(host.querySelectorAll("[data-composer-actions] button")).toHaveLength(1);
    expect(q("[data-context-gauge]")).toBeNull();
    await draw(triage([says("m1", "user", "hello", from("Ada"))], {}, true));
    expect([...host.querySelectorAll("[data-composer-actions] button")].map((one) => one.getAttribute("aria-label"))).toEqual(["Stop this turn"]);
  });
  it("offers a member no call, which the server keeps for admins, and never what the bot may do without asking", async () => {
    viewer.admin = false;
    await draw(triage([], { approvalMode: "full-access" } as Partial<Bot>));
    expect(host.querySelectorAll("[data-composer-actions] button")).toHaveLength(0);
    expect(q('[data-look="composer"]')!.textContent).not.toContain("Full access");
  });
  it("keeps the working line's room while nothing works", async () => {
    await draw(triage([says("m1", "bot", "Done.")]));
    expect(q("[data-turn-tail]")!.className).toContain("h-7");
  });
  it("puts who to ask where the composer stands for someone who can only read", async () => {
    viewer.canWrite = false;
    await draw(triage([], { yourAccess: "view" }));
    expect(greeting()).toBe("Hi, I'm Prod triage. I look after production.");
    expect(q('[data-look="composer"]')).toBeNull();
    expect(q('[data-testid="view-only-composer"]')!.className).toContain("rounded-[22px]");
  });
  it("puts a paused bot's state where the composer stands, with Resume for an admin alone", async () => {
    const paused = (more: object) => draw(triage([says("m1", "bot", "Done.")]), true, { heldBots: ["triage"], pausedByPerson: { bots: ["triage"], departments: [], ...more } });
    await paused({});
    expect(q('[data-look="composer"]')).toBeNull();
    expect(q("[data-bot-paused]")?.textContent).toBe("Prod triage is paused. An admin can resume it.");
    const me = { email: "ada@acme.test", name: "Ada", role: "admin", you: true as const };
    onTestFinished(() => setTeamPeople(null));
    await act(async () => setTeamPeople({ people: [me], me, admin: true, needsYou: [] }));
    expect(q("[data-bot-paused]")?.textContent).toBe("Prod triage is paused.Resume");
    api.mockRejectedValueOnce(new Error("The server is restarting."));
    await act(async () => q("[data-bot-paused] button")!.click());
    expect(api).toHaveBeenCalledWith("/api/paused", expect.objectContaining({ body: JSON.stringify({ kind: "bot", id: "triage", paused: false }) }));
    expect(q('[data-bot-paused] [role="alert"]')?.textContent).toBe("The server is restarting.");
    await paused({ all: true });
    expect(q("[data-bot-paused] button")?.textContent).toBe("Resume");
    await draw(triage([says("m1", "bot", "Done.")]));
    expect(q('[data-look="composer"]')).not.toBeNull();
  });
  it("is not there in Advanced or with the layout off", async () => {
    await draw(triage([]), false);
    expect(q("main")!.hasAttribute("data-team-chat")).toBe(false);
    expect(greeting()).toBeUndefined();
    setAdvancedMode(true);
    await draw(triage([]));
    expect(q("main")!.hasAttribute("data-team-chat")).toBe(false);
    expect(greeting()).toBeUndefined();
  });
});
