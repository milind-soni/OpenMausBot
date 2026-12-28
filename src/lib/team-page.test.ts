// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { BotEditorStore, initialState, reducer, type AppSettingsSection, type AppState } from "@/state/store";
import { setTeamPeople } from "@/state/team-people";
import { setAdvancedMode } from "./interface-mode";
import { useOnTeamPage, useTeamPagePart } from "./team-page";

let host: HTMLDivElement, root: Root, state: AppState, part: string | null;
const seen: boolean[] = [];
function Settings() { seen.push(useOnTeamPage()); return null; }
function Part() { part = useTeamPagePart()[0]; return null; }
const tree = () => createElement(BotEditorStore, {
  value: { state, dispatch: (action) => { state = reducer(state, action); root.render(tree()); }, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
  children: [state.appSettingsOpen && createElement(Settings, { key: "settings" }), createElement(Part, { key: "part" })],
});
const open = async (section: AppSettingsSection, { role = "admin", layout = true, team = true } = {}) => {
  const me = { email: "ada@acme.test", name: "Ada", role, you: true as const };
  state = reducer({ ...initialState, config: { ...(team ? { team: { id: "team-1", name: "Acme" } } : {}), features: { teamLayout: layout } } as unknown as AppState["config"] }, { type: "toggleAppSettings", open: true, section });
  await act(async () => {
    setTeamPeople(team ? { people: [me], me, admin: role !== "member", needsYou: [] } : null);
    root.render(tree());
  });
  return { page: state.activeView === "team", settings: state.appSettingsOpen, part };
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setAdvancedMode(false);
  seen.length = 0;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamPeople(null);
  setAdvancedMode(false);
  vi.unstubAllGlobals();
});

it.each([["people", "people"], ["botAccess", "bots"], ["usage", "spending"]] as const)("opens the Team page for Settings, %s", async (section, at) => {
  expect(await open(section)).toEqual({ page: true, settings: false, part: at });
});

it("leaves every other page of Settings where it is", async () => {
  expect(await open("notifications")).toMatchObject({ page: false, settings: true });
});

it("changes nothing for a member, off a team, with the layout off or in Advanced mode", async () => {
  expect(await open("usage", { role: "member" })).toMatchObject({ page: false, settings: true });
  expect(await open("usage", { team: false })).toMatchObject({ page: false, settings: true });
  expect(await open("usage", { layout: false })).toMatchObject({ page: false, settings: true });
  await act(async () => setAdvancedMode(true));
  expect(await open("usage")).toMatchObject({ page: false, settings: true });
  expect(seen).not.toContain(true);
});
