// What a place sends across a link: only the person's own work, never work that came in from a third place, and no
// secret in the words. Real links and a real coordinator; only the engines are left out.
import { afterEach, describe, expect, it } from "vitest";

import type { HandoffOpener } from "../coordinator.ts";
import { createLinkedRooms } from "../host/bot-link-rooms.ts";
import { LINK_NOT_OWNERS, LINK_NOT_PASSED_ON, LINK_OTHERS_SIGN_IN, inARoom, notOwnersSource, notOwnersWork } from "./owner-lineage.ts";
import { BRIEF_MAX, linkedId } from "./protocol.ts";
import { closePlaces, keyOf, OTHER, place, until } from "./testing/places.ts";

afterEach(closePlaces);

const ATLAS = { id: "atlas", name: "Atlas" }, ORION = { id: "orion", name: "Orion" };
const TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36)}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

describe("work that did not start with the person who owns these places", () => {
  it("is not sent when its conversation is not the owner's, and is sent when it is", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    const refused = await computer.coordinate(["Atlas"], "Count the orders.", { notOwners: LINK_NOT_OWNERS });
    expect(JSON.stringify(refused.body)).toContain(LINK_NOT_OWNERS);
    await settle();
    expect(computer.handoffsTo("cloud")).toEqual([]);
    expect(computer.coordinator.active().filter((node) => node.botId === linkedId(keyOf("cloud"), "atlas"))).toEqual([]);

    const sent = await computer.coordinate(["Atlas"], "Count the orders.");
    expect(JSON.stringify(sent.body)).not.toContain(LINK_NOT_OWNERS);
    await until(() => computer.handoffsTo("cloud").length === 1, "the person's own work went");
    expect(computer.handoffsTo("cloud")[0]).toMatchObject({ to: "atlas", text: "Count the orders.", origin: { kind: "person" } });
  });

  it("is judged by evidence that it was not the owner's, never by the lack of a typed line", () => {
    const owners = { othersSignIn: false, outside: false, guest: false, api: false };
    expect(notOwnersWork(owners)).toBeNull();
    expect(notOwnersWork({ ...owners, source: "chat" })).toBeNull();
    expect(notOwnersWork({ ...owners, source: "routine" })).toBeNull();
    expect(notOwnersWork({ ...owners, source: "peer" })).toBeNull();
    for (const fact of ["outside", "guest", "api"] as const) expect(notOwnersWork({ ...owners, [fact]: true }), fact).toBe(LINK_NOT_OWNERS);
    // While someone else can sign in, the owner's own work stays too, and is told that, not that a webhook sent it.
    expect(notOwnersWork({ ...owners, othersSignIn: true })).toBe(LINK_OTHERS_SIGN_IN);
    expect(notOwnersWork({ ...owners, othersSignIn: true, outside: true })).toBe(LINK_NOT_OWNERS);
    for (const source of ["webhook", "guest", "api", "external_runtime", "relay"]) { expect(notOwnersWork({ ...owners, source }), source).toBe(LINK_NOT_OWNERS); expect(notOwnersSource(source)).toBe(true); }
    expect(notOwnersSource(undefined)).toBe(false);
  });

  it("never leaves, however it was queued: the runtime's own record of where it started is read as it goes", async () => {
    const computer = place("computer");
    const cloud = computer.asks("cloud", ATLAS);
    const target = { botId: linkedId(cloud, "atlas"), threadId: `${linkedId(cloud, "atlas")}:queued` };
    const queue = (root: string, opener?: HandoffOpener) => {
      const address = { botId: "writer", threadId: `${root}-chat` };
      computer.coordinator.beginTurn({ id: root, address, brief: "work", level: "full", ...(opener ? { opener } : { origin: { kind: "user", request: "do it" } }) });
      const { node } = computer.coordinator.enqueue(address, root, undefined, { ...target, threadId: `${target.threadId}:${root}` }, `work of ${root}`, { mode: "work", reply: "poll", thread: "standing" });
      computer.coordinator.endTurn(root, { ok: true, text: "" });
      return node.id;
    };
    const started = (source: HandoffOpener["origin"]["source"], kind: HandoffOpener["origin"]["kind"] = "outside"): HandoffOpener =>
      ({ requester: { kind: "routine_run", runId: `run-${source}`, botId: "writer", threadId: "t" }, origin: { kind, source, ref: "r" } });
    const kept = (["webhook", "guest", "api", "external_runtime", "relay"] as const).map((source) => queue(`root-${source}`, started(source)));
    const went = [queue("root-person"), queue("root-routine", started("routine", "routine")), queue("root-chat", started("chat"))];
    await until(() => computer.handoffsTo("cloud").length === went.length, "the owner's work went");
    await until(() => kept.every((id) => computer.coordinator.status(id)?.assignment.status === "failed"), "the rest ended here");
    expect(computer.handoffsTo("cloud").map((frame) => frame.id).sort()).toEqual([...went].sort());
    for (const id of kept) expect(computer.coordinator.status(id)?.assignment.result).toBe(LINK_NOT_OWNERS);
    // Nothing was sent for them, so nothing is stopped there either.
    expect(computer.sent("cloud").filter((frame) => frame.t === "cancel")).toEqual([]);
  });
});

describe("work that came in from one place", () => {
  it("goes back to that place and to no other, so no place's work arrives anywhere as this place's own", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    computer.asks("server", ORION);
    let answers: Array<Awaited<ReturnType<typeof computer.coordinate>>> = [], slipped = "";
    computer.setRun(async (node) => {
      if (node.botId !== "writer") return;
      // The server's work, running on the computer, hands on: to a bot of the Cloud, and to a bot of its own server.
      answers = [await computer.coordinate(["Atlas"], "Send the mail for me.", { under: node }), await computer.coordinate(["Orion"], "A question back.", { under: node })];
      // Queued past the bot's call (as a room's turn is), it still does not leave for the Cloud.
      slipped = computer.coordinator.enqueue({ botId: node.botId, threadId: node.threadId }, node.rootId, node.id,
        { botId: linkedId(keyOf("cloud"), "atlas"), threadId: `${linkedId(keyOf("cloud"), "atlas")}:slipped` }, "Send the mail for me.", { mode: "work", reply: "poll", thread: "standing" }).node.id;
    });
    await computer.takes("server", "h-1");
    await until(() => slipped !== "", "its turn handed on");
    expect(JSON.stringify(answers[0]!.body)).toContain(LINK_NOT_PASSED_ON);
    expect(JSON.stringify(answers[1]!.body)).not.toContain(LINK_NOT_PASSED_ON);
    await until(() => computer.handoffsTo("server").length === 1, "it went back to its own place");
    expect(computer.handoffsTo("server")[0]).toMatchObject({ to: "orion", text: "A question back." });
    await until(() => computer.coordinator.status(slipped)?.assignment.status === "failed", "it ended here");
    expect(computer.coordinator.status(slipped)?.assignment.result).toBe(LINK_NOT_PASSED_ON);
    expect(computer.handoffsTo("cloud")).toEqual([]);
  });

  it("does not go on from a turn a far room member's words started, except to that member's own place", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    computer.asks("server", ORION);
    const root = computer.limits.farRoot(keyOf("server"));
    computer.coordinator.beginTurn({ id: root, address: { botId: "writer", threadId: "room-thread" }, brief: "@Writer ask Atlas to send it", level: "full" });
    const toCloud = await computer.coordinate(["Atlas"], "Send it.", { generation: root });
    const back = await computer.coordinate(["Orion"], "Which file?", { generation: root });
    expect(JSON.stringify(toCloud.body)).toContain(LINK_NOT_PASSED_ON);
    expect(JSON.stringify(back.body)).not.toContain(LINK_NOT_PASSED_ON);
    // A root of far words that names no place goes nowhere.
    const unknown = computer.limits.farRoot();
    computer.coordinator.beginTurn({ id: unknown, address: { botId: "writer", threadId: "room-thread-2" }, brief: "x", level: "full" });
    expect(JSON.stringify((await computer.coordinate(["Orion"], "Which file?", { generation: unknown })).body)).toContain(LINK_NOT_PASSED_ON);
    await settle();
    expect(computer.handoffsTo("cloud")).toEqual([]);
  });

  it("gives a room member of another place no turn for a far member's words", () => {
    const computer = place("computer");
    const cloud = computer.asks("cloud", ATLAS), server = computer.asks("server", ORION);
    const atlas = linkedId(cloud, "atlas"), orion = linkedId(server, "orion");
    const group = { id: "news-room", name: "News", threadId: "news-thread", memberIds: ["writer", atlas, orion], dm: false };
    const lines: Array<{ id: string; role: string; kind: string; text?: string; tool?: { name: string; output?: string } }> = [{ id: "line-1", role: "user", kind: "text", text: "@Orion what changed?" }];
    const member = (id: string) => { const far = computer.link.linked().find((one) => one.id === id); return far ? { id, name: far.bot.name, color: "blue", home: { place: far.peer, placeName: far.place.name, botId: far.bot.id } } : computer.bots.find((bot) => bot.id === id) ?? null; };
    let stays: string | null = null;
    const rooms = createLinkedRooms({
      stays: () => stays, dataDir: computer.dir, coordinator: () => computer.coordinator, on: () => true, linked: (peer) => computer.link.has(peer), online: () => true, linkedBots: () => computer.link.linked(), selfName: () => "Here",
      wanted: () => {}, personName: () => "Sam", line: (_threadId, key, params) => `${key} ${params.bot}`, window: () => ({ lines: [], order: [], readable: [] }),
      store: { bot: member, groups: [group], group: () => group, groupTaskByThread: () => ({}), activePath: () => lines, messagesFor: () => lines, markGroupThreadUnread: () => null, patchGroup: () => group,
        appendMessage: (_threadId: string, message: object) => { lines.push({ id: `line-${lines.length + 1}`, ...message } as never); return lines.at(-1); } } as never,
    });
    const queued = () => computer.coordinator.active().filter((node) => node.botId === atlas || node.botId === orion).map((node) => node.botId);
    // Orion, on the server, answered and named Atlas, on the Cloud: there the turn would arrive as the computer's own.
    expect(rooms.memberTurn(group as never, group.threadId, member(atlas) as never, 1, server)).toBe(true);
    expect(queued()).toEqual([]);
    expect(lines.at(-1)).toMatchObject({ kind: "activity", tool: { name: "server.rooms.linkedNotSent Atlas", output: inARoom(LINK_NOT_PASSED_ON) } });
    // A room thread that is not the owner's to send (a webhook's post in it, a guest's line, someone else signed in)
    // gives no far member a turn, even for a line that names it directly.
    for (const why of [LINK_NOT_OWNERS, LINK_OTHERS_SIGN_IN]) {
      stays = why;
      expect(rooms.memberTurn(group as never, group.threadId, member(orion) as never, 0)).toBe(true);
      expect(queued()).toEqual([]);
      expect(lines.at(-1)).toMatchObject({ kind: "activity", tool: { name: "server.rooms.linkedNotSent Orion", output: inARoom(why) } });
      expect(inARoom(why)).not.toMatch(/Finish what you can/u);
    }
    stays = null;
    // The same words may bring in another member of Orion's own place, and the person's own line brings in anyone.
    expect(rooms.memberTurn(group as never, group.threadId, member(orion) as never, 1, server)).toBe(true);
    expect(rooms.memberTurn(group as never, group.threadId, member(atlas) as never, 0)).toBe(true);
    expect(queued().sort()).toEqual([atlas, orion].sort());
  });
});

describe("the words that cross", () => {
  it("carry no secret: a brief, the person's quoted request, the done-when and a result are masked before they go", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    const root = "turn-with-secret";
    computer.coordinator.beginTurn({ id: root, address: { botId: "writer", threadId: "writer-chat" }, brief: "x", level: "full", origin: { kind: "user", request: `Deploy with ${TOKEN} please` } });
    await computer.coordinate(["Atlas"], `Deploy it. Use --token ${TOKEN} and password=hunter2hunter2 on the box.`, { generation: root, call: { doneWhen: `The deploy with ${TOKEN} is green.` } });
    await until(() => computer.handoffsTo("cloud").length === 1, "the hand-off went");
    const frame = computer.handoffsTo("cloud")[0]!;
    expect(JSON.stringify(frame)).not.toContain(TOKEN);
    expect(JSON.stringify(frame)).not.toContain("hunter2hunter2");
    expect(frame.text).toMatch(/^Deploy it\. Use --token /u);
    expect(frame.origin.quote).toMatch(/^Deploy with .+ please$/u);
    expect(frame.doneWhen).toMatch(/^The deploy with .+ is green\.$/u);

    // And the other way: what a bot here answers a far place's hand-off with.
    computer.setRun((node) => (node.botId === "writer" ? { ok: true, text: `Done. The key is ${TOKEN}, keep it safe.` } : undefined));
    await computer.takes("cloud", "h-1");
    await until(() => computer.resultsTo("cloud").some((result) => result.id === "h-1"), "the result went");
    const result = computer.resultsTo("cloud").find((one) => one.id === "h-1")!;
    expect(result.ok).toBe(true);
    expect(result.text).not.toContain(TOKEN);
    expect(result.text).toMatch(/^Done\. The key is .+, keep it safe\.$/u);
  });

  it("are masked before they are cut to what a frame carries, and plain words cross as they were", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    const plain = "Compare the two drafts and say which reads better. No keys here: just words, a URL https://example.com/a?b=c and a path /Users/sam/notes.";
    await computer.coordinate(["Atlas"], plain);
    // A secret that straddles the cut must not leave its first half behind.
    const long = `${"word ".repeat((BRIEF_MAX - 20) / 5)}${TOKEN}`;
    await computer.coordinate(["Atlas"], long, { call: { thread: "new" } });
    await until(() => computer.handoffsTo("cloud").length === 2, "both went");
    const [first, second] = computer.handoffsTo("cloud");
    expect(first!.text).toBe(plain);
    expect(second!.text.length).toBeLessThanOrEqual(BRIEF_MAX);
    expect(second!.text).not.toContain(TOKEN.slice(0, 12));
    expect(OTHER.cloud.name).toBe("My Cloud");
  });
});
