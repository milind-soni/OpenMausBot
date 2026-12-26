// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PageViewerContext } from "@/lib/cloud-sign-in";
import { LOCAL_VIEWER } from "@/lib/onboarding";
import type { AppState, Bot, InstanceInfo } from "@/state/store";

const OLIVE = "olive@acme.test", ADA = "ada@acme.test", BOB = "bob@acme.test";
const seen = vi.hoisted(() => ({ opened: vi.fn() }));
vi.mock("../inbox/home-ready", () => ({ useHomeReady: () => true }));
vi.mock("@/lib/app-links", async (original) => ({ ...await original<typeof import("@/lib/app-links")>(), openExternalLink: seen.opened }));

const { TeamIntro } = await import("./TeamIntro");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { resetTeamWelcome } = await import("@/lib/team-welcome");
const { setTeamChats } = await import("@/state/team-chats");
const { setTeamPeople } = await import("@/state/team-people");

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({ id, name, threadId: id, title: "", description: "", color: "green", messages: [], notifications: true, unread: false,
  modelSelection: { instanceId: "claude", model: "m" }, access: { everyone: "chat", people: {} }, yourAccess: "chat", tasks: [], ...extra } as Bot);
const claude = (authenticated: boolean): InstanceInfo => ({ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { default: "m", options: [] }, snapshot: { state: "available", authenticated } } as InstanceInfo);
const PEOPLE = [{ email: OLIVE, name: "Olive Park", role: "owner" }, { email: ADA, name: "Ada Reyes", role: "admin" }, { email: BOB, name: "Bob Chen", role: "member" }];
const dispatch = vi.fn();
let host: HTMLDivElement, root: Root, sessionLost = false;

async function draw(who: string, { bots = [], alone = false, answered = false, ready = true, invitedBy = ADA }: { bots?: Bot[]; alone?: boolean; answered?: boolean; ready?: boolean; invitedBy?: string } = {}) {
  const me = PEOPLE.find((person) => person.email === who)!, admin = me.role !== "member";
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ welcome: { invitedBy: me.role === "owner" ? null : invitedBy, welcomedAt: null, hints: [] } }), { headers: { "content-type": "application/json" } }));
  setTeamChats({ teamId: "team-acme", member: !admin, opened: [], person: who, oneList: true });
  setTeamPeople({ people: alone ? [me] : PEOPLE, me: { ...me, you: true }, admin, needsYou: [] } as never);
  const state = { ...initialState, connected: true, hydrated: true, instances: [claude(ready)], bots: [...bots, bot("maus", "MausBot", { defaultBot: { person: who } })],
    config: { cloudHome: true, team: { id: "team-acme", name: "Acme", role: me.role, cloudPage: "https://admin.example.test/cloud" }, profile: { name: me.name }, features: { teamLayout: true } } } as unknown as AppState;
  await act(async () => {
    root.render(createElement(BotEditorStore, {
      value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
      children: createElement(PageViewerContext.Provider, { value: sessionLost ? LOCAL_VIEWER : { hosted: true, canSave: admin, cloudHome: true, teamRole: me.role } as never },
        createElement(TeamIntro, { botId: "maus", messageId: "m1", answered })),
    }));
    await new Promise((done) => setTimeout(done, 0));
  });
}
const lines = () => [...host.querySelectorAll("[data-helper-line]")].map((line) => line.textContent);
const offers = () => [...host.querySelectorAll<HTMLButtonElement>("[data-team-offer]")];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setLocale("en");
  resetTeamWelcome();
  sessionLost = false;
  dispatch.mockReset(); seen.opened.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamChats(null); setTeamPeople(null);
  vi.unstubAllGlobals();
});

it("asks a new team's owner what to set up, with the two first steps under it", async () => {
  await draw(OLIVE, { alone: true });
  expect(lines()).toEqual(["Hi Olive! I'm MausBot. Acme is ready. What should we set up first?"]);
  expect(offers().map((offer) => offer.textContent)).toEqual(["Make a bot", "Invite people"]);
  await act(async () => offers()[0]!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "newBot" });
  await act(async () => offers()[1]!.click());
  expect(seen.opened).toHaveBeenCalledWith(expect.stringContaining("/people"));
  expect(offers().map((offer) => offer.textContent)).toEqual(["Make a bot"]);
});

it("takes each step away once it is done, and both once the owner writes", async () => {
  await draw(OLIVE, { bots: [bot("triage", "Prod triage")] });
  expect(offers()).toEqual([]);
  await draw(OLIVE, { alone: true, answered: true });
  expect(offers()).toEqual([]);
  expect(lines()).toHaveLength(1);
});

it("tells a member who invited them and what is ready, and offers nothing", async () => {
  await draw(BOB, { bots: [bot("triage", "Prod triage"), bot("payroll", "Payroll"), bot("books", "Books", { yourAccess: "view" })] });
  expect(lines()).toEqual(["Hi Bob! I'm MausBot. Ada invited you to Acme.", "Payroll and Prod triage are ready for you. Ask me how to do anything here."]);
  expect(offers()).toEqual([]);
});

it("asks a member with nothing shared yet what they are working on", async () => {
  await draw(BOB);
  expect(lines()[1]).toBe("Nothing is shared with you yet. What are you working on?");
  expect(offers()).toEqual([]);
});

it("names the owner to a member while no AI answers yet", async () => {
  await draw(BOB, { ready: false, bots: [bot("payroll", "Payroll")] });
  expect(lines()[1]).toBe("I can help once Olive connects an AI for Acme.");
});

it("never greets a member as the owner because their sign-in could not be read", async () => {
  sessionLost = true;
  await draw(BOB);
  expect(lines()[0]).toBe("Hi Bob! I'm MausBot. Ada invited you to Acme.");
});

it("holds its place, without a word, until it knows who it is talking to", async () => {
  await draw(BOB);
  await act(async () => setTeamPeople(null));
  expect(lines()).toEqual([]);
  expect(host.textContent).toBe("");
});
