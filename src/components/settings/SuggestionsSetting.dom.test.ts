// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

type Features = { suggestions?: "off" | "fewer" | "normal" | "more" };
const fixture = vi.hoisted(() => ({
  state: { config: {} as { features?: Features } },
  sent: [] as Array<{ path: string; method: string; body: unknown }>,
  dispatched: [] as unknown[],
  failure: null as Error | null,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: (action: unknown) => fixture.dispatched.push(action) }),
  api: async (path: string, init: { method: string; body: string }) => {
    fixture.sent.push({ path, method: init.method, body: JSON.parse(init.body) });
    if (fixture.failure) throw fixture.failure;
    return { features: JSON.parse(init.body).features };
  },
}));

const { SuggestionsSetting } = await import("./SuggestionsSetting");
const { SettingsLook } = await import("../SettingsPrimitives");

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.sent.length = 0;
  fixture.dispatched.length = 0;
  fixture.failure = null;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const show = async (features: Features) => {
  fixture.state.config = { features };
  await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(SuggestionsSetting))); });
};
const choices = () => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
const chosen = () => choices().filter((choice) => choice.getAttribute("aria-checked") === "true").map((choice) => choice.textContent);
const choose = async (label: string) => { await act(async () => { choices().find((choice) => choice.textContent === label)!.click(); }); };

it("is not there where the server lists no level (a team's place)", async () => {
  await show({});
  expect(container.innerHTML).toBe("");
});

it("shows four choices with the saved one selected, and choosing More saves only that", async () => {
  await show({ suggestions: "fewer" });
  expect(container.textContent).toContain("Suggestions from your bots");
  expect(container.textContent).toContain("They speak up when they spot something useful, with the work already done.");
  expect(choices().map((choice) => choice.textContent)).toEqual(["Off", "Fewer", "Normal", "More"]);
  expect(chosen()).toEqual(["Fewer"]);
  await choose("More");
  expect(fixture.sent).toEqual([{ path: "/api/config", method: "PUT", body: { features: { suggestions: "more" } } }]);
  expect(fixture.dispatched).toEqual([{ type: "configStatus", config: { features: { suggestions: "more" } } }]);
});

it("saves the choice already shown, which starts stopped looks again", async () => {
  await show({ suggestions: "normal" });
  await choose("Normal");
  expect(fixture.sent).toEqual([{ path: "/api/config", method: "PUT", body: { features: { suggestions: "normal" } } }]);
});

it("shows why a save failed and keeps the old choice", async () => {
  fixture.failure = new Error("No connection.");
  await show({ suggestions: "off" });
  await choose("Normal");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("No connection.");
  expect(chosen()).toEqual(["Off"]);
  expect(fixture.dispatched).toEqual([]);
});
