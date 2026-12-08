// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setAdvancedMode } from "@/lib/interface-mode";
import type { OwnPlace } from "@/lib/place-switches";
import { placeSwitchLine } from "@/lib/place-switches";
import type { PlacesTogetherState } from "@/lib/places-together";
import { resetPlacesTogetherForTest } from "@/lib/places-together";
import { PlacesTogetherSwitch } from "./PlacesTogetherSwitch";
import { SettingsLook } from "./SettingsPrimitives";

let container: HTMLDivElement, root: Root, said: PlacesTogetherState, changed: () => void;
const place = (key: string, kind: OwnPlace["kind"], name: string | null, over: Partial<OwnPlace> = {}): OwnPlace =>
  ({ key: key as OwnPlace["key"], kind, name, environmentId: null, state: "ready", lastSeenAt: null, bots: [], sections: [], newBot: true, ...over });
const places = (over: Record<string, Partial<OwnPlace>> = {}): OwnPlace[] => [
  place("computer", "this-computer", null, { here: true, home: true }),
  place("cloud", "my-cloud", null, over.cloud),
  place("s0a1b2c3d", "own-server", "Mac mini", over.mini),
];
const state = (over: Partial<PlacesTogetherState> = {}): PlacesTogetherState => ({ v: 1, available: true, on: true, here: "computer", home: "computer",
  other: { home: "cloud", state: "ready", bots: [] }, places: places(), ...over });
const off = (): PlacesTogetherState => ({ v: 1, available: true, on: false, here: "computer", other: null });
const page = {
  state: vi.fn(async () => said),
  set: vi.fn(async (on: boolean) => { said = on ? state() : off(); return said; }),
  setPlace: vi.fn(async (key: string, on: boolean) => { said = state({ places: places({ [key === "cloud" ? "cloud" : "mini"]: on ? {} : { off: true, state: "offline", newBot: false } }) }); changed(); return said; }),
  open: vi.fn(async () => true),
  onChanged: vi.fn((cb: () => void) => { changed = cb; return () => {}; }),
};
const q = (selector: string) => document.body.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
const render = async (allPlaces: boolean) => {
  await act(async () => root.render(createElement(SettingsLook.Provider, { value: true }, createElement(PlacesTogetherSwitch, { allPlaces }))));
  await act(async () => {});
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  said = state();
  window.ogb = { placesTogether: page } as never;
  for (const fn of Object.values(page)) fn.mockClear();
  setAdvancedMode(false);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); resetPlacesTogetherForTest(); setAdvancedMode(false); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; });

it("with the flag off the switch is today's in both modes, even while main lists places", async () => {
  for (const advanced of [false, true]) {
    setAdvancedMode(advanced);
    await render(false);
    expect(q("[data-places-together]")!.textContent).toContain("This computer and My Cloud together");
    expect(q("[data-places-together]")!.textContent).not.toContain("My places work together");
    expect(all("[data-place-switch]")).toEqual([]);
    expect(all("[role=switch]")).toHaveLength(1);
  }
});

it("Simple: one switch, renamed, whose line names every place; no switch per place", async () => {
  await render(true);
  const row = q("[data-places-together]")!;
  expect(row.getAttribute("data-places-together")).toBe("on");
  expect(row.textContent).toContain("My places work together");
  expect(row.textContent).toContain("Bots on This computer, My Cloud, and Mac mini show in one list");
  expect(row.textContent, "turning it on here still lends the Clouds commands, so it still says so").toContain("your Clouds' bots run commands on this computer");
  expect(all("[data-place-switch]")).toEqual([]);
  expect(all("[role=switch]")).toHaveLength(1);
  await act(async () => q("[data-places-together] [role=switch]")!.click());
  expect(page.set.mock.calls).toEqual([[false]]);
  expect(q("[data-places-together]")!.getAttribute("data-places-together")).toBe("off");
  expect(q("[data-places-together]")!.textContent, "off, main lists no places: the line names the two it joins first").toContain("Bots on This computer and My Cloud show in one list");
});

it("Advanced: a switch for each place besides this computer, under the one switch", async () => {
  setAdvancedMode(true);
  await render(true);
  expect(q("[data-places-together]")!.textContent).toContain("My places work together");
  expect(all("[data-place-switch]").map((row) => row.getAttribute("data-place-switch"))).toEqual(["cloud", "s0a1b2c3d"]);
  expect(q("[data-place-switch=cloud]")!.textContent).toBe("My CloudIts bots show in your list.");
  expect(q("[data-place-switch=s0a1b2c3d]")!.textContent).toBe("Mac miniIts bots show in your list.");
  expect(q("[data-place-switch=s0a1b2c3d] [role=switch]")!.getAttribute("aria-label")).toBe("Mac mini");
  expect(q("[data-place-switch=s0a1b2c3d] [role=switch]")!.getAttribute("aria-checked")).toBe("true");
});

it("Advanced: turning one place off asks main for that place alone, and its row says it is off", async () => {
  setAdvancedMode(true);
  await render(true);
  await act(async () => q("[data-place-switch=s0a1b2c3d] [role=switch]")!.click());
  expect(page.setPlace.mock.calls).toEqual([["s0a1b2c3d", false]]);
  expect(page.set).not.toHaveBeenCalled();
  const row = q("[data-place-switch=s0a1b2c3d]")!;
  expect(row.getAttribute("data-place-on")).toBe("off");
  expect(row.textContent, "a place turned off is not called offline").toBe("Mac miniOff. Its bots aren't in your list.");
  expect(q("[data-places-together]")!.textContent, "the one line names only the places that are on").toContain("Bots on This computer and My Cloud show in one list");
  await act(async () => q("[data-place-switch=s0a1b2c3d] [role=switch]")!.click());
  expect(page.setPlace.mock.calls[1]).toEqual(["s0a1b2c3d", true]);
  expect(q("[data-place-switch=s0a1b2c3d]")!.getAttribute("data-place-on")).toBe("on");
});

it("Advanced: a place that can't be saved says so on its own row", async () => {
  setAdvancedMode(true);
  page.setPlace.mockRejectedValueOnce(new Error("no"));
  await render(true);
  await act(async () => q("[data-place-switch=cloud] [role=switch]")!.click());
  expect(q("[data-place-switch=cloud] [role=alert]")!.textContent).toBe("That couldn't be saved. Try again.");
  expect(q("[data-place-switch=s0a1b2c3d] [role=alert]")).toBeNull();
});

it("Advanced: with the one switch off there are no places to turn, only the switch", async () => {
  setAdvancedMode(true);
  said = off();
  await render(true);
  expect(q("[data-places-together]")!.getAttribute("data-places-together")).toBe("off");
  expect(all("[data-place-switch]")).toEqual([]);
});

it("each place's line says how it is doing", () => {
  const now = Date.UTC(2026, 0, 2, 12), mini = (over: Partial<OwnPlace>) => place("s0a1b2c3d", "own-server", "Mac mini", over);
  expect(placeSwitchLine(mini({ state: "reconnecting" }), now)).toBe("Reconnecting…");
  expect(placeSwitchLine(mini({ state: "offline" }), now)).toBe("Offline");
  expect(placeSwitchLine(mini({ state: "offline", lastSeenAt: now - 3 * 3_600_000 }), now)).toBe("Offline · last seen 3 hr ago");
  expect(placeSwitchLine(mini({ state: "signed-out" }), now)).toBe("Signed out. Open Mac mini to sign in again.");
  expect(placeSwitchLine(mini({ state: "outdated" }), now)).toBe("Needs an update to show its bots here.");
  expect(placeSwitchLine(place("cloud", "my-cloud", null, { state: "asleep" }), now)).toBe("Asleep. Open a bot to wake it.");
  expect(placeSwitchLine(place("cloud", "my-cloud", null, { state: "waking" }), now)).toBe("Waking up…");
  expect(placeSwitchLine(mini({ state: "offline", off: true, lastSeenAt: now }), now)).toBe("Off. Its bots aren't in your list.");
});

it("My Cloud's page keeps today's switch whatever the flag says", async () => {
  said = { v: 1, available: true, on: true, here: "cloud", home: "computer", other: { home: "computer", state: "ready", bots: [] } };
  setAdvancedMode(true);
  await render(true);
  expect(q("[data-places-together]")!.textContent).toContain("This computer and My Cloud together");
  expect(all("[data-place-switch]")).toEqual([]);
});
