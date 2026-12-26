// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setAdvancedMode } from "./interface-mode";
import { LAYOUT_WAIT_MS, useLayoutKnown } from "./layout-known";
import { rememberTeamSignIn } from "./session";

type Settings = Parameters<typeof useLayoutKnown>[0];
const settings = (teamLayout: boolean): Settings => ({ team: { id: "team-acme", name: "Acme" }, features: { teamLayout } }) as unknown as Settings;
let root: Root, known: boolean;
const Probe = ({ config }: { config: Settings }) => { known = useLayoutKnown(config); return null; };
const draw = (config: Settings) => act(async () => root.render(createElement(Probe, { config })));
const launch = async (config: Settings) => {
  await act(async () => root?.unmount());
  root = createRoot(document.createElement("div"));
  await draw(config);
  return known;
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  setAdvancedMode(false);
  rememberTeamSignIn("https://cloud.example.test/cloud/team/team-acme");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("waits for a team's settings, though not for ever", async () => {
  expect(await launch(null)).toBe(false);
  await draw(settings(true));
  expect(known).toBe(true);
  expect(await launch(null)).toBe(false);
  await act(async () => vi.advanceTimersByTime(LAYOUT_WAIT_MS));
  expect(known).toBe(true);
});

it("never waits where the layout is known without them: anywhere but a team's page, and in Advanced", async () => {
  setAdvancedMode(true);
  expect(await launch(null)).toBe(true);
  setAdvancedMode(false);
  localStorage.clear();
  expect(await launch(null)).toBe(true);
});

it("draws the page of a team that switched its layout off straight away, until it is switched on again", async () => {
  await launch(settings(false));
  expect(await launch(null)).toBe(true);
  await draw(settings(true));
  expect(await launch(null)).toBe(false);
});
