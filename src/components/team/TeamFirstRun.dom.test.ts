// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CLOUD_SETUP_HIDDEN, CLOUD_WELCOME_DONE } from "@/lib/cloud-setup";
import { ADPLUG_CARD_NOTICE, HINDSIGHT_CARD_NOTICE, MODELGO_CARD_NOTICE, TEAM_NEWS_NOTICE, TEAMS_NOTICE, WHATS_NEW_NOTICE } from "@/lib/notices";
import { SIMPLE_MODE_PROMPT_KEY } from "@/lib/simple-mode-prompt";
import type { AppState, Bot } from "@/state/store";

vi.mock("@/lib/default-bot", async (original) => ({ ...await original<typeof import("@/lib/default-bot")>(), useViewerEmail: () => "ada@acme.test" }));
const { TeamFirstRun } = await import("./TeamFirstRun");
const { BotEditorStore, initialState } = await import("@/state/store");
const { resetTeamWelcome } = await import("@/lib/team-welcome");

const NEWS = [TEAM_NEWS_NOTICE, WHATS_NEW_NOTICE, TEAMS_NOTICE, MODELGO_CARD_NOTICE, ADPLUG_CARD_NOTICE, HINDSIGHT_CARD_NOTICE];
let host: HTMLDivElement, root: Root, welcomedAt: number | null, saved: Array<{ path: string; body: any }>;
const dispatch = vi.fn();
const MAUS = { id: "maus", name: "MausBot", threadId: "t", defaultBot: { person: "ada@acme.test" }, tasks: [], messages: [] } as unknown as Bot;
async function draw(role: "owner" | "admin" | "member", hintsSeen: string[] = [], welcomed = false) {
  const state = { ...initialState, connected: true, hydrated: true, bots: [{ ...MAUS, ...(welcomed ? { welcomed: true } : {}) }],
    config: { cloudHome: true, team: { id: "acme", name: "Acme", role }, onboarding: { completedAt: null, version: 1, hintsSeen }, features: { teamLayout: true } } } as unknown as AppState;
  await act(async () => {
    root.render(createElement(BotEditorStore, {
      value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
      children: createElement(TeamFirstRun, { viewer: { hosted: true, canSave: role !== "member", cloudHome: true, teamRole: role } as never }),
    }));
    for (let turn = 0; turn < 5; turn++) await new Promise((done) => setTimeout(done, 0));
  });
}
const hints = () => saved.flatMap(({ body }) => [...(body.hints ?? []), ...(body.onboarding?.hintsSeen ?? [])]);
const welcomes = () => saved.filter(({ body }) => body.welcomed === true);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  resetTeamWelcome();
  dispatch.mockReset();
  saved = []; welcomedAt = null;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") saved.push({ path: String(url), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ welcome: { invitedBy: "olive@acme.test", welcomedAt, hints: [] } }), { headers: { "content-type": "application/json" } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("draws nothing, and counts a member's welcome and the app's news and sponsors as seen, once", async () => {
  await draw("member");
  expect(host.innerHTML).toBe("");
  expect(welcomes()).toHaveLength(1);
  for (const id of NEWS) expect(hints()).toContain(id);
  expect(localStorage.getItem(SIMPLE_MODE_PROMPT_KEY)).not.toBeNull();
  expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateBot" }));
  const count = saved.length;
  await draw("member");
  expect(saved).toHaveLength(count);
});

it("ends the owner's setup pages and their MausBot card too", async () => {
  await draw("owner");
  expect(hints()).toEqual(expect.arrayContaining([CLOUD_WELCOME_DONE, CLOUD_SETUP_HIDDEN]));
  expect(dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "maus", patch: { welcomed: true } });
});

it("saves nothing for someone who has seen it all", async () => {
  welcomedAt = 5;
  await draw("owner", [CLOUD_WELCOME_DONE, CLOUD_SETUP_HIDDEN, ...NEWS], true);
  expect(saved).toEqual([]);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps the news an admin was spared in their own record, never the team's", async () => {
  await draw("admin");
  expect(saved.filter(({ path }) => !path.endsWith("/api/me/welcome")).flatMap(({ body }) => body.onboarding.hintsSeen)).not.toContain(TEAMS_NOTICE);
});
