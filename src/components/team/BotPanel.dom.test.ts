// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, Bot, BotSettingsSection, Message, Task } from "@/state/store";

vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useCaptionChrome: () => ({ dragProps: {}, padClass: "" }),
}));
const who = vi.hoisted(() => ({ admin: true }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => who.admin }));

const { BotSettingsDialog } = await import("../BotSettingsDialog");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { setTeamPeople } = await import("@/state/team-people");
const { setTeamChats } = await import("@/state/team-chats");

const ADA = { email: "ada@acme.test", name: "Ada Reyes", role: "owner" }, BOB = { email: "bob@acme.test", name: "Bob Chen", role: "member" };
const SONNET = { instanceId: "claude", model: "claude-sonnet-5-5" }, OPUS = { instanceId: "claude", model: "claude-opus-5-6" };
const CLAUDE = {
  instanceId: "claude", driverKind: "claudeAgent", snapshot: { state: "available", authenticated: true }, capabilities: { effortLevels: ["low", "medium", "high"] },
  models: { default: SONNET.model, options: [{ id: SONNET.model, label: "Sonnet" }, { id: OPUS.model, label: "Opus" }] },
};
const said = { id: "m1", role: "user", text: "How is it going?", at: 5 } as unknown as Message;
const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "triage", name: "Prod triage", threadId: "mine", mainThreadId: "main", title: "Incidents", description: "Triages production incidents", soul: "", color: "red", unread: false, notifications: true,
  messages: [said], createdBy: ADA.email, modelSelection: SONNET, access: { everyone: "chat", people: {} }, yourAccess: "edit",
  tasks: [{ threadId: "mine", title: "Rollback", createdAt: 1, updatedAt: 9, private: true, modelSelection: OPUS } as unknown as Task], ...extra,
} as unknown as Bot);

const dispatch = vi.fn();
let host: HTMLDivElement, root: Root, asked: Array<[string, string]>, wrote: Array<[string, unknown]>;
const q = (selector: string) => host.querySelector<HTMLElement>(selector);
const column = () => q("[data-bot-column]")!;
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-bot-page]")].map((row) => row.dataset.botPage);
const row = (page: string) => q(`[data-bot-page="${page}"]`);
const open = () => q("[data-bot-page-view]")?.dataset.botPageView ?? null;
const menuItem = (name: string) => [...document.querySelectorAll('[role^="menuitem"]')].find((each) => each.textContent === name) ?? null;
const doing = () => [...host.querySelectorAll<HTMLElement>("[data-bot-action]")].map((each) => each.dataset.botAction);
const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((done) => setTimeout(done, 0)); });
const fire = async (target: Element | null, event: Event) => { expect(target).not.toBeNull(); await act(async () => { target!.dispatchEvent(event); }); await settle(); };
const click = (target: Element | null) => fire(target, new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
const key = (name: string) => fire(document.activeElement, new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
const type = async (target: HTMLElement | null, value: string) => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")!.set!.call(target, value);
  await fire(target, new Event("input", { bubbles: true }));
};
const as = (me: typeof ADA, admin: boolean) => {
  who.admin = admin;
  setTeamPeople({ people: [ADA, BOB].map((each) => ({ ...each, ...(each === me ? { you: true as const } : {}) })), me, admin, needsYou: [] });
  setTeamChats({ teamId: "acme", member: !admin, opened: ["mine"], person: me.email, oneList: true });
};
const draw = async (value: Bot, section: BotSettingsSection | null = null, features = { teamLayout: true }, config: Partial<AppState["config"]> = {}) => {
  const state = {
    ...initialState, connected: true, hydrated: true, bots: [value, { ...value, id: "helpdesk", name: "Helpdesk" }], selectedId: value.id, settingsOpen: true, instances: [CLAUDE], config: { ...initialState.config, team: { id: "acme", name: "Acme" }, features, ...config },
    ...(section ? { botSettingsSection: section, botSettingsExpandAccordion: true } : {}),
  } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(BotSettingsDialog, { bot: value }),
  })));
  await settle();
};
const sent = (name: string) => dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === name);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setLocale("en");
  dispatch.mockReset();
  asked = [];
  wrote = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://x");
    asked.push([init?.method ?? "GET", url.pathname]);
    if (typeof init?.body === "string") wrote.push([url.pathname, JSON.parse(init.body)]);
    const body = url.pathname.endsWith("/library") ? { pages: [], apps: [], files: [] }
      : url.pathname.endsWith("/memory/team") ? { entries: [] }
      : url.pathname.endsWith("/memory/mine") ? { topics: [] }
      : url.pathname.endsWith("/file") ? { path: "MEMORY.md", text: "", hash: "h", exists: false } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  as(ADA, true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamPeople(null);
  setTeamChats(null);
  vi.unstubAllGlobals();
});

/** What a member's session is answered 403 for. */
const REFUSED = /\/(memory\/capacity|memory|pending|skills|soul|system-prompt|history)$|\/api\/(email|mcp\/servers|connectors|share)/;

describe("a bot's settings on a team", () => {
  it("are one column without tabs, for an admin", async () => {
    await draw(bot());
    expect(host.querySelector('[role="tab"]')).toBeNull();
    expect(rows()).toEqual(expect.arrayContaining(["instructions", "memory", "model", "apps", "automations", "approvals", "more"]));
    expect(row("model")?.textContent).toContain("Sonnet");
    expect(row("instructions")?.textContent).toContain("None yet");
    expect(row("files"), "nothing made yet").toBeNull();
    expect(row("conversations"), "the menu lists them all").toBeNull();
    expect(q("[data-bot-made-by]")?.textContent).toBe("Made by you");
    expect(column().getAttribute("aria-labelledby")).toBe("bot-settings-title");
  });

  it("stay as they were while the team keeps the earlier layout", async () => {
    await draw(bot(), null, { teamLayout: false });
    expect(column()).toBeNull();
    expect(q('[role="tablist"]')).not.toBeNull();
  });

  it("offer a member who may edit only what the server lets them change, and ask for nothing else", async () => {
    as(BOB, false);
    await draw(bot({ createdBy: BOB.email }));
    expect(rows()).toEqual(["instructions", "memory", "model", "automations", "more"]);
    for (const page of ["instructions", "memory", "model", "automations", "more"]) {
      await click(row(page));
      expect(open()).toBe(page);
      await click(q("[data-panel-back]"));
    }
    expect(asked.map(([, path]) => path).filter((path) => REFUSED.test(path))).toEqual([]);
  });

  it("show someone who may only chat what is theirs, with nothing to edit or share", async () => {
    as(BOB, false);
    await draw(bot({ yourAccess: "chat" }));
    expect(rows()).toEqual(["memory", "model"]);
    expect(host.querySelector("[data-bot-face], [data-edit]")).toBeNull();
    expect(host.querySelector(":disabled")).toBeNull();
    expect(q("[data-bot-hero]")?.textContent).toContain("Made by Ada Reyes");
    expect(asked.map(([, path]) => path).filter((path) => REFUSED.test(path))).toEqual([]);
  });

  it("let someone who may only look ask to chat", async () => {
    as(BOB, false);
    await draw(bot({ yourAccess: "view", messages: [], tasks: [] }));
    expect(rows()).toEqual([]);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual(["Close settings", "Ask Ada Reyes to chat"]);
  });

  it("are the same for a person's own MausBot, less what it cannot lose", async () => {
    await draw(bot({ name: "MausBot", defaultBot: { person: ADA.email }, access: undefined, createdBy: undefined } as Partial<Bot>));
    expect(rows()).toEqual(expect.arrayContaining(["instructions", "memory", "model", "more"]));
    expect(q("[data-bot-made-by]")).toBeNull();
    await click(row("more"));
    expect(doing()).not.toContain("archive");
    expect(doing()).not.toContain("delete");
  });
});

describe("the model a member picks", () => {
  it("is the open conversation's, and so is the reasoning, until they use it everywhere", async () => {
    as(BOB, false);
    await draw(bot({ createdBy: BOB.email }));
    expect(row("model")?.textContent).toContain("In this conversation");
    expect(row("model")?.textContent).toContain("Opus");
    await click(row("model"));
    await click(q('[aria-label^="Reasoning"]'));
    await click(menuItem("High"));
    expect(sent("setModel")).toEqual([{ type: "setModel", botId: "triage", threadId: "mine", selection: { ...OPUS, effort: "high" } }]);
    dispatch.mockReset();
    await click(q('[data-bot-action="model-everywhere"]'));
    expect(sent("setModel")).toEqual([{ type: "setModel", botId: "triage", selection: OPUS }]);
  });

  it("cannot be used everywhere by someone who may only chat", async () => {
    as(BOB, false);
    await draw(bot({ yourAccess: "chat" }));
    await click(row("model"));
    expect(q('[data-bot-action="model-everywhere"]')).toBeNull();
    expect(q('[data-bot-group="backups"]')).toBeNull();
  });
});

describe("the name and what it does", () => {
  const patches = () => dispatch.mock.calls.map(([action]) => action).filter((action) => action.patch).map((action) => action.patch);

  it("are changed where they stand: Enter saves, Escape leaves them", async () => {
    await draw(bot());
    await click(q("[data-edit=name]"));
    await type(q("[data-edit=name]"), "  Night\nwatch ");
    await key("Enter");
    expect(patches()).toEqual([{ name: "Night watch" }]);
    expect(document.activeElement).toBe(q("[data-edit=name]"));
    await click(q("[data-edit=about]"));
    await type(q("[data-edit=about]"), "Something else");
    await key("Escape");
    expect(patches()).toHaveLength(1);
    expect(q("[data-edit=about]")?.textContent).toBe("Triages production incidents");
    expect(sent("toggleSettings"), "the panel stays").toEqual([]);
  });

  it("never leaves the bot without a name, and shows the title while there is no description", async () => {
    await draw(bot({ description: "" }));
    await click(q("[data-edit=name]"));
    await type(q("[data-edit=name]"), " ");
    await key("Enter");
    expect(patches()).toEqual([]);
    expect(q("[data-edit=about]")?.textContent).toBe("Incidents");
    await click(q("[data-edit=about]"));
    await type(q("[data-edit=about]"), "Alerts");
    await fire(q("[data-edit=about]"), new FocusEvent("focusout", { bubbles: true }));
    expect(patches()).toEqual([{ title: "Alerts" }]);
  });
});

describe("the pages inside", () => {
  it("open with a way back that returns to the row, by the button and by Escape", async () => {
    await draw(bot());
    await click(row("approvals"));
    expect([open(), q("h3")?.textContent, q("[data-panel-back]")?.getAttribute("aria-label")]).toEqual(["approvals", "Approvals", "Back to Prod triage"]);
    await act(async () => q("[data-panel-back]")!.focus());
    await click(q("[data-panel-back]"));
    expect(document.activeElement).toBe(row("approvals"));
    await click(row("more"));
    await click(row("voice"));
    expect(q("[data-panel-back]")?.getAttribute("aria-label")).toBe("Back to More");
    await act(async () => q("[data-panel-back]")!.focus());
    await key("Escape");
    expect(open()).toBe("more");
    await key("Escape");
    expect(open()).toBeNull();
    expect(sent("toggleSettings")).toEqual([]);
  });

  it("open at the page a link names", async () => {
    await draw(bot(), "memory");
    expect(open()).toBe("memory");
    await draw(bot(), "vault");
    expect([open(), q("[data-panel-back]")?.getAttribute("aria-label")]).toEqual(["vault", "Back to More"]);
  });

  it("close with the button at the end", async () => {
    await draw(bot());
    await click(q("[data-panel-close]"));
    expect(sent("toggleSettings")).toEqual([{ type: "toggleSettings", open: false }]);
  });

  it("keep publishing, pausing, archiving and deleting behind More", async () => {
    await draw(bot());
    await click(row("more"));
    expect(doing()).toEqual(["publish", "pause", "archive", "delete"]);
    await act(async () => as(BOB, false));
    await draw(bot({ createdBy: ADA.email }));
    expect(doing(), "someone else's bot is not a member's to pause, archive or delete").toEqual([]);
  });

  it("let an admin pause the bot and resume it, unless something else holds it", async () => {
    await draw(bot());
    await click(row("more"));
    const pause = () => q("[data-bot-action=pause]");
    expect(pause()?.textContent).toBe("Pause bot");
    await click(pause());
    await draw(bot(), null, undefined, { heldBots: ["triage"], pausedByPerson: { bots: ["triage"], departments: [] } });
    expect(pause()?.textContent).toBe("Resume bot");
    await click(pause());
    expect(wrote).toEqual([true, false].map((paused) => ["/api/paused", { kind: "bot", id: "triage", paused }]));
    await draw(bot(), null, undefined, { heldBots: ["triage"], pausedByPerson: { bots: [], departments: [], all: true } });
    expect(pause()).toBeNull();
  });

  it("let a member delete a bot of their own while nobody else uses it, and never publish", async () => {
    as(BOB, false);
    await draw(bot({ createdBy: BOB.email, access: { everyone: "none", people: {} } }));
    await click(row("more"));
    expect(doing()).toEqual(["delete"]);
    await draw(bot({ createdBy: BOB.email }));
    expect(doing()).toEqual([]);
  });
});
