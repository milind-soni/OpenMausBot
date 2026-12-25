// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BotEditorStore, initialState, type Group } from "@/state/store";
import { setLocale } from "@/lib/i18n";
import { setTeamPeople } from "@/state/team-people";
import { TeamRowMenu } from "./TeamRowMenu";

const room = (extra: Partial<Group> = {}) => ({ id: "room", threadId: "main", name: "Launch week", memberIds: ["Scout"], createdAt: 1, messages: [], ...extra }) as unknown as Group;
const onDelete = vi.fn();
let host: HTMLDivElement, root: Root;
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const draw = async (group: Group, admin: boolean) => {
  setTeamPeople({ directMessages: true, people: [], me: null, admin, needsYou: [] });
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state: initialState, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(TeamRowMenu, { target: { x: 1, y: 1, group }, lastBot: false, onArchive: vi.fn(), onDelete, onClose: vi.fn() }),
  })));
  return items().map((one) => one.textContent);
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  onDelete.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); setTeamPeople(null); vi.unstubAllGlobals(); });

it("offers to delete a group chat to an admin and to whoever made it", async () => {
  expect(await draw(room(), true)).toEqual(["Settings", "Delete group chat"]);
  expect(await draw(room({ youManage: true }), false)).toEqual(["Settings", "Delete group chat"]);
  await act(async () => items()[1].click());
  expect(onDelete).toHaveBeenCalledWith({ group: expect.objectContaining({ id: "room" }) });
});
it("offers nobody else that, and never for the team's own group", async () => {
  expect(await draw(room(), false)).toEqual(["Settings"]);
  expect(await draw(room({ defaultKind: "team" }), true)).toEqual(["Settings"]);
});
