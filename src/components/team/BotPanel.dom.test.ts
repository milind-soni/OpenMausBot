// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, Bot, BotSettingsSection, Message, Task } from "@/state/store";

vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useCaptionChrome: () => ({ dragProps: {}, padClass: "" }),
}));
const who = vi.hoisted(() => ({ admin: true, sheet: vi.fn() }));
vi.mock("@/lib/team-sheets", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/team-sheets")>(), openTeamSheet: who.sheet }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => who.admin }));

const { BotSettingsDialog } = await import("../BotSettingsDialog");
const { BotEditorStore, initialState } = await import("@/state/store");
const { StoreRefContext } = await import("@/state/store-ref-context");
const { setLocale } = await import("@/lib/i18n");
const { setTeamPeople } = await import("@/state/team-people");
const { setTeamChats } = await import("@/state/team-chats");
const { forgetConnectedApps } = await import("@/lib/connected-apps");
const { backLayerSteps, stepBackLayer } = await import("@/lib/phone-back");

const ADA = { email: "ada@acme.test", name: "Ada Reyes", role: "owner" }, BOB = { email: "bob@acme.test", name: "Bob Chen", role: "member" };
const SONNET = { instanceId: "claude", model: "claude-sonnet-5-5" }, OPUS = { instanceId: "claude", model: "claude-opus-5-6" };
const CLAUDE = {
  instanceId: "claude", driverKind: "claudeAgent", snapshot: { state: "available", authenticated: true }, capabilities: { effortLevels: ["low", "medium", "high"], composioMcp: true },
  models: { default: SONNET.model, options: [{ id: SONNET.model, label: "Sonnet" }, { id: OPUS.model, label: "Opus" }] },
};
const said = { id: "m1", role: "user", text: "How is it going?", at: 5 } as unknown as Message;
const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "triage", name: "Prod triage", threadId: "mine", mainThreadId: "main", title: "Incidents", description: "Triages production incidents", soul: "", color: "red", unread: false, notifications: true,
  messages: [said], createdBy: ADA.email, modelSelection: SONNET, access: { everyone: "chat", people: {} }, yourAccess: "edit",
  tasks: [{ threadId: "mine", title: "Rollback", createdAt: 1, updatedAt: 9, private: true, modelSelection: OPUS } as unknown as Task], ...extra,
} as unknown as Bot);

const dispatch = vi.fn();
let drawn: AppState;
const live = { dispatch, state: () => drawn };
/** Answers by path, before the empty ones a bot with nothing gets. */
let answers: Record<string, unknown> = {};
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
const draw = async (value: Bot, section: BotSettingsSection | null = null, features = { teamLayout: true }, config: Partial<AppState["config"]> = {}, more: Partial<AppState> = {}) => {
  const state = drawn = {
    ...initialState, connected: true, hydrated: true, bots: [value, { ...value, id: "helpdesk", name: "Helpdesk" }], selectedId: value.id, settingsOpen: true, instances: [CLAUDE], config: { ...initialState.config, team: { id: "acme", name: "Acme" }, features, ...config },
    ...more, ...(section ? { botSettingsSection: section, botSettingsExpandAccordion: true } : {}),
  } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(StoreRefContext, { value: live }, createElement(BotSettingsDialog, { bot: value })),
  })));
  await settle();
};
const page = async (name: string, value = bot(), config: Partial<AppState["config"]> = {}) => { await draw(value, null, undefined, config); for (const each of name.split(".")) await click(row(each)); };
const choice = (value: string) => q(`[data-bot-choice="${value}"]`);
const items = () => [...host.querySelectorAll<HTMLElement>("[data-bot-item]")];
const button = (name: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((each) => (each.getAttribute("aria-label") ?? each.textContent) === name) ?? null;
const patched = () => sent("updateBot").map((action) => action.patch);
const sent = (name: string) => dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === name);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setLocale("en");
  dispatch.mockReset();
  asked = [];
  answers = {};
  forgetConnectedApps();
  wrote = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://x");
    asked.push([init?.method ?? "GET", url.pathname]);
    if (typeof init?.body === "string") wrote.push([url.pathname, JSON.parse(init.body)]);
    const body = url.pathname in answers ? answers[url.pathname]
      : url.pathname.endsWith("/library") ? { pages: [], apps: [], files: [] }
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
    expect(row("instructions")?.textContent).toContain("Nothing yet");
    expect(row("files"), "nothing made yet").toBeNull();
    expect(row("conversations"), "the menu lists them all").toBeNull();
    expect(q("[data-bot-made-by]")?.textContent).toBe("Made by you");
    expect(document.getElementById(column().getAttribute("aria-labelledby")!)?.textContent, "called by its name alone").toBe("Prod triage");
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

  it("leave asking to use it to the chat", async () => {
    as(BOB, false);
    await draw(bot({ yourAccess: "view", messages: [], tasks: [] }));
    expect(rows()).toEqual([]);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual(["Close settings"]);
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

describe("a bot's working folder", () => {
  const openFolder = vi.fn();
  const folderRow = () => q('[data-bot-group="folder"]');
  const openButton = () => q('[data-bot-action="open-folder"]');
  const files = async (value: Bot) => { await draw(value); await click(row("files")); };

  beforeEach(() => { openFolder.mockReset().mockResolvedValue("opened"); vi.stubGlobal("ogb", { openFolder }); });

  it("opens from its row in the desktop app on this computer", async () => {
    await files(bot({ cwd: "/projects/site" }));
    expect(openButton()?.textContent).toBe("Open folder");
    expect(openButton()?.getAttribute("title")).toBe("/projects/site");
    await click(openButton());
    expect(openFolder).toHaveBeenCalledWith("/projects/site");
    expect(folderRow()?.querySelector('[role="alert"]')).toBeNull();
  });

  it("says under the row what to do when the folder is gone", async () => {
    openFolder.mockResolvedValue("missing");
    await files(bot({ cwd: "/projects/site" }));
    await click(openButton());
    expect(folderRow()?.querySelector('[role="alert"]')?.textContent).toContain("Choose it again");
  });

  it("is not offered in a browser", async () => {
    vi.stubGlobal("ogb", undefined);
    await files(bot({ cwd: "/projects/site" }));
    expect(openButton()).toBeNull();
    expect(folderRow()?.textContent).toContain("Use its own");
  });

  it("is not offered in a window connected to another computer", async () => {
    vi.stubGlobal("ogb", { openFolder, remoteClient: { active: true } });
    await files(bot({ cwd: "/projects/site" }));
    expect(openButton()).toBeNull();
    expect(openFolder).not.toHaveBeenCalled();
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

describe("the model of a bot in a chat others started", () => {
  const shared = (yourAccess: Bot["yourAccess"]) => bot({ yourAccess, createdBy: ADA.email, threadId: "main", tasks: [{ threadId: "main", title: "Main", createdAt: 1, updatedAt: 9, modelSelection: OPUS } as unknown as Task] });
  it("is not offered to someone who may only chat, not even by a link", async () => {
    as(BOB, false);
    await draw(shared("chat"));
    expect(rows()).toEqual(["memory"]);
    await draw(shared("chat"), "model");
    expect(open()).toBeNull();
  });
  it("is the bot's own for a member who may edit it, never that chat's", async () => {
    as(BOB, false);
    await page("model", shared("edit"));
    expect(q("[data-bot-page-view]")!.textContent).not.toContain("In this conversation");
    await click(button("Model: Sonnet"));
    expect(document.querySelector('[role="dialog"][aria-label="Model"]')!.textContent).not.toMatch(/main AI|Manage AI accounts/);
    await click([...document.querySelectorAll('[role^="menuitem"], [role="option"]')].find((each) => each.textContent?.includes("Opus")) ?? button("Opus"));
    expect(sent("setModel")).toEqual([{ type: "setModel", botId: "triage", selection: OPUS }]);
  });
});

describe("the Model page", () => {
  it("says in the page why another model can't be chosen now, and never in a tooltip", async () => {
    await page("model", bot({ busy: true }));
    expect(q("[data-bot-page-view]")!.textContent).toContain("Another model can be chosen once Prod triage has finished.");
    expect(host.querySelector("[data-bot-page-view] [title]")).toBeNull();
  });
  it("offers a backup only where there is another AI, or one is set", async () => {
    await page("model");
    expect(q('[data-bot-group="backups"]')).toBeNull();
    await draw(bot({ fallback: [OPUS] } as Partial<Bot>));
    const backups = q('[data-bot-group="backups"]')!;
    expect(backups.textContent).toContain("Used when its AI reaches a limit.");
    await click(backups.querySelector('[aria-label^="Remove"]'));
    expect(patched()).toEqual([{ fallback: [] }]);
  });
});

describe("Approvals", () => {
  it("are two choices, called the same on the row and on the page", async () => {
    await draw(bot({ approvalMode: "ask" }));
    expect(row("approvals")!.textContent).toBe("ApprovalsAsks first");
    await click(row("approvals"));
    expect([...host.querySelectorAll("button[aria-pressed]")].map((each) => each.textContent)).toEqual(["Asks first", "Never asks"]);
    await click(choice("full"));
    expect(patched()).toEqual([{ approvalMode: "full", applyToAllThreads: true }]);
    await draw(bot({ approvalMode: "full" }));
    expect(choice("full")!.getAttribute("aria-pressed")).toBe("true");
    await click(q("[data-panel-back]"));
    expect(row("approvals")!.textContent).toBe("ApprovalsNever asks");
  });
  it("leave out what a hosted team refuses, and keep a level that only Advanced sets", async () => {
    await page("approvals", bot({ approvalMode: "ask" }), { hostedWorkspace: true });
    expect(choice("full")).toBeNull();
    await draw(bot({ approvalMode: "custom" } as Partial<Bot>));
    expect([...host.querySelectorAll("button[aria-pressed]")].map((each) => each.getAttribute("data-bot-choice"))).toEqual(["custom"]);
  });
  it("leave a conversation on Custom as it is, which the server would refuse to change", async () => {
    await page("approvals", bot({ approvalMode: "ask", tasks: [{ threadId: "mine", title: "Rollback", createdAt: 1, updatedAt: 9, approvalMode: "custom" } as unknown as Task] }));
    await click(choice("full"));
    expect(patched()).toEqual([{ approvalMode: "full" }]);
  });
  it("bring back a conversation that no longer asks, also when the bot itself asks already", async () => {
    await page("approvals", bot({ approvalMode: "ask", tasks: [{ threadId: "mine", title: "Rollback", createdAt: 1, updatedAt: 9, approvalMode: "full" } as unknown as Task] }));
    await click(choice("ask"));
    expect(patched()).toEqual([{ approvalMode: "ask", applyToAllThreads: true }]);
  });
  it("take back what the bot was always allowed", async () => {
    await page("approvals", bot({ alwaysAllow: ["Bash(git push:*)", "WebFetch"] } as Partial<Bot>));
    const group = q('[data-bot-group="always"]')!;
    expect(group.querySelectorAll("button")).toHaveLength(2);
    await click(group.querySelector("button"));
    expect(patched()).toEqual([{ alwaysAllow: ["WebFetch"] }]);
  });
});

describe("Apps", () => {
  const server = (name: string, extra = {}) => ({ name, type: "http", url: `https://${name}.test/mcp`, enabled: true, ...extra });
  it("are one list by name, as on the Apps page, where one that doesn't start says so", async () => {
    answers = {
      "/api/connectors/connected": { services: { slack: { connected: true, accounts: [] }, notion: { connected: true, accounts: [] } } },
      "/api/mcp/servers": { servers: [server("support-inbox"), server("wiki", { offFor: ["triage"] }), server("drafts", { enabled: false })] },
    };
    await page("apps", bot({ composio: true } as Partial<Bot>));
    expect(items().map((item) => [...item.querySelectorAll("span[dir=auto]")].map((each) => each.textContent))).toEqual([["Notion"], ["Slack"], ["Support inbox"], ["Wiki", "Didn't start for this bot"]]);
    expect(host.querySelectorAll("[role=switch]"), "one that is off for the team isn't here").toHaveLength(4);
    await click(button("Prod triage can use Support inbox"));
    expect(wrote).toEqual([["/api/bots/triage", { mcpSwitch: { name: "support-inbox", on: false } }]]);
  });
  it("have the picture they have on the Apps page, and Email, which is no app of the logo service, its initial", async () => {
    answers = { "/api/connectors/connected": { services: { slack: { connected: true, accounts: [] } } }, "/api/email": { state: "connected" }, "/api/mcp/servers": { servers: [] } };
    await page("apps", bot({ composio: true } as Partial<Bot>));
    const [email, slack] = items();
    expect(email!.querySelector("[data-letter-tile]")?.textContent).toBe("E");
    expect(slack!.querySelector("img")?.getAttribute("src")).toBe("https://logos.composio.dev/api/slack");
  });
  it("say only Connect an app while there are none", async () => {
    answers = { "/api/connectors/connected": { services: {} }, "/api/mcp/servers": { servers: [] } };
    await page("apps");
    expect(q("[data-bot-page-view]")!.textContent).toBe("Connect an app");
    await click(q('[data-bot-action="connect-app"]'));
    expect(sent("togglePlugins")).toEqual([{ type: "togglePlugins", open: true, surface: "apps" }]);
  });
});

describe("what a team sets in Advanced", () => {
  it("has a row under More once the bot does it", async () => {
    await page("more");
    expect(rows()).toEqual(["skills", "voice", "vault"]);
    answers = { "/api/bots/triage/bot-api": { enabled: true, url: "https://x.test", canManage: true, calls: [] } };
    await act(async () => root.render(null));
    await page("more", bot({ checkWork: {} } as Partial<Bot>));
    expect(rows()).toEqual(["skills", "voice", "vault", "checks", "connect"]);
    await click(row("checks"));
    await click(q('[data-bot-item="checks"] [role="switch"]'));
    expect(patched()).toEqual([{ checkWork: null }]);
  });
});

describe("the other pages", () => {
  it("save how the bot replies", async () => {
    await page("more.voice");
    await click(choice("conversational"));
    expect(patched()).toEqual([{ replyStyle: "conversational" }]);
  });
  it("name what the bot may sign in with, and lead to the Vault for the rest", async () => {
    answers = { "/api/vault": { logins: [{ id: "l1", site: "github.com", username: "bot@acme.test", bots: "all" }], secrets: [] } };
    await page("more.vault");
    expect(items().map((item) => item.textContent)).toEqual(["github.combot@acme.test"]);
    await click(q('[data-bot-action="vault"]'));
    expect(sent("toggleAppSettings")).toEqual([{ type: "toggleAppSettings", open: true, section: "vault" }]);
  });
  it("say in plain words that something didn't go through, never the browser's", async () => {
    answers = { "/api/bots/triage/skills": { skills: [{ name: "runbook", description: "How we roll back", enabled: true }] } };
    await page("more.skills");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await click(q('[data-bot-item="skill:runbook"] [role="switch"]'));
    expect(q('[role="alert"]')?.textContent).toBe("That didn't work. Try again.");
  });
  it("switch an automation where it is listed, and say when it didn't work", async () => {
    const routine = { id: "r1", botId: "triage", name: "Morning summary", prompt: "Sum up", enabled: true, failureStreak: 3, schedule: { kind: "daily", time: "08:00" }, nextRunAt: 9 };
    const state = { routines: [routine] };
    await draw(bot(), null, undefined, {}, state as never);
    await click(row("automations"));
    expect(items()[0]!.textContent).toContain("Didn't work the last 3 times");
    expect(items()[0]!.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("true");
  });
  it("say which app an automation needs is signed out, before anything else that is wrong with it", async () => {
    const routine = { id: "r1", botId: "triage", name: "Morning summary", prompt: "Sum up", enabled: true, failureStreak: 3, signedOut: [{ app: "gmail", name: "Gmail", at: 1 }], schedule: { kind: "daily", time: "08:00" }, nextRunAt: 9 };
    await draw(bot(), null, undefined, {}, { routines: [routine] } as never);
    await click(row("automations"));
    expect(items()[0]!.textContent).toContain("Gmail needs to be reconnected.");
    expect(items()[0]!.textContent).not.toContain("Didn't work");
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

  it("stay open when a phone's back closes the face editor", async () => {
    await draw(bot());
    await click(q("[data-bot-face]"));
    expect(q("[data-panel-avatar-editor]")).not.toBeNull();
    await act(async () => { stepBackLayer(); });
    expect(q("[data-panel-avatar-editor]")).toBeNull();
    expect([backLayerSteps(), document.activeElement, sent("toggleSettings")]).toEqual([0, q("[data-bot-face]"), []]);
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

  it("switch notifications under More", async () => {
    await page("more");
    const notify = q('[data-bot-item="notifications"] [role="switch"]')!;
    expect(notify.getAttribute("aria-checked")).toBe("true");
    await click(notify);
    expect(patched()).toEqual([{ notifications: false }]);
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

  it("hand deleting to the dialog that asks first", async () => {
    await page("more");
    await click(q("[data-bot-action=delete]"));
    expect(who.sheet).toHaveBeenLastCalledWith({ kind: "delete", id: "triage" });
    expect(sent("deleteBot")).toEqual([]);
  });

  it("close with their bot, whoever deleted it: the next one's never open in their place", async () => {
    const [triage, payroll] = [bot(), bot({ id: "payroll", name: "Payroll" })];
    await draw(triage, null, undefined, {}, { bots: [triage, payroll] });
    await draw(payroll, null, undefined, {}, { bots: [triage, payroll] });
    expect(sent("toggleSettings"), "another bot was chosen").toEqual([]);
    await draw(triage, null, undefined, {}, { bots: [triage] });
    expect(sent("toggleSettings")).toEqual([{ type: "toggleSettings", open: false }]);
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
