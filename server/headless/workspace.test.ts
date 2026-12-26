import { describe, expect, it } from "vitest";

import type { HeadlessClient } from "./client.ts";
import { botState, roster } from "./roster.ts";
import { Workspace } from "./workspace.ts";

type Rec = Record<string, any>;

const bot = (id: string, extra: Rec = {}): Rec => ({ id, name: id, threadId: `${id}-1`, tasks: [{ threadId: `${id}-1`, title: "Main" }], ...extra });

function client(answers: Record<string, unknown>, raw: () => Promise<Response> = async () => new Response(null, { status: 503 })): HeadlessClient {
  return { baseUrl: "http://127.0.0.1:1", explicit: true, identity: { kind: "none" }, tool: async () => ({}), raw,
    json: async <T>(path: string) => { if (!(path in answers)) throw new Error(path); return structuredClone(answers[path]) as T; } };
}

describe("the bots in the sidebar's order", () => {
  it("leads with the Chief and those in no team, then each team with its Chief and the busy ones first", () => {
    const groups = roster({
      sections: ["Growth", "Empty", "Product"],
      bots: [bot("juno", { section: "Growth" }), bot("nib"), bot("scout", { section: "Growth", busy: true }), bot("lead", { section: "Growth", chiefOfStaff: true }), bot("maus", { chiefOfStaff: true }),
        bot("gone", { hidden: true }), bot("atlas", { section: "Product" })],
      groups: [{ id: "launch", name: "Launch", section: "Growth" }, { id: "all", name: "All" }, { id: "dm", dm: true }],
    });
    expect(groups.map((group) => [group.title, group.bots.map((one) => one.id), group.rooms.map((one) => one.id)])).toEqual([
      [null, ["maus", "nib"], []], ["Growth", ["lead", "scout", "juno"], ["launch"]], ["Product", ["atlas"], []], ["Group chats", [], ["all"]]]);
  });

  it("lists the pinned bots first when asked, out of their team", () => {
    const bots = [bot("juno", { section: "Growth", pinned: true }), bot("scout", { section: "Growth" }), bot("nib")];
    expect(roster({ bots }, { pins: true }).map((group) => group.bots.map((one) => one.id))).toEqual([["juno", "nib"], ["scout"]]);
  });

  it("names one state for each bot, a pause before anything else", () => {
    const state = (extra: Rec, held: string[] = []) => botState(bot("b", extra), new Set(held));
    expect([state({}), state({ busy: true }), state({ busy: true, activity: "waiting-on-you" }), state({ waitingForTeammates: true }), state({ activity: "dead" }), state({ busy: true }, ["b"])])
      .toEqual(["idle", "working", "waiting on you", "waiting on teammates", "failed", "paused"]);
  });
});

describe("the workspace kept by its frames", () => {
  const read = async (raw?: () => Promise<Response>) => {
    const work = new Workspace(client({ "/api/bots?messages=0": { cursor: "s:4", bots: [bot("scout"), bot("mochi")], groups: [{ id: "launch", name: "Launch", threadId: "r1" }], sections: ["Growth"] }, "/api/paused": { heldBots: ["mochi"] } }, raw));
    expect(await work.read()).toBe("s:4");
    return work;
  };

  it("takes only the conversation that changed from a partial frame, and keeps the others", async () => {
    const work = await read();
    work.note({ kind: "bot", tasksPartial: true, bot: { ...bot("scout"), busy: true, tasks: [{ threadId: "new", title: "Prices", busy: true }] } });
    expect(work.bot("scout")).toMatchObject({ busy: true, tasks: [{ threadId: "new" }, { threadId: "scout-1" }] });
    work.note({ kind: "bot", bot: bot("scout") });
    expect(work.bot("scout")!.tasks).toHaveLength(1);
    expect(work.owner("scout-1").bot!.id).toBe("scout");
    expect(work.owner("r1").room!.id).toBe("launch");
  });

  it("adds, orders and drops bots and rooms, and knows who is paused", async () => {
    const work = await read();
    work.note({ kind: "bot", bot: bot("juno") });
    work.note({ kind: "bots.order", botIds: ["juno", "mochi", "scout"] });
    work.note({ kind: "bot.deleted", botId: "mochi" });
    work.note({ kind: "group.deleted", groupId: "launch" });
    expect(work.bots.map((one) => one.id)).toEqual(["juno", "scout"]);
    expect(work.rooms).toEqual([]);
    expect([...work.held!]).toEqual(["mochi"]);
    work.note({ kind: "config", heldBots: [] });
    expect(work.held!.size).toBe(0);
  });

  it("reads everything again when the server could not go on from the last frame", async () => {
    let reads = 0;
    const frames = [`data: ${JSON.stringify({ kind: "hello", resumed: false })}\n\n`, `id: s:9\ndata: ${JSON.stringify({ kind: "bot", bot: bot("juno") })}\n\n`].join("");
    const one = client({ "/api/paused": { heldBots: [] } }, async () => new Response(frames, { headers: { "content-type": "text/event-stream" } }));
    const work = new Workspace({ ...one, json: async <T>(path: string) => (path === "/api/bots?messages=0" ? { bots: [bot(`read-${++reads}`)] } as T : one.json<T>(path)) });
    const ended = new AbortController();
    const seen: string[] = [];
    for await (const frame of work.frames(ended.signal)) {
      seen.push(frame.kind);
      if (frame.kind === "bot") ended.abort();
    }
    expect(seen).toEqual(["hello", "bot"]);
    expect(work.bots.map((one) => one.id)).toEqual(["read-2", "juno"]);
  });
});
