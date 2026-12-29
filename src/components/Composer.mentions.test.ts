// @vitest-environment happy-dom
// Picking a bot from the @ list sends its id with the words, so the bot picked is the one reached even when another
// bot has the same name. Typed names carry no ids. The desktop app and the web app share this composer.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { setTeamPeople } from "@/state/team-people";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: (path: string) => (path === "/api/email" ? Promise.resolve({ state: "disconnected" }) : Promise.reject(new Error(`no ${path} here`))), useStore: () => ({
    state: { ...original.initialState, bots: [scout, analyst, chief], instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true, composioMcp: true },
    }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/connected-apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/connected-apps")>()),
  preloadConnectedApps: () => Promise.resolve({ authoritative: true, services: { gmail: { connected: true }, slack: { connected: true }, notion: { connected: false } } }),
}));
vi.mock("@/lib/app-catalog-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-catalog-cache")>()),
  loadAppCards: () => Promise.resolve(new Map([["gmail", { slug: "gmail", label: "Gmail", logo: null, domain: null, blurb: "" }]])),
  onAppCatalog: () => () => {},
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
// The model picker in Advanced mode's footer reads a store this file does not build.
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));
const sideApi = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return { ...actual, api: (path: string, init?: Parameters<typeof actual.api>[1]) => path.startsWith("/api/side-question") ? sideApi(path, init) : actual.api(path, init) };
});

import { Composer } from "./Composer";
import { currentSideQuestion, resetSideQuestion } from "@/state/side-question";

const scout: Bot = {
  id: "scout", threadId: "scout-thread", name: "Scout", title: "Support agent", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const analyst: Bot = { ...scout, id: "quill-analyst", threadId: "analyst-thread", name: "Quill", title: "Analyst", color: "teal" };
const chief: Bot = { ...scout, id: "quill-chief", threadId: "chief-thread", name: "Quill", title: "", color: "purple", chiefOfStaff: true };
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: [scout.id, analyst.id, chief.id],
  defaultResponder: { kind: "member", botId: scout.id }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};
const quiet: Group = { ...room, id: "quiet", threadId: "quiet-thread" };
const drafts = [`group:${room.id}:${room.threadId}`, `bot:${scout.id}:${scout.threadId}`, `group:${quiet.id}:${quiet.threadId}`];

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  for (const id of drafts) restoreComposerDraft(id, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  for (const id of drafts) restoreComposerDraft(id, { text: "", attachments: [] });
  resetSideQuestion();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const input = () => [...container.querySelectorAll("textarea")].find((field) => !field.closest("[data-side-question]"))!;
function type(draftId: string, text: string) {
  flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
  input().setSelectionRange(text.length, text.length);
  flushSync(() => input().dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true })));
}
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
function pick(name: string, role: string) {
  const option = options().find((one) => one.textContent?.includes(name) && one.textContent.includes(role));
  if (!option) throw new Error(`no ${name}, ${role} in the @ list: ${options().map((one) => one.textContent).join(" | ")}`);
  flushSync(() => option.click());
}
function send() {
  flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}
const sent = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "sendGroup" || action.type === "send");

describe("a room's @ list", () => {
  beforeEach(() => flushSync(() => root.render(createElement(Composer, { group: room, members: [scout, analyst, chief] }))));

  it("shows each Quill by its role, and sends the picked one's id", () => {
    type(drafts[0]!, "@Qu");
    expect(options().map((one) => one.textContent)).toEqual([expect.stringContaining("Analyst"), expect.stringContaining("Chief of Staff")]);
    pick("Quill", "Chief of Staff");
    expect(input().value).toBe("@Quill ");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "sendGroup", groupId: room.id, text: "@Quill", mentions: [chief.id] })]);
  });

  it("sends a typed name with no ids, and forgets a pick once its line is sent", () => {
    type(drafts[0]!, "@Qu");
    pick("Quill", "Analyst");
    send();
    type(drafts[0]!, "@Quill check the numbers");
    send();
    expect(sent().map((action) => action.mentions)).toEqual([[analyst.id], []]);
  });

  it("keeps the pick with words a failed send hands back", () => {
    type(drafts[0]!, "@Qu");
    pick("Quill", "Chief of Staff");
    send();
    flushSync(() => sent()[0]!.onError());
    expect(input().value).toBe("@Quill ");
    send();
    expect(sent().map((action) => action.mentions)).toEqual([[chief.id], [chief.id]]);
  });
});

describe("a room's /btw", () => {
  beforeEach(() => flushSync(() => root.render(createElement(Composer, { group: room, members: [scout, analyst, chief] }))));

  it("forgets a pick once a side question takes its line", async () => {
    sideApi.mockImplementation(async (_path: string, init?: { method?: string; body?: string }) =>
      init?.method === "POST" ? { sideId: `side-${JSON.parse(init.body!).botId}`, text: "Done." } : {});
    const asked = () => sideApi.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(init.body).botId);
    type(drafts[0]!, "/btw @Qu");
    pick("Quill", "Analyst");
    type(drafts[0]!, "/btw @Quill what changed?");
    send();
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    type(drafts[0]!, "/btw and @Qu");
    pick("Quill", "Chief of Staff");
    type(drafts[0]!, "/btw and @Quill, the plan?");
    send();
    await vi.waitFor(() => expect(currentSideQuestion()?.status).toBe("idle"));
    expect(asked()).toEqual([analyst.id, chief.id]);
    expect(sent()).toEqual([]);
  });
});

describe("a one-to-one chat's @ list", () => {
  it("sends the picked teammate's id too", () => {
    flushSync(() => root.render(createElement(Composer, { bot: scout })));
    type(drafts[1]!, "ask @Qu");
    pick("Quill", "Analyst");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "send", botId: scout.id, text: "ask @Quill", mentions: [analyst.id] })]);
  });
});

describe("a one-to-one chat's connected apps in the @ list", () => {
  const gmailOnly: Bot = { ...scout, connectorScopes: { apps: { gmail: "read" } } };

  it("lists the connected apps the bot may use under Apps, draws the pick as a mention, and sends its slug", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: scout })));
    type(drafts[1]!, "@");
    await vi.waitFor(() => expect(options().map((one) => one.textContent)).toContain("GmailUse this app for this message"));
    expect([...container.querySelectorAll("[data-mention-section]")].map((heading) => heading.textContent)).toEqual(["Bots", "Apps"]);
    expect(options().map((one) => one.textContent)).not.toContain(expect.stringContaining("Notion"));
    type(drafts[1]!, "@gm");
    pick("Gmail", "Use this app");
    expect(input().value).toBe("@Gmail ");
    expect(container.querySelector(".mention-highlight")?.textContent).toBe("@Gmail");
    type(drafts[1]!, "@Gmail find the invoice");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "send", botId: scout.id, text: "@Gmail find the invoice", apps: ["gmail"] })]);
  });

  it("leaves out an app the bot may not use, and sends no apps for it", async () => {
    flushSync(() => root.render(createElement(Composer, { bot: gmailOnly })));
    type(drafts[1]!, "@");
    await vi.waitFor(() => expect(options().map((one) => one.textContent)).toContain("GmailUse this app for this message"));
    expect(options().map((one) => one.textContent)).not.toContain(expect.stringContaining("Slack"));
    type(drafts[1]!, "@Slack post it");
    send();
    expect(sent()[0]).not.toHaveProperty("apps");
  });
});

describe("the @ list's shape", () => {
  beforeEach(() => flushSync(() => root.render(createElement(Composer, { group: quiet, members: [scout, analyst, chief] }))));
  const typeChange = (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), value);
    flushSync(() => input().dispatchEvent(new Event("input", { bubbles: true })));
  };

  it("groups its rows under Bots and Groups, calls nobody an Agent, says what @everyone does, and offers no bug report", () => {
    type(drafts[2]!, "@");
    expect([...container.querySelectorAll("[data-mention-section]")].map((heading) => heading.textContent)).toEqual(["Bots", "Groups"]);
    expect(options().map((one) => one.textContent)).toEqual([
      expect.stringContaining("Scout"), expect.stringContaining("Quill"), expect.stringContaining("Quill"), "everyoneNotify everyone in this room",
    ]);
    expect(container.textContent).not.toContain("Agent");
    expect(container.textContent).not.toContain("devs");
  });

  it("puts teammates first, under People", () => {
    const olive = { email: "olive@acme.test", name: "Olive", role: "admin", you: true as const };
    const mira = { email: "mira@acme.test", name: "Mira", role: "member" };
    flushSync(() => setTeamPeople({ people: [olive, mira], me: olive, admin: true, needsYou: [] }));
    try {
      type(drafts[2]!, "@");
      expect([...container.querySelectorAll("[data-mention-section]")].map((heading) => heading.textContent)).toEqual(["People", "Bots", "Groups"]);
      expect(options()[0]!.textContent).toContain("Mira");
    } finally {
      flushSync(() => setTeamPeople(null));
    }
  });

  it("says in one line that no one has the name typed, and Enter still sends", () => {
    type(drafts[2]!, "@Eng");
    expect(options()).toEqual([]);
    expect(container.querySelector("[data-mention-unmatched]")?.textContent).toBe("No one called “Eng” here");
    type(drafts[2]!, "@Eng team");
    expect(container.querySelector("[data-mention-unmatched]"), "a space ends the name").toBeNull();
    type(drafts[2]!, "@dev");
    expect(container.querySelector("[data-mention-unmatched]"), "@devs is typed, never offered, and is no one's name").toBeNull();
    type(drafts[2]!, "@Eng");
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "sendGroup", groupId: quiet.id, text: "@Eng" })]);
  });

  it("leaves one space after a picked name, whether the person types another or one was already there", () => {
    type(drafts[2]!, "@Sc");
    pick("Scout", "Support agent");
    expect(input().value).toBe("@Scout ");
    typeChange("@Scout  ");
    expect(input().value).toBe("@Scout ");
    typeChange("@Scout c");
    expect(input().value).toBe("@Scout c");
    flushSync(() => restoreComposerDraft(drafts[2]!, { text: "@Sc can you", attachments: [] }));
    input().setSelectionRange(3, 3);
    flushSync(() => input().dispatchEvent(new KeyboardEvent("keyup", { key: "c", bubbles: true })));
    pick("Scout", "Support agent");
    expect(input().value).toBe("@Scout can you");
  });
});
