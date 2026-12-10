// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setAdvancedMode } from "@/lib/interface-mode";
import { type CommandsBetween, type OwnPlace, placeLinkLine } from "@/lib/place-switches";
import type { PlacesTogetherState } from "@/lib/places-together";
import { resetPlacesTogetherForTest } from "@/lib/places-together";
import { PlacesTogetherSwitch } from "./PlacesTogetherSwitch";
import { SettingsLook } from "./SettingsPrimitives";

const MINI = "s0a1b2c3d";
let container: HTMLDivElement, root: Root, said: PlacesTogetherState, between: CommandsBetween[];
const place = (key: string, kind: OwnPlace["kind"], name: string | null, over: Partial<OwnPlace> = {}): OwnPlace =>
  ({ key: key as OwnPlace["key"], kind, name, environmentId: null, state: "ready", lastSeenAt: null, bots: [], sections: [], newBot: true, ...over });
const places = (mini: Partial<OwnPlace> = { link: { link: "linked", cloud: "linked" } }): OwnPlace[] => [
  place("computer", "this-computer", null, { here: true, home: true }),
  place("cloud", "my-cloud", null),
  place(MINI, "own-server", "Mac mini", mini),
];
const state = (over: Partial<PlacesTogetherState> = {}): PlacesTogetherState => ({ v: 1, available: true, on: true, here: "computer", home: "computer",
  other: { home: "cloud", state: "ready", bots: [] }, places: places(), commands: false, ...over });
const both = (over: Partial<CommandsBetween> = {}): CommandsBetween[] => [
  { from: "cloud", to: MINI, on: false, state: "ready", ...over },
  { from: MINI, to: "cloud", on: false, state: "ready" },
];
const page = {
  state: vi.fn(async () => said),
  set: vi.fn(async () => said),
  setPlace: vi.fn(async () => said),
  setCommands: vi.fn(async (on: boolean) => { said = { ...said, commands: on }; return on; }),
  commandsBetween: vi.fn(async () => between),
  setCommandsBetween: vi.fn(async (from: string, to: string, on: boolean) => { between = between.map((row) => (row.from === from && row.to === to ? { ...row, on } : row)); return between; }),
  open: vi.fn(async () => true),
  onChanged: vi.fn(() => () => {}),
};
const q = (selector: string) => document.body.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
const render = async (allPlaces: boolean, linking: boolean) => {
  await act(async () => root.render(createElement(SettingsLook.Provider, { value: true }, createElement(PlacesTogetherSwitch, { allPlaces, linking }))));
  await act(async () => {});
  await act(async () => {});
};
const click = async (selector: string) => { await act(async () => q(selector)!.click()); await act(async () => {}); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  said = state();
  between = both();
  window.ogb = { placesTogether: page } as never;
  for (const fn of Object.values(page)) fn.mockClear();
  setAdvancedMode(false);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); resetPlacesTogetherForTest(); setAdvancedMode(false); vi.unstubAllGlobals(); delete (window as { ogb?: unknown }).ogb; });

it("with the flags off, or the one list alone on, Settings is as before in both modes: nothing about links or commands", async () => {
  for (const [allPlaces, advanced] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    setAdvancedMode(advanced);
    await render(allPlaces, false);
    expect(q("[data-settings-block=place-commands]"), `${allPlaces} ${advanced}`).toBeNull();
    expect(document.body.textContent).not.toContain("hand work to each other");
    expect(document.body.textContent).not.toContain("work with your other places");
    if (allPlaces && advanced) expect(q(`[data-place-switch=${MINI}]`)!.textContent).toBe("Mac miniIts bots show in your list.");
  }
  // The one list's flag off: the linking flag alone changes nothing.
  setAdvancedMode(true);
  await render(false, true);
  expect(q("[data-places-together]")!.textContent).toContain("This computer and My Cloud together");
  expect(all("[role=switch]")).toHaveLength(1);
  expect(page.commandsBetween).not.toHaveBeenCalled();
});

it("Simple: one switch only, whose line says the places' bots hand each other work; nothing else is asked or shown", async () => {
  await render(true, true);
  expect(all("[role=switch]")).toHaveLength(1);
  expect(q("[data-places-together]")!.textContent).toContain("Bots on This computer, My Cloud, and Mac mini show in one list and hand work to each other.");
  expect(all("[data-place-switch]")).toEqual([]);
  expect(q("[data-settings-block=place-commands]")).toBeNull();
  expect(page.commandsBetween).not.toHaveBeenCalled();
  expect(q("[data-places-together]")!.textContent, "Simple has no switch of its own for the Clouds' commands, so the one switch still says it").toContain("your Clouds' bots run commands on this computer");
});

it("Advanced: the one switch's line leaves the Clouds' commands to their own switch below it; off, it still says turning it on lends them", async () => {
  setAdvancedMode(true);
  await render(true, true);
  expect(q("[data-places-together]")!.textContent).not.toContain("run commands on this computer");
  expect(q("[data-place-commands='cloud>computer']")).not.toBeNull();
  said = { v: 1, available: true, on: false, here: "computer", other: null, commands: false };
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(true, true);
  expect(q("[data-places-together]")!.textContent).toContain("your Clouds' bots run commands on this computer");
});

it("Advanced: each server's line says how it works with the others, then which places may run commands on which", async () => {
  setAdvancedMode(true);
  await render(true, true);
  expect(q(`[data-place-switch=${MINI}]`)!.textContent).toBe("Mac miniIts bots show in your list and work with your other places.");
  expect(q("[data-settings-block=place-commands]")!.textContent).toContain("Running commands");
  expect(all("[data-place-commands]").map((row) => row.getAttribute("data-place-commands"))).toEqual(["cloud>computer", `cloud>${MINI}`, `${MINI}>cloud`]);
  expect(q("[data-place-commands='cloud>computer']")!.textContent).toBe("Let your Clouds run commands on this computerOff. Work from your Clouds runs on this computer without commands or computer use.");
  expect(q(`[data-place-commands='cloud>${MINI}']`)!.textContent).toBe("Let My Cloud run commands on Mac miniOff. Work from My Cloud runs on Mac mini without commands or computer use.");
  expect(q(`[data-place-commands='${MINI}>cloud']`)!.textContent).toBe("Let Mac mini run commands on My CloudOff. Work from Mac mini runs on My Cloud without commands or computer use.");
  for (const row of all("[data-place-commands]")) expect(row.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("false");
});

it("Advanced: turning one on asks first, in its row, in one sentence; only Allow turns it on, and off needs no asking", async () => {
  setAdvancedMode(true);
  await render(true, true);
  const row = `[data-place-commands='cloud>${MINI}']`;
  await click(`${row} [role=switch]`);
  expect(page.setCommandsBetween).not.toHaveBeenCalled();
  expect(q(`${row} [data-place-commands-ask]`)!.textContent).toContain("My Cloud's bots will be able to run any command on Mac mini as you, change or delete files there, and act in your connected apps there.");
  expect(q(`${row} [role=switch]`)!.getAttribute("aria-checked"), "still off while it asks").toBe("false");
  expect(all("[data-place-commands-ask]")).toHaveLength(1);
  // Cancel leaves it off.
  await click(`${row} [data-place-commands-ask] button:not([data-place-commands-allow])`);
  expect(q(`${row} [data-place-commands-ask]`)).toBeNull();
  expect(page.setCommandsBetween).not.toHaveBeenCalled();
  // Allow turns it on, for that pair alone.
  await click(`${row} [role=switch]`);
  await click(`${row} [data-place-commands-allow]`);
  expect(page.setCommandsBetween.mock.calls).toEqual([["cloud", MINI, true]]);
  expect(q(row)!.getAttribute("data-place-commands-on")).toBe("on");
  expect(q(row)!.textContent).toContain("Its bots can run any command on Mac mini as you.");
  expect(q(`[data-place-commands='${MINI}>cloud']`)!.getAttribute("data-place-commands-on")).toBe("off");
  // Off at once.
  await click(`${row} [role=switch]`);
  expect(page.setCommandsBetween.mock.calls[1]).toEqual(["cloud", MINI, false]);
  expect(q(row)!.getAttribute("data-place-commands-on")).toBe("off");
});

it("Advanced: the Clouds' own switch for this computer asks the same way, in its row, then turns lending's switch with no other question", async () => {
  setAdvancedMode(true);
  page.setCommandsBetween.mockImplementation(async (from: string, to: string, on: boolean) => { if (from === "cloud" && to === "computer") said = { ...said, commands: on }; return between; });
  await render(true, true);
  const row = "[data-place-commands='cloud>computer']";
  await click(`${row} [role=switch]`);
  expect(page.setCommandsBetween).not.toHaveBeenCalled();
  expect(page.setCommands, "never lending's own native question").not.toHaveBeenCalled();
  expect(q(`${row} [data-place-commands-ask]`)!.textContent).toContain("Your Clouds' bots will be able to run any command on this computer as you, change or delete any of your files, and act in your connected apps here.");
  await click(`${row} [data-place-commands-allow]`);
  expect(page.setCommandsBetween.mock.calls).toEqual([["cloud", "computer", true]]);
  expect(page.setCommands).not.toHaveBeenCalled();
});

it("Advanced: a switch that can't be read or set now says why and can't be turned; a failed one says so in its row", async () => {
  setAdvancedMode(true);
  between = [{ from: "cloud", to: MINI, on: false, state: "outdated" }, { from: MINI, to: "cloud", on: true, state: "asleep" }];
  await render(true, true);
  expect(q(`[data-place-commands='cloud>${MINI}']`)!.textContent).toContain("Update Mac mini to change this.");
  expect(q(`[data-place-commands='${MINI}>cloud']`)!.textContent).toContain("My Cloud is asleep. Open one of its bots to wake it, then change this.");
  for (const row of all(`[data-place-commands*='${MINI}']`)) expect(row.querySelector("[role=switch]")!.hasAttribute("disabled")).toBe(true);

  between = both();
  page.setCommandsBetween.mockRejectedValueOnce(new Error("refused"));
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(true, true);
  await click(`[data-place-commands='${MINI}>cloud'] [role=switch]`);
  await click(`[data-place-commands='${MINI}>cloud'] [data-place-commands-allow]`);
  expect(q(`[data-place-commands='${MINI}>cloud'] [role=alert]`)!.textContent).toBe("That couldn't be saved. Try again.");
  expect(q(`[data-place-commands='${MINI}>cloud']`)!.getAttribute("data-place-commands-on")).toBe("off");
});

it("Advanced: with the one switch off, or My Cloud turned off and no server linking it, there are no command switches", async () => {
  setAdvancedMode(true);
  said = { v: 1, available: true, on: false, here: "computer", other: null, commands: false };
  await render(true, true);
  expect(q("[data-settings-block=place-commands]")).toBeNull();
  said = state({ places: places().map((one) => (one.key === "cloud" ? { ...one, off: true } : one)) });
  between = [];
  await act(async () => root.unmount());
  root = createRoot(container);
  await render(true, true);
  expect(q("[data-settings-block=place-commands]")).toBeNull();
});

it("a server's line says how its links stand", () => {
  const mini = (link: OwnPlace["link"], over: Partial<OwnPlace> = {}) => place(MINI, "own-server", "Mac mini", { link, ...over });
  expect(placeLinkLine(mini({ link: "linked", cloud: "linked" }))).toBe("Its bots show in your list and work with your other places.");
  expect(placeLinkLine(mini({ link: "linked" }))).toBe("Its bots show in your list and work with your other places.");
  expect(placeLinkLine(mini({ link: "outdated" }))).toBe("Update Mac mini to let its bots work with your others. Open Devices to update it.");
  expect(placeLinkLine(mini({ link: "refused" }))).toBe("Mac mini didn't let its bots work with your others. Open Mac mini to check who can sign in there.");
  expect(placeLinkLine(mini({ link: "unreached" }))).toBe("Its bots show in your list. They work with your others once Mac mini answers.");
  expect(placeLinkLine(mini({ link: "other-server" }))).toBe("Another server answers at Mac mini's address, so its bots don't work with your others.");
  expect(placeLinkLine(mini({ link: "held" }))).toBe("Reconnecting…");
  expect(placeLinkLine(mini({ link: "pairing" }))).toBe("Its bots show in your list. Connecting them to your other places…");
  expect(placeLinkLine(mini({ link: "linked", cloud: "server-outdated" }))).toBe("Its bots work with this computer. Update Mac mini to let them work with My Cloud too.");
  expect(placeLinkLine(mini({ link: "linked", cloud: "cloud-outdated" }))).toBe("Its bots work with this computer, and with My Cloud once My Cloud is updated.");
  expect(placeLinkLine(mini({ link: "linked", cloud: "server-refused" }))).toBe("Its bots work with this computer, not with My Cloud yet.");
  // Off, not answering, or never asked: the list's own line.
  expect(placeLinkLine(mini({ link: "linked" }, { off: true }))).toBe("Off. Its bots aren't in your list.");
  expect(placeLinkLine(mini({ link: "linked" }, { state: "offline" }))).toBe("Offline");
  expect(placeLinkLine(mini(undefined))).toBe("Its bots show in your list.");
  expect(placeLinkLine(mini({ link: null }))).toBe("Its bots show in your list.");
});
