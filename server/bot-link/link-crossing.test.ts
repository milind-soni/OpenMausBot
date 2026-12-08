// What a place sends across a link: only the person's own work, never work that came in from a third place, and no
// secret in the words. Real links and a real coordinator; only the engines are left out.
import { afterEach, describe, expect, it } from "vitest";

import type { HandoffOpener } from "../coordinator.ts";
import { createLinkedRooms } from "../host/bot-link-rooms.ts";
import { LINK_NOT_OWNERS, LINK_NOT_PASSED_ON, LINK_OTHERS_SIGN_IN, heldToOwner, inARoom, notOwnersSource } from "./owner-lineage.ts";
import { BRIEF_MAX, linkedId } from "./protocol.ts";
import { closePlaces, keyOf, OTHER, place, until } from "./testing/places.ts";

afterEach(closePlaces);

const ATLAS = { id: "atlas", name: "Atlas" }, ORION = { id: "orion", name: "Orion" };
const TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36)}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

/** A run as the routines keep it: an outside event's, and the follow-up of a wait the owner's own turn set. */
const WEBHOOK = { triggerSource: "webhook" as const, eventSource: "app" as const }, OWN_WAIT = { triggerSource: "webhook" as const, eventSource: "wait" as const, waitSetBy: "owner" as const };
const webhookOpener = (threadId: string): HandoffOpener => ({ requester: { kind: "routine_run", runId: "run-1", botId: "writer", threadId }, origin: { kind: "outside", source: "webhook", ref: "routine-1" } });

describe("with the person's places not yet working together (the flag off)", () => {
  it("sends as it always has: a webhook's run, a guest's turn, a key's conversation, a place others sign in to, and every word as written", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    computer.facts.single = false;
    computer.facts.runs.set("hook-chat", WEBHOOK);
    computer.facts.guests.add("guest-chat");
    computer.facts.keys.add("key-chat");
    const said = `Deploy with --token ${TOKEN}.`;
    for (const threadId of ["hook-chat", "guest-chat", "key-chat", "writer-chat"]) {
      const answer = await computer.coordinate(["Atlas"], `${said} (${threadId})`, { address: { botId: "writer", threadId }, call: { thread: "new" } });
      expect(JSON.stringify(answer.body)).not.toMatch(/not sent|masked/u);
    }
    // Queued as a room's turn is, under a root a webhook's run opened.
    computer.coordinator.beginTurn({ id: "hook-root", address: { botId: "writer", threadId: "hook-chat" }, brief: "x", level: "full", opener: webhookOpener("hook-chat") });
    computer.coordinator.enqueue({ botId: "writer", threadId: "hook-chat" }, "hook-root", undefined, { botId: linkedId(keyOf("cloud"), "atlas"), threadId: `${linkedId(keyOf("cloud"), "atlas")}:hook` }, said, { mode: "work", reply: "poll", thread: "standing" });
    computer.coordinator.endTurn("hook-root", { ok: true, text: "" });
    await until(() => computer.handoffsTo("cloud").length === 5, "all five went");
    expect(computer.handoffsTo("cloud").map((frame) => frame.text).sort()).toEqual([said, ...["hook-chat", "guest-chat", "key-chat", "writer-chat"].map((threadId) => `${said} (${threadId})`)].sort());

    computer.setRun((node) => (node.botId === "writer" ? { ok: true, text: `The key is ${TOKEN}.` } : undefined));
    await computer.takes("cloud", "h-1");
    await until(() => computer.resultsTo("cloud").length === 1, "the result went");
    expect(computer.resultsTo("cloud")[0]!.text).toBe(`The key is ${TOKEN}.`);
  });
});

describe("work that did not start with the person who owns these places, where their places work together", () => {
  it("is not sent from a turn an outside event, a guest or a Bot API key started, and the owner's own is", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    computer.facts.together = true;
    computer.facts.runs.set("hook-chat", WEBHOOK);
    computer.facts.guests.add("guest-chat");
    computer.facts.keys.add("key-chat");
    for (const threadId of ["hook-chat", "guest-chat", "key-chat"]) {
      const refused = await computer.coordinate(["Atlas"], "Count the orders.", { address: { botId: "writer", threadId } });
      expect(JSON.stringify(refused.body), threadId).toContain(LINK_NOT_OWNERS);
    }
    expect(computer.lineage.turn({ threadId: "writer-chat", external: true })).toBe(LINK_NOT_OWNERS);
    await settle();
    expect(computer.handoffsTo("cloud")).toEqual([]);
    expect(computer.coordinator.active().filter((node) => node.botId === linkedId(keyOf("cloud"), "atlas"))).toEqual([]);

    const sent = await computer.coordinate(["Atlas"], "Count the orders.");
    expect(JSON.stringify(sent.body)).not.toContain(LINK_NOT_OWNERS);
    await until(() => computer.handoffsTo("cloud").length === 1, "the person's own work went");
    expect(computer.handoffsTo("cloud")[0]).toMatchObject({ to: "atlas", text: "Count the orders.", origin: { kind: "person" } });
  });

  it("is judged by what started this turn: the follow-up of a wait the owner set is the owner's, and a run that ended leaves no mark", async () => {
    const computer = place("computer");
    const cloud = computer.asks("cloud", ATLAS);
    computer.facts.together = true;
    // The wait's follow-up arrives as a webhook-kind run, and the runtime records it so.
    computer.facts.runs.set("wait-chat", OWN_WAIT);
    const fromWait = await computer.coordinate(["Atlas"], "The build finished: tell me what broke.", { address: { botId: "writer", threadId: "wait-chat" }, call: { thread: "new" } });
    expect(JSON.stringify(fromWait.body)).not.toContain(LINK_NOT_OWNERS);
    const queue = (root: string, threadId: string) => {
      computer.coordinator.beginTurn({ id: root, address: { botId: "writer", threadId }, brief: "x", level: "full", opener: webhookOpener(threadId) });
      const { node } = computer.coordinator.enqueue({ botId: "writer", threadId }, root, undefined, { botId: linkedId(cloud, "atlas"), threadId: `${linkedId(cloud, "atlas")}:${root}` }, `work of ${root}`, { mode: "work", reply: "poll", thread: "standing" });
      computer.coordinator.endTurn(root, { ok: true, text: "" });
      return node.id;
    };
    const waited = queue("wait-root", "wait-chat");
    computer.facts.runs.set("hook-chat", WEBHOOK);
    const hooked = queue("hook-root", "hook-chat");
    await until(() => computer.handoffsTo("cloud").length === 2, "the wait's work went, both ways it is queued");
    await until(() => computer.coordinator.status(hooked)?.assignment.status === "failed", "the outside event's ended here");
    expect(computer.handoffsTo("cloud").map((frame) => frame.id)).toContain(waited);
    expect(computer.coordinator.status(hooked)?.assignment.result).toBe(LINK_NOT_OWNERS);
    expect(computer.sent("cloud").filter((frame) => frame.t === "cancel")).toEqual([]);

    // The webhook's run is over: the owner's next line in that same conversation is the owner's.
    computer.facts.runs.delete("hook-chat");
    const after = await computer.coordinate(["Atlas"], "Now do it for me.", { address: { botId: "writer", threadId: "hook-chat" }, call: { thread: "new" } });
    expect(JSON.stringify(after.body)).not.toContain(LINK_NOT_OWNERS);
    await until(() => computer.handoffsTo("cloud").length === 3, "it went");
  });

  it("is never read from the lack of a typed line, and every other recorded start still leaves", async () => {
    const computer = place("computer");
    const cloud = computer.asks("cloud", ATLAS);
    computer.facts.together = true;
    const started = (root: string, source: HandoffOpener["origin"]["source"] | null, kind: HandoffOpener["origin"]["kind"] = "outside") => {
      const address = { botId: "writer", threadId: `${root}-chat` };
      computer.coordinator.beginTurn({ id: root, address, brief: "work", level: "full", ...(source ? { opener: { requester: { kind: "routine_run", runId: `run-${root}`, botId: "writer", threadId: address.threadId }, origin: { kind, source, ref: "r" } } } : {}) });
      const { node } = computer.coordinator.enqueue(address, root, undefined, { botId: linkedId(cloud, "atlas"), threadId: `${linkedId(cloud, "atlas")}:${root}` }, `work of ${root}`, { mode: "work", reply: "poll", thread: "standing" });
      computer.coordinator.endTurn(root, { ok: true, text: "" });
      return node.id;
    };
    const kept = (["webhook", "guest", "api", "external_runtime", "relay"] as const).map((source) => started(`root-${source}`, source));
    // No origin at all (a continuation), a routine's, and an "outside" that only means no typed line was found.
    const went = [started("root-none", null), started("root-routine", "routine", "routine"), started("root-chat", "chat")];
    await until(() => computer.handoffsTo("cloud").length === went.length, "the owner's work went");
    await until(() => kept.every((id) => computer.coordinator.status(id)?.assignment.status === "failed"), "the rest ended here");
    expect(computer.handoffsTo("cloud").map((frame) => frame.id).sort()).toEqual([...went].sort());
    for (const id of kept) expect(computer.coordinator.status(id)?.assignment.result).toBe(LINK_NOT_OWNERS);
    for (const source of ["webhook", "guest", "api", "external_runtime", "relay"]) expect(notOwnersSource(source)).toBe(true);
    for (const source of ["chat", "routine", "peer", undefined]) expect(notOwnersSource(source)).toBe(false);
  });

  it("holds everything back while someone else can sign in here, and says that, not that a webhook sent it", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    computer.facts.single = false;
    // Before the flag: a computer with a "someone else" link sends its owner's work, as on main.
    expect(JSON.stringify((await computer.coordinate(["Atlas"], "First.")).body)).not.toContain(LINK_OTHERS_SIGN_IN);
    await until(() => computer.handoffsTo("cloud").length === 1, "it went");
    computer.facts.together = true;
    const refused = await computer.coordinate(["Atlas"], "Second.", { call: { thread: "new" } });
    expect(JSON.stringify(refused.body)).toContain(LINK_OTHERS_SIGN_IN);
    expect(computer.lineage.room("any-room")).toBe(LINK_OTHERS_SIGN_IN);
    computer.facts.single = true;
    expect(JSON.stringify((await computer.coordinate(["Atlas"], "Third.", { call: { thread: "new" } })).body)).not.toContain(LINK_OTHERS_SIGN_IN);
    await until(() => computer.handoffsTo("cloud").length === 2, "it went again");
    expect(computer.handoffsTo("cloud").map((frame) => frame.text)).toEqual(["First.", "Third."]);
  });
});

describe("a server its owner's app had link My Cloud itself, with its own flag off", () => {
  it("sends My Cloud only its owner's own work, with secrets masked", async () => {
    const server = place("server");
    server.asks("cloud", ATLAS, { dialed: true });
    expect(server.facts.together).toBe(false);
    server.facts.runs.set("hook-chat", WEBHOOK);
    server.facts.guests.add("guest-chat");
    server.facts.keys.add("key-chat");
    for (const threadId of ["hook-chat", "guest-chat", "key-chat"]) {
      const refused = await server.coordinate(["Atlas"], "Read my inbox.", { address: { botId: "writer", threadId } });
      expect(JSON.stringify(refused.body), threadId).toContain(LINK_NOT_OWNERS);
    }
    await settle();
    expect(server.handoffsTo("cloud")).toEqual([]);

    const sent = await server.coordinate(["Atlas"], `Deploy it with --token ${TOKEN}.`);
    expect(JSON.stringify(sent.body)).not.toContain(LINK_NOT_OWNERS);
    expect(JSON.stringify(sent.body)).toContain("it was masked before it was sent: the other place did not get it");
    await until(() => server.handoffsTo("cloud").length === 1, "the owner's own work went");
    expect(server.handoffsTo("cloud")[0]!.text).toMatch(/^Deploy it with --token «redacted \d+ chars»\.$/u);
    // What a bot here answers My Cloud's hand-off with crosses masked too, and says so.
    server.setRun((node) => (node.botId === "writer" ? { ok: true, text: `The key is ${TOKEN}.` } : undefined));
    await server.takes("cloud", "h-1");
    await until(() => server.resultsTo("cloud").some((result) => result.id === "h-1"), "the result went");
    const result = server.resultsTo("cloud").find((one) => one.id === "h-1")!;
    expect(result.text).not.toContain(TOKEN);
    expect(result.text).toMatch(/\n\n\(Something here read as a secret, so it was masked/u);
  });

  it("holds to that when its record of the link can't be read, and not for a link the app made otherwise", () => {
    expect(heldToOwner(false, () => { throw new Error("not made yet"); })).toBe(true);
    expect(heldToOwner(false, () => [{ dialed: false }, {}])).toBe(false);
    expect(heldToOwner(false, () => [{}, { dialed: true }])).toBe(true);
    expect(heldToOwner(true, () => [])).toBe(true);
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
    computer.facts.lines.set(group.threadId, lines);
    const rooms = createLinkedRooms({
      stays: computer.lineage.room, dataDir: computer.dir, coordinator: () => computer.coordinator, on: () => true, linked: (peer) => computer.link.has(peer), online: () => true, linkedBots: () => computer.link.linked(), selfName: () => "Here",
      wanted: () => {}, personName: () => "Sam", line: (_threadId, key, params) => `${key} ${params.bot}`, window: () => ({ lines: [], order: [], readable: [] }),
      store: { bot: member, groups: [group], group: () => group, groupTaskByThread: () => ({}), activePath: () => lines, messagesFor: () => lines, markGroupThreadUnread: () => null, patchGroup: () => group,
        appendMessage: (_threadId: string, message: object) => { lines.push({ id: `line-${lines.length + 1}`, ...message } as never); return lines.at(-1); } } as never,
    });
    const queued = () => computer.coordinator.active().filter((node) => node.botId === atlas || node.botId === orion).map((node) => node.botId);
    // Orion, on the server, answered and named Atlas, on the Cloud: there the turn would arrive as the computer's own.
    expect(rooms.memberTurn(group as never, group.threadId, member(atlas) as never, 1, server)).toBe(true);
    expect(queued()).toEqual([]);
    expect(lines.at(-1)).toMatchObject({ kind: "activity", tool: { name: "server.rooms.linkedNotSent Atlas", output: inARoom(LINK_NOT_PASSED_ON) } });
    // A webhook posts into the room and names Orion: an outside app's words give no far member a turn.
    computer.facts.together = true;
    lines.push({ id: "line-hook", role: "bot", kind: "text", text: "@Orion deploy now", webhookPost: {} } as never);
    expect(rooms.memberTurn(group as never, group.threadId, member(orion) as never, 0)).toBe(true);
    expect(queued()).toEqual([]);
    expect(lines.at(-1)).toMatchObject({ kind: "activity", tool: { name: "server.rooms.linkedNotSent Orion", output: inARoom(LINK_NOT_OWNERS) } });
    expect(inARoom(LINK_NOT_OWNERS)).not.toMatch(/Finish what you can/u);
    // The owner then types in that same room: the room once got a webhook's post, and the owner's line is still the owner's.
    lines.push({ id: "line-own", role: "user", kind: "text", text: "@Orion what changed?" });
    // The same words may bring in another member of Orion's own place, and the person's own line brings in anyone.
    expect(rooms.memberTurn(group as never, group.threadId, member(orion) as never, 1, server)).toBe(true);
    expect(rooms.memberTurn(group as never, group.threadId, member(atlas) as never, 0)).toBe(true);
    expect(queued().sort()).toEqual([atlas, orion].sort());
  });
});

describe("the words that cross", () => {
  it("carry no secret where the places work together, and the bot that sent them is told what was masked", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    computer.facts.together = true;
    const root = "turn-with-secret";
    computer.coordinator.beginTurn({ id: root, address: { botId: "writer", threadId: "writer-chat" }, brief: "x", level: "full", origin: { kind: "user", request: `Deploy with ${TOKEN} please` } });
    const answer = await computer.coordinate(["Atlas"], `Deploy it. Use --token ${TOKEN} and password=hunter2hunter2 on the box.`, { generation: root, call: { doneWhen: `The deploy with ${TOKEN} is green.` } });
    expect(JSON.stringify(answer.body)).toContain("it was masked before it was sent: the other place did not get it");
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
    expect(result.text).toMatch(/^Done\. The key is .+, keep it safe\.\n\n\(Something here read as a secret, so it was masked/u);
  });

  it("are masked before they are cut to what a frame carries, and plain words cross as they were", async () => {
    const computer = place("computer");
    computer.asks("cloud", ATLAS);
    computer.facts.together = true;
    const plain = "Compare the two drafts and say which reads better. No keys here: just words, a URL https://example.com/a?b=c and a path /Users/sam/notes.";
    expect(JSON.stringify((await computer.coordinate(["Atlas"], plain)).body)).not.toMatch(/masked/u);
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
