import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { personKey } from "../person-key.ts";
import { createTurnPeople, turnWriterWindow, type TurnPeopleDeps } from "./turn-people.ts";

const [ADA, BOB, CARA] = ["ada", "bob", "cara"].map((name) => personKey({ id: "", email: `${name}@acme.test` })) as [string, string, string];
type Line = ReturnType<TurnPeopleDeps["messages"]>[number];
type Request = NonNullable<ReturnType<TurnPeopleDeps["direct"]>>;
type Run = NonNullable<ReturnType<TurnPeopleDeps["roomRun"]>>;
type RoutineRun = NonNullable<ReturnType<TurnPeopleDeps["routineRun"]>>;

let dir = "";
let lines: Record<string, Line[]> = {}, requests: Record<string, Request> = {}, rooms: Record<string, Run> = {}, runs: Record<string, RoutineRun> = {};
let work: Record<string, { id: string; rootId: string; parentId?: string; goalRunId?: string; sourceMessageId?: string }> = {};
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-turn-people-")); lines = {}; requests = {}; rooms = {}; runs = {}; work = {}; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deps = (): TurnPeopleDeps => ({
  file: join(dir, "handed.json"), messages: (threadId) => lines[threadId] ?? [], room: (threadId) => threadId.startsWith("room"),
  direct: (threadId) => requests[threadId], roomRun: (generation) => rooms[generation], work: (generation) => work[generation],
  routineRun: (runId) => runs[runId], author: (routineId) => ({ bobs: BOB, adas: ADA })[routineId] ?? null,
  privateTo: (threadId) => (threadId === "caras-chat" ? CARA : null), now: () => 100,
});
const said = (id: string, at: number, person?: string, more: Partial<Line> = {}): Line => ({ id, at, role: "user", ...(person ? { sender: { id: person, name: "x" } } : {}), ...more });
const request = (messageId?: string, more: Partial<Request> = {}): Request => ({ generation: "g", generations: new Set(["g"]), ...(messageId ? { messageId } : {}), ...more });
const behind = (threadId = "chat", generation = "g") => createTurnPeople(deps()).behind({ threadId, generation });

describe("whose words are behind a turn", () => {
  it("is whoever sent its line, and everyone who wrote or answered a card in it since", () => {
    lines.chat = [said("old", 1, ADA), said("m", 2, BOB), said("steer", 3, CARA), said("ask", 4, ADA, { peerAsk: { botId: "x", botName: "X" } as never }),
      { id: "card", at: 5, role: "bot", card: { title: "", options: [], answered: "yes", answeredBy: { kind: "session", person: ADA } } as never }];
    requests.chat = request("m");
    expect(behind()).toEqual([BOB, CARA, ADA]);
    expect(turnWriterWindow(deps(), { threadId: "chat", generation: "g" })).toEqual({ unnamed: false, writers: [BOB, CARA] });
  });

  it("counts the queued lines a group's run joined", () => {
    lines.room = [said("first", 1, BOB, { queueId: "q1" }), said("last", 2, ADA, { queueId: "q2" })];
    rooms.g = { cancelled: false, requestMessageId: "last", queuedQueueIds: ["q1", "q2"] };
    expect(behind("room")).toEqual([BOB, ADA]);
  });

  it("is nobody for a stopped or unknown turn, an outside app's message, and a teammate's words nobody is recorded for", () => {
    lines.chat = [said("m", 1, ADA), said("api", 2, undefined, { via: "api" })];
    requests.chat = request("m", { stopped: true });
    expect(behind()).toEqual([]);
    requests.chat = request("m");
    expect(behind("chat", "another")).toEqual([]);
    requests.chat = request("api", { automation: "api" });
    expect(behind()).toEqual([]);
    requests.chat = request();
    work.g = { id: "w", rootId: "r", parentId: "r" };
    expect(behind(), "never whoever last wrote where it landed").toEqual([]);
  });

  it("carries on for the person whose own chat it is, and for nobody in a chat others read", () => {
    requests["caras-chat"] = request();
    requests.chat = request();
    lines.chat = [said("m", 1, ADA)];
    expect([behind("caras-chat"), behind("chat")]).toEqual([[CARA], []]);
  });

  it("is the person a check-back or handed-on work acts for, with whoever wrote since", () => {
    lines.chat = [said("early", 1, ADA), said("wake", 2, undefined, { automated: true }), said("later", 3, CARA)];
    requests.chat = request("wake", { origin: { kind: "user", request: "x", person: BOB } });
    expect(behind()).toEqual([BOB, CARA]);
  });
});

describe("a routine's run", () => {
  const scheduled = { routineId: "bobs", triggerSource: "schedule" } as RoutineRun;
  it("is its author's in a chat of its own, after teammates report back, as a goal and in a group", () => {
    runs.r = scheduled;
    lines.chat = [said("prompt", 1, undefined, { automated: true })];
    requests.chat = request("prompt", { automation: "schedule", automationRunId: "r" });
    expect(behind()).toEqual([BOB]);
    requests.chat = request("prompt", { automationRunId: "r" });
    expect(behind()).toEqual([BOB]);
    requests.chat = request("prompt");
    work.g = { id: "g", rootId: "g", goalRunId: "r" };
    expect(behind()).toEqual([BOB]);
    lines.room = [said("posted", 1, undefined, { automated: true }), said("later", 2, ADA)];
    rooms.m = { cancelled: false, roomSourceId: "posted", routineRunId: "r" };
    rooms.s = { cancelled: false, roomSourceId: "posted", goalRun: { runId: "r" } };
    expect([behind("room", "m"), behind("room", "s")]).toEqual([[BOB, ADA], [BOB, ADA]]);
  });

  it("is nobody's when an outside event started it, gave it its input, or its author is unknown", () => {
    requests.chat = request("prompt", { automation: "webhook", automationRunId: "r" });
    lines.chat = [said("prompt", 1, undefined, { automated: true })];
    for (const run of [{ ...scheduled, triggerSource: "webhook" }, { ...scheduled, scriptArgsProvided: true }, { ...scheduled, routineId: "shared" }] as RoutineRun[]) {
      runs.r = run;
      expect(behind(), JSON.stringify(run)).toEqual([]);
    }
  });

  it("is the person's own when a wait they set in their own chat is over", () => {
    runs.r = { routineId: "wait:1", triggerSource: "webhook", eventSource: "wait", waitSetBy: "person" } as RoutineRun;
    requests["caras-chat"] = request(undefined, { automation: "webhook", automationRunId: "r" });
    expect(behind("caras-chat")).toEqual([CARA]);
  });
});

describe("work a turn hands on", () => {
  it("is that turn's people's, however deep and after a restart, with whoever writes where it lands", () => {
    runs.r = { routineId: "bobs", triggerSource: "schedule" } as RoutineRun;
    requests.chat = request(undefined, { automation: "schedule", automationRunId: "r" });
    createTurnPeople(deps()).handOn({ threadId: "chat", generation: "g" }, { id: "w1", rootId: "g" });
    requests.chief = request(undefined, { generation: "g1", generations: new Set(["g1"]) });
    lines.chief = [said("admins", 1, ADA)];
    work.g1 = { id: "w1", rootId: "g", parentId: "g" };
    expect(behind("chief", "g1")).toEqual([BOB]);
    createTurnPeople(deps()).handOn({ threadId: "chief", generation: "g1" }, { id: "w2", rootId: "g" });
    work.g2 = { id: "w2", rootId: "g", parentId: "w1" };
    rooms.g2 = { cancelled: false };
    lines.room = [said("in the way", 200, CARA)];
    expect(behind("room", "g2")).toEqual([BOB, CARA]);
    work.again = { id: "g", rootId: "g" };
    requests.chat = request(undefined, { generation: "again", generations: new Set(["again"]) });
    expect(behind("chat", "again"), "the routine's own turn, run again").toEqual([BOB]);
  });

  it("is nobody's when nobody is behind the turn that handed it on", () => {
    requests.chat = request(undefined, { automation: "webhook" });
    createTurnPeople(deps()).handOn({ threadId: "chat", generation: "g" }, { id: "w1", rootId: "g" });
    requests.chief = request();
    work.g = { id: "w1", rootId: "g", parentId: "g" };
    expect(behind("chief")).toEqual([]);
  });
});
