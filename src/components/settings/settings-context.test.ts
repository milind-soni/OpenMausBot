import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { BotEditorStore, initialState, type AppState, type ConfigStatus } from "@/state/store";
import { useSettingsContext } from "./settings-context";
import type { SettingsContext } from "./settings-index";

function contextOf(features: Partial<NonNullable<ConfigStatus["features"]>>): SettingsContext {
  const read: SettingsContext[] = [];
  const Probe = () => { read.push(useSettingsContext()); return null; };
  const state = { ...initialState, config: { features } } as AppState;
  renderToStaticMarkup(createElement(BotEditorStore, {
    value: { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(Probe),
  }));
  return read[0]!;
}

it("offers the automation canvas switch, on or off, only where the server names it", () => {
  expect(contextOf({ automationCanvas: true }).automationCanvas).toBe(true);
  expect(contextOf({ automationCanvas: false }).automationCanvas).toBe(true);
  expect(contextOf({}).automationCanvas).toBe(false);
});
