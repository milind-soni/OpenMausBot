// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "./i18n";
import { layPlaceGroup } from "./one-list";
import { listedPlaces, placeHealth, placeName, placesListed, resetPlaceListForTest, setPlaceFilter } from "./place-list";
import type { OwnPlace, PlacesTogetherState } from "./places-together";

const place = (key: string, over: Partial<OwnPlace> = {}): OwnPlace => ({ key: key as OwnPlace["key"], kind: key === "computer" ? "this-computer" : key === "cloud" ? "my-cloud" : "own-server",
  name: key.startsWith("s") ? "Mac mini" : null, environmentId: null, state: "ready", lastSeenAt: null, bots: [], sections: [], newBot: true, ...(key === "computer" ? { here: true as const } : {}), ...over });
const said = (places?: OwnPlace[], over: Partial<PlacesTogetherState> = {}): PlacesTogetherState => ({ v: 1, available: true, on: true, here: "computer", other: null, ...(places ? { places } : {}), ...over });

beforeEach(() => { setLocale("en"); sessionStorage.clear(); resetPlaceListForTest(); });
afterEach(() => resetPlaceListForTest());

describe("the places the sidebar lists", () => {
  it("are none until main lists two that are on, this computer among them", () => {
    expect(placesListed(null)).toBe(false);
    expect(placesListed(said())).toBe(false);
    expect(placesListed(said([place("computer")]))).toBe(false);
    expect(placesListed(said([place("computer"), place("cloud", { off: true })]))).toBe(false);
    expect(placesListed(said([place("cloud"), place("s1a2b3c4d")]))).toBe(false);
    expect(placesListed(said([place("computer"), place("cloud")], { here: "cloud" }))).toBe(false);
    expect(listedPlaces(said([place("computer"), place("cloud", { off: true }), place("s1a2b3c4d")])).map((entry) => entry.key)).toEqual(["computer", "s1a2b3c4d"]);
  });

  it("need no My Cloud: a server of the person's own is a second place", () => {
    expect(placesListed(said([place("computer"), place("s1a2b3c4d")], { available: false, on: false }))).toBe(true);
  });

  it("are named in the page's words, or the person's own for a server", () => {
    expect([place("computer"), place("cloud"), place("s1a2b3c4d")].map(placeName)).toEqual(["This computer", "My Cloud", "Mac mini"]);
  });
});

describe("how a place is doing", () => {
  const NOW = 10 * 3_600_000;
  const health = (state: OwnPlace["state"], over: Partial<OwnPlace> = {}) => placeHealth(place("s1a2b3c4d", { state, ...over }), NOW);

  it("says nothing while it answers", () => {
    expect(health("ready")).toEqual({ dot: "on", dim: false, line: null, act: null });
  });

  it("calls a sleeping or waking Cloud by its ordinary day, never dimmed", () => {
    expect(placeHealth(place("cloud", { state: "asleep" }), NOW)).toEqual({ dot: "off", dim: false, line: "Asleep. Open a bot to wake it.", act: null });
    expect(placeHealth(place("cloud", { state: "waking" }), NOW)).toEqual({ dot: "pulse", dim: false, line: "Waking up…", act: null });
  });

  it("says reconnecting and offline with when it was last seen, its rows dimmed", () => {
    expect(health("reconnecting")).toEqual({ dot: "pulse", dim: true, line: "Reconnecting…", act: null });
    expect(health("offline", { lastSeenAt: NOW - 3 * 3_600_000 })).toEqual({ dot: "off", dim: true, line: "Offline · last seen 3 hours ago", act: null });
    expect(health("offline").line).toBe("Offline");
  });

  it("says what to do when signed out or outdated", () => {
    expect(health("signed-out")).toEqual({ dot: "off", dim: true, line: "Signed out. Open Mac mini to sign in again.", act: "open" });
    expect(placeHealth(place("cloud", { state: "signed-out" }), NOW)).toMatchObject({ line: "Open My Cloud once to sign in.", act: "open" });
    expect(health("outdated")).toEqual({ dot: "off", dim: true, line: "Needs an update to show its bots here. Open Devices to update Mac mini.", act: "devices" });
  });
});

describe("the pill's choice", () => {
  it("is kept for this window, and read back after a reload", () => {
    setPlaceFilter("s1a2b3c4d");
    expect(sessionStorage.getItem("omb.sidebar.place")).toBe("s1a2b3c4d");
    resetPlaceListForTest();
    expect(sessionStorage.getItem("omb.sidebar.place")).toBe("s1a2b3c4d");
    setPlaceFilter(null);
    expect(sessionStorage.getItem("omb.sidebar.place")).toBeNull();
  });
});

describe("one place's group", () => {
  const bot = (id: string, section?: string, chief = false) => ({ id, section, chief });
  it("is laid out as its own page lays it: its MausBot, its bots, then its departments in its order", () => {
    const laid = layPlaceGroup([bot("forge", "Studio"), bot("scout"), bot("mausbot", undefined, true), bot("ledger", "Finance"), bot("render", "Studio"), bot("odd", "Lab")], ["Finance", "Studio", "Empty"], (entry) => entry.chief);
    expect(laid.loose.map((entry) => entry.id)).toEqual(["mausbot", "scout"]);
    expect(laid.departments.map((department) => [department.name, department.bots.map((entry) => entry.id)])).toEqual([["Finance", ["ledger"]], ["Studio", ["forge", "render"]], ["Lab", ["odd"]]]);
  });
});
