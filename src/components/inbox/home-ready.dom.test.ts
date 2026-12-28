// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppState } from "@/state/store";

const server = vi.hoisted(() => ({ board: () => ({ items: [] as unknown[], you: "me" }) }));
const answer = async (path: string) => {
  if (path === "/api/board") return server.board();
  return { welcome: { invitedBy: null, welcomedAt: null, hints: [] } };
};
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: vi.fn(answer) }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: vi.fn(answer) }));

const { initialState, StoreContext } = await import("@/state/store");
const { PageViewerContext } = await import("@/lib/cloud-sign-in");
const { setInboxView } = await import("@/state/inbox");
const { setTeamChats } = await import("@/state/team-chats");
const { setTeamPeople } = await import("@/state/team-people");
const { WorkKeeper } = await import("@/testing/work-keeper");
const { HOME_WAIT_MS, useHomeReady } = await import("./home-ready");

const NO_INBOX = { botId: null, threadId: null, rows: [], anchor: null };
let root: Root, seen: boolean[];
function Probe() { seen.push(useHomeReady()); return null; }
const draw = (teamId: string) => act(async () => root.render(createElement(StoreContext.Provider, { value: {
  state: { ...initialState, bots: [{ id: "maus", name: "MausBot", threadId: "m", defaultBot: { person: "ada@acme.test" }, tasks: [], messages: [{ id: "hi" }] }], config: { team: { id: teamId, name: "Acme", role: "member" }, features: { teamLayout: true } } } as unknown as AppState,
  dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
createElement(PageViewerContext.Provider, { value: { hosted: true } as never }, createElement(WorkKeeper), createElement(Probe)))));
const know = (teamId: string) => act(async () => {
  setTeamChats({ teamId, member: true, opened: [], person: "ada@acme.test", oneList: true });
  setTeamPeople({ people: [], me: null, admin: false, needsYou: [] } as never);
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  seen = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => { root.unmount(); setTeamChats(null); setTeamPeople(null); setInboxView(null); });
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("is ready once everything the chat opens with is known, and stays so", async () => {
  await know("quick");
  await draw("quick");
  expect(seen.at(-1), "what waits on the person is still on its way").toBe(false);
  await act(async () => setInboxView(NO_INBOX));
  expect(seen.at(-1)).toBe(true);
  await act(async () => setInboxView(null));
  expect(seen.at(-1)).toBe(true);
});

it("waits no longer than a moment for a slow part", async () => {
  await know("slow");
  await draw("slow");
  await act(async () => { vi.advanceTimersByTime(HOME_WAIT_MS - 1); });
  expect(seen.at(-1)).toBe(false);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(seen.at(-1)).toBe(true);
});
