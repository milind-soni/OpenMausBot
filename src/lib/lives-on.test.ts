import { describe, expect, it } from "vitest";
import type { ServerStatus } from "../../electron/server-status.mjs";
import { botMoves, homeOf, livingPlaces, MAKES_NEW_BOTS_SINCE, olderThan, unreachable, type LivingPlace } from "./lives-on";
import type { PlacesTogetherState } from "./places-together";
import type { SavedServer } from "./saved-servers";

const LOCAL: SavedServer = { id: "local", kind: "local", name: "This computer" };
const CLOUD: SavedServer = { id: "my-cloud", kind: "remote", name: "My Cloud", origin: "https://sam.cloud.example", home: true };
const MINI: SavedServer = { id: "mini", kind: "remote", name: "Mac mini", origin: "https://mini.example" };
const TEAM: SavedServer = { id: "team", kind: "remote", name: "Design Studio", origin: "https://team.example", team: { id: "t1" } } as SavedServer;
const OTHER_CLOUD: SavedServer = { id: "c2", kind: "remote", name: "Cloud 2", origin: "https://c2.example", cloud: { id: "c2", role: "owner" } };
const status = (state: ServerStatus["state"], over: Partial<ServerStatus> = {}): ServerStatus => ({ id: "mini", state, since: 1_000, version: "0.1.193", behind: false, install: null, ...over });
const together = (over: Partial<NonNullable<PlacesTogetherState["other"]>> = {}, here: "computer" | "cloud" = "computer"): PlacesTogetherState =>
  ({ v: 1, available: true, on: true, here, other: { home: here === "computer" ? "cloud" : "computer", state: "ready", bots: [], newBot: true, ...over } });
const off: PlacesTogetherState = { v: 1, available: true, on: false, here: "computer", other: null };
const keys = (places: LivingPlace[]) => places.map((place) => place.key);

describe("livingPlaces", () => {
  it("lists This computer first, then My Cloud, then each server saved by hand; never a team's or another Cloud", () => {
    const places = livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, TEAM, CLOUD, OTHER_CLOUD, MINI], status: [status("connected")], together: off });
    expect(keys(places)).toEqual(["computer", "cloud", "mini"]);
    expect(places.map((place) => place.kind)).toEqual(["this-computer", "my-cloud", "own-server"]);
    expect(places[0]).toMatchObject({ here: true, make: { by: "here" } });
    expect(places[2]).toMatchObject({ name: "Mac mini", make: { by: "open", id: "mini" } });
  });

  it("is one place, and nothing to choose, for someone with only this computer", () => {
    expect(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL], together: null })).toHaveLength(1);
    expect(livingPlaces({ page: { kind: "computer" }, saved: null, together: null })).toHaveLength(1);
  });

  it("leaves out a My Cloud main no longer says this account has, though its saved entry stays", () => {
    expect(keys(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: { ...off, available: false } }))).toEqual(["computer"]);
    expect(keys(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: null }))).toEqual(["computer"]);
  });

  it("knows nothing on another place's page", () => {
    expect(livingPlaces({ page: null, saved: [LOCAL, CLOUD, MINI], together: together() })).toEqual([]);
  });

  it("keeps a workspace's own name for this computer", () => {
    expect(livingPlaces({ page: { kind: "computer", name: " Work " }, saved: [LOCAL], together: null })[0]!.name).toBe("Work");
  });

  it("makes My Cloud's bot through the two places together while that is on, else by opening it", () => {
    expect(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: together() })[1]!.make).toEqual({ by: "together" });
    expect(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: off })[1]!.make).toEqual({ by: "open", id: "my-cloud" });
  });

  it("says why My Cloud can't take one now: out of reach, or a page that wouldn't hear it", () => {
    expect(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: together({ state: "offline" }) })[1]).toMatchObject({ make: null, block: "offline" });
    expect(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: together({ newBot: false }) })[1]).toMatchObject({ make: null, block: "old" });
    expect(livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: together({ state: "asleep" }) })[1]!.make).toEqual({ by: "together" });
  });

  it("dims a server with its state, as Settings → Servers checks it", () => {
    const of = (row: ServerStatus | undefined) => livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, MINI], status: row ? [row] : [], together: null })[1]!;
    expect(of(undefined)).toMatchObject({ make: null, block: "checking" });
    expect(of(status("cantReach", { since: 42 }))).toMatchObject({ make: null, block: "cantReach", since: 42 });
    expect(of(status("reconnecting"))).toMatchObject({ make: null, block: "reconnecting" });
    expect(of(status("signedOut"))).toMatchObject({ make: null, block: "signedOut" });
    expect(of(status("connected", { version: "0.1.150" }))).toMatchObject({ make: null, block: "old" });
    expect(of(status("connected", { version: null }))).toMatchObject({ make: { by: "open", id: "mini" } });
  });

  it("on My Cloud's own page knows only the other of the two places together", () => {
    expect(keys(livingPlaces({ page: { kind: "cloud" }, saved: null, together: together({}, "cloud") }))).toEqual(["cloud", "computer"]);
    expect(livingPlaces({ page: { kind: "cloud" }, saved: null, together: together({}, "cloud") })[1]!.make).toEqual({ by: "together" });
    expect(livingPlaces({ page: { kind: "cloud" }, saved: null, together: { ...off, here: "cloud" } })).toHaveLength(1);
  });
});

describe("olderThan", () => {
  it("compares releases by their numbers", () => {
    expect(olderThan("0.1.150", MAKES_NEW_BOTS_SINCE)).toBe(true);
    expect(olderThan("0.1.165", MAKES_NEW_BOTS_SINCE)).toBe(false);
    expect(olderThan("v0.2.0", MAKES_NEW_BOTS_SINCE)).toBe(false);
    expect(olderThan("dev", MAKES_NEW_BOTS_SINCE)).toBe(false);
    expect(olderThan(null, MAKES_NEW_BOTS_SINCE)).toBe(false);
  });
});

describe("botMoves", () => {
  const places = livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD, MINI], status: [status("connected")], together: off });
  it("offers Move to My Cloud while main says this bot can move, and Make … my home for each server main offers it for", () => {
    expect(botMoves({ places, toCloud: true, offers: ["mini"] }).map((move) => move.kind)).toEqual(["to-cloud", "home"]);
    expect(botMoves({ places, toCloud: false, offers: [] })).toEqual([]);
    expect(botMoves({ places, toCloud: false, offers: ["mini"] })).toEqual([{ kind: "home", place: places[2] }]);
  });
  it("offers nothing on My Cloud's page: no one bot moves back to this computer", () => {
    const cloud = livingPlaces({ page: { kind: "cloud" }, saved: null, together: together({}, "cloud") });
    expect(botMoves({ places: cloud, toCloud: true, offers: ["mini"] })).toEqual([]);
  });
  it("offers nothing with one place", () => {
    expect(botMoves({ places: places.slice(0, 1), toCloud: true, offers: [] })).toEqual([]);
  });
  it("keeps a server out of reach in the list, unusable", () => {
    const away = livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, MINI], status: [status("cantReach")], together: null });
    const [move] = botMoves({ places: away, toCloud: false, offers: ["mini"] });
    expect(move?.kind === "home" && unreachable(move.place)).toBe(true);
    const old = livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, MINI], status: [status("connected", { version: "0.1.150" })], together: null });
    expect(unreachable(old[1]!)).toBe(false);
  });
});

describe("homeOf", () => {
  const places = livingPlaces({ page: { kind: "computer" }, saved: [LOCAL, CLOUD], together: off });
  it("is this page's place, or My Cloud once the bot moved there", () => {
    expect(homeOf({}, places, "my-cloud")?.key).toBe("computer");
    expect(homeOf({ movedTo: { state: "moving", team: { id: "my-cloud" } } }, places, "my-cloud")?.key).toBe("computer");
    expect(homeOf({ movedTo: { state: "moved", team: { id: "my-cloud" } } }, places, "my-cloud")?.key).toBe("cloud");
  });
});
