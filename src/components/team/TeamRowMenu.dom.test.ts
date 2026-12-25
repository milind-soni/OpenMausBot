// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Bot, ConfigStatus, Group } from "@/state/store";
import { setTeamPeople } from "@/state/team-people";

const api = vi.hoisted(() => vi.fn(async (_path: string, _init?: RequestInit) => ({ stopped: 0 })));
const sheet = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api }));
vi.mock("@/lib/team-sheets", async (original) => ({ ...await original<typeof import("@/lib/team-sheets")>(), openTeamSheet: sheet }));
const { BotEditorStore, initialState } = await import("@/state/store");
const { TeamRowMenu } = await import("./TeamRowMenu");

const room = (extra: Partial<Group> = {}) => ({ id: "room", threadId: "main", name: "Launch week", memberIds: ["Scout"], createdAt: 1, messages: [], ...extra }) as unknown as Group;
let host: HTMLDivElement, root: Root;
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const triage = { id: "triage", name: "Prod triage", section: "Support", threadId: "main", messages: [], tasks: [] } as unknown as Bot;
const draw = async (row: { group: Group } | { bot: Bot }, admin: boolean, config: Partial<ConfigStatus> = {}) => {
  setTeamPeople({ directMessages: true, people: [], me: null, admin, needsYou: [] });
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state: { ...initialState, config: { ...initialState.config, ...config } as ConfigStatus }, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(TeamRowMenu, { target: { x: 1, y: 1, ...row }, lastBot: false, onArchive: vi.fn(), onClose: vi.fn() }),
  })));
  return items().map((one) => one.textContent);
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  sheet.mockReset();
  api.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); setTeamPeople(null); vi.unstubAllGlobals(); });

it("offers to delete a bot to an admin, and a group chat to whoever made it too", async () => {
  expect(await draw({ group: room() }, true)).toEqual(["Settings", "Delete group chat"]);
  expect(await draw({ group: room({ youManage: true }) }, false)).toEqual(["Settings", "Delete group chat"]);
  await act(async () => items()[1].click());
  expect(sheet).toHaveBeenLastCalledWith({ kind: "delete", id: "room" });
  await draw({ bot: triage }, true);
  await act(async () => items().at(-1)!.click());
  expect(sheet).toHaveBeenLastCalledWith({ kind: "delete", id: "triage" });
});
it("offers nobody else that, and never for the team's own group", async () => {
  expect(await draw({ group: room() }, false)).toEqual(["Settings"]);
  expect(await draw({ group: room({ defaultKind: "team" }) }, true)).toEqual(["Settings"]);
});
it.each([
  ["Resume bot", { bots: ["triage"], departments: [] }, { kind: "bot", id: "triage", paused: false }],
  ["Resume department", { bots: [], departments: ["Support"] }, { kind: "department", id: "Support", paused: false }],
  ["Resume every bot", { bots: [], departments: [], all: true as const }, { kind: "all", paused: false }],
])("lets an admin let a paused bot go again: %s", async (label, pausedByPerson, body) => {
  const config = { heldBots: ["triage"], pausedByPerson };
  expect(await draw({ bot: triage }, false, config)).not.toContain(label);
  expect((await draw({ bot: triage }, true, config))[0]).toBe(label);
  await act(async () => items()[0].click());
  expect(JSON.parse(String(api.mock.calls[0]![1]!.body))).toEqual(body);
});
it("says nothing of pausing over a bot that takes work", async () => {
  expect((await draw({ bot: triage }, true)).filter((label) => /pause|resume/i.test(label ?? ""))).toEqual([]);
});
