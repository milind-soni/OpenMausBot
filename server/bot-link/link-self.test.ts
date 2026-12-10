// A link's record read by a place it does not describe: a copy of another place's folder (a Cloud's backup restored on
// the computer it links) brings that place's record, which names this very place as another one.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { createBotLink, type BotLink } from "./link.ts";
import { readState } from "./link-state.ts";
import { peerKey } from "./protocol.ts";

const MAC = "11111111-1111-4111-8111-111111111111", CLOUD = "22222222-2222-4222-8222-222222222222", OTHER = "33333333-3333-4333-8333-333333333333";
const mac = { id: MAC, name: "mac.local" }, cloud = { id: CLOUD, name: "My Cloud" }, other = { id: OTHER, name: "Studio" };
const peer = (place: { id: string; name: string }, bot: string) => ({ place, bots: [{ id: bot, name: bot }], seenAt: 1 });
/** My Cloud's own record: it answers, and the computer that asks it is the Mac. */
const cloudRecord = { v: 2, role: "acceptor", self: cloud, peers: { [peerKey(MAC)]: { ...peer(mac, "Writer"), sessionId: "s1" } }, threads: {}, work: {} };
/** The Mac's own record: it asks My Cloud. */
const macRecord = { v: 2, role: "dialer", self: mac, origin: "https://cloud.example", token: "t".repeat(20), peers: { [peerKey(CLOUD)]: peer(cloud, "Analyst") }, threads: {}, work: {} };

const dirs: string[] = [], links: BotLink[] = [];
afterEach(() => { for (const link of links.splice(0)) link.close(); for (const dir of dirs.splice(0)) removeTempDir(dir); });

/** A server over a folder holding `record`, as `environmentId`. */
function open(record: unknown, environmentId?: string) {
  const dir = mkdtempSync(join(tmpdir(), "link-self-"));
  dirs.push(dir);
  const text = JSON.stringify(record), lines: string[] = [];
  writeFileSync(join(dir, "bot-link.json"), text);
  const link = createBotLink({ dataDir: dir, ...(environmentId ? { environmentId } : {}), coordinator: () => { throw new Error("not run"); }, bots: () => [], bot: () => undefined, level: () => "full",
    openThread: () => undefined, hasThread: () => false, personName: () => undefined, sentRow: () => {}, resultRow: () => {}, kick: () => {}, log: (line) => lines.push(line) });
  links.push(link);
  return { link, lines, kept: () => readFileSync(join(dir, "bot-link.json"), "utf8") === text };
}

describe("a link's record that is not this place's own", () => {
  it("a Cloud's record restored on the Mac it links is not used: the Mac's bots are not told the Mac is another place", () => {
    const { link, lines, kept } = open(cloudRecord, MAC);
    expect(link.on()).toBe(false);
    expect(link.agents()).toEqual([]);
    expect(link.reachableElsewhere()).toBe("");
    expect(kept(), "the file is left as it is").toBe(true);
    expect(lines.join("\n")).toMatch(/names this place as another/);
  });

  it("a Cloud's record that links this computer and another is not used here either: this computer never answers as the Cloud", () => {
    const record = { ...cloudRecord, peers: { ...cloudRecord.peers, [peerKey(OTHER)]: { ...peer(other, "Builder"), sessionId: "s2" } } };
    expect(readState(record, MAC)).toBeNull();
    const { link, kept } = open(record, MAC);
    expect(link.on()).toBe(false);
    expect(link.agents()).toEqual([]);
    expect(kept()).toBe(true);
    expect(open(record, CLOUD).link.agents().map((one) => one.name).sort()).toEqual(["Builder", "Writer"]);
  });

  it("the same record on the Cloud that wrote it is its link still", () => {
    const { link, lines } = open(cloudRecord, CLOUD);
    expect(link.on()).toBe(true);
    expect(link.roleOf(peerKey(MAC))).toBe("acceptor");
    expect(link.agents().map((one) => one.name)).toEqual(["Writer"]);
    expect(lines).toEqual([]);
  });

  it("a Mac's record restored on its Cloud is not used there, and the Mac reads its own", () => {
    expect(open(macRecord, CLOUD).link.on()).toBe(false);
    const own = open(macRecord, MAC).link;
    expect(own.on()).toBe(true);
    expect(own.targetOf(peerKey(CLOUD))).toMatchObject({ origin: "https://cloud.example" });
  });

  it("a linked place that is this place itself is left out with its work, and the other links stay", () => {
    const record = { ...cloudRecord, peers: { ...cloudRecord.peers, [peerKey(CLOUD)]: peer(cloud, "Echo"), [peerKey(OTHER)]: peer(other, "Builder") },
      threads: { [`${peerKey(CLOUD)}:t1`]: { threadId: "a", at: 1 }, [`${peerKey(OTHER)}:t2`]: { threadId: "b", at: 1 } },
      work: { w1: { peer: peerKey(CLOUD), root: "r", from: "x", at: 1 }, w2: { peer: peerKey(OTHER), root: "r", from: "y", at: 1 } } };
    const state = readState(record, CLOUD)!;
    expect(Object.keys(state.peers).sort()).toEqual([peerKey(MAC), peerKey(OTHER)].sort());
    expect(Object.keys(state.work)).toEqual(["w2"]);
    expect(Object.keys(state.threads)).toEqual([`${peerKey(OTHER)}:t2`]);
    const { link, kept } = open(record, CLOUD);
    expect(link.agents().map((one) => one.name).sort()).toEqual(["Builder", "Writer"]);
    expect(kept()).toBe(true);
  });

  it("a thread record named by a key without its thread part goes with its place", () => {
    const record = { ...cloudRecord, peers: { ...cloudRecord.peers, [peerKey(CLOUD)]: peer(cloud, "Echo") }, threads: { [peerKey(CLOUD)]: { threadId: "a", at: 1 }, [`${peerKey(MAC)}:t1`]: { threadId: "b", at: 1 } } };
    expect(Object.keys(readState(record, CLOUD)!.threads)).toEqual([`${peerKey(MAC)}:t1`]);
  });

  it("a computer that lists itself under its other links keeps the rest", () => {
    const itself = { role: "dialer", kind: "server", origin: "https://self.example", token: "u".repeat(20), environmentId: MAC, place: mac, bots: [{ id: "Echo", name: "Echo" }], seenAt: 1 };
    const record = { ...macRecord, links: { [peerKey(MAC)]: itself, [peerKey(OTHER)]: { ...itself, origin: "https://studio.example", environmentId: OTHER, place: other, bots: [{ id: "Builder", name: "Builder" }] } } };
    const state = readState(record, MAC)!;
    expect(Object.keys(state.peers).sort()).toEqual([peerKey(CLOUD), peerKey(OTHER)].sort());
    expect(state).toMatchObject({ origin: "https://cloud.example" });
    const { link } = open(record, MAC);
    expect(link.dials().map((one) => one.peer).sort()).toEqual([peerKey(CLOUD), peerKey(OTHER)].sort());
    expect(link.agents().map((one) => one.name).sort()).toEqual(["Analyst", "Builder"]);
  });

  it("a first link to this place itself goes with where and as whom it asked, and the other links stay", () => {
    const record = { ...macRecord, account: "acct", sleeps: true, peers: { [peerKey(MAC)]: peer(mac, "Echo") },
      links: { [peerKey(OTHER)]: { role: "dialer", kind: "server", origin: "https://studio.example", token: "u".repeat(20), environmentId: OTHER, place: other, bots: [], seenAt: 1 } } };
    const state = readState(record, MAC)!;
    expect(Object.keys(state.peers)).toEqual([peerKey(OTHER)]);
    for (const field of ["origin", "token", "account", "sleeps"]) expect(state, field).not.toHaveProperty(field);
    const { link } = open(record, MAC);
    expect(link.status()).toMatchObject({ on: true, origin: null });
    expect(link.dials().map((one) => one.peer)).toEqual([peerKey(OTHER)]);
  });

  it("a record whose only linked place is this place itself is no link", () => {
    expect(readState({ ...cloudRecord, self: mac }, MAC)).toBeNull();
    expect(readState({ ...cloudRecord, self: mac })).not.toBeNull();
  });

  it("is read whole where this place's identity is not given", () => {
    expect(open(cloudRecord).link.agents().map((one) => one.name)).toEqual(["Writer"]);
  });
});
