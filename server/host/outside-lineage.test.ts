import { describe, expect, it } from "vitest";

import "../server-line-packs.ts";
import { CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import type { HandoffView } from "../coordinator.ts";
import { OUTSIDE, OUTSIDE_EVENT, requestWorkOrigin, type WorkOrigin } from "../peer-provenance.ts";
import type { RoutineRun } from "../routines.ts";
import { createOutsideLineage, outsideEvent, routineRunOrigin, type OutsideLineageDeps } from "./outside-lineage.ts";

function world(over: Partial<OutsideLineageDeps> = {}) {
  const lines = new Map<string, Array<Record<string, unknown>>>();
  const rooms = new Set<string>();
  const nodes = new Map<string, HandoffView>();
  const runs = new Map<string, RoutineRun>();
  const ended = new Map<string, RoutineRun>();
  const requests = new Map<string, WorkOrigin>();
  const confined = new Set<string>();
  const store = {
    messagesFor: (threadId: string) => lines.get(threadId) ?? [],
    groupByThread: (threadId: string) => (rooms.has(threadId) ? { id: threadId } : undefined),
  } as unknown as OutsideLineageDeps["store"];
  const lineage = createOutsideLineage({
    home: true, team: true, solo: () => false, store, confinedNow: (threadId) => confined.has(threadId),
    activeRun: (threadId) => runs.get(threadId) ?? null, requestOrigin: (threadId) => requests.get(threadId), writer: () => undefined, lastRun: (threadId) => runs.get(threadId) ?? ended.get(threadId) ?? null, keyWrote: () => false,
    guestOpened: () => false, ownerPerson: () => false,
    node: (id) => nodes.get(id), inThread: (threadId) => [...nodes.values()].filter((node) => node.threadId === threadId), language: () => undefined, ...over,
  });
  return { lineage, lines, rooms, nodes, runs, ended, requests, confined };
}
const webhookRun = (threadId: string, more: Partial<RoutineRun> = {}) => ({ id: "run-1", routineId: "hook", routineName: "Inbox", botId: "bot", threadId, status: "running", triggerSource: "webhook", ...more }) as RoutineRun;
const handed = (id: string, threadId: string, origin: WorkOrigin, parentId?: string) =>
  ({ id, rootId: parentId ?? id, ...(parentId ? { parentId } : {}), threadId, botId: "bot", status: "queued", origin }) as HandoffView;

describe("on a Team Cloud an outside event confines the work it starts, never the conversation", () => {
  it("confines the webhook's run while it runs, and a person's line after it at their own level", () => {
    const w = world();
    w.runs.set("hook-run", webhookRun("hook-run"));
    w.lines.set("hook-run", [{ role: "bot", webhookPost: true }]);
    expect(w.lineage.cloudGuestDriven("hook-run")).toBe(true);
    expect(w.lineage.eventTurn("hook-run")).toBe(true);
    w.runs.delete("hook-run");
    w.requests.set("hook-run", { kind: "user", request: "Summarise that" });
    expect(w.lineage.cloudGuestDriven("hook-run")).toBe(false);
    expect(w.lineage.eventTurn("hook-run")).toBe(false);
    expect(w.lineage.handsNoLevel("hook-run")).toBe(false);
    expect(w.lineage.routineFromOutside("hook-run")).toBe(false);
  });

  it("keeps work the event's turn handed on confined, after that turn has ended and however deep", () => {
    const w = world();
    w.nodes.set("root", handed("root", "hook-run", OUTSIDE_EVENT));
    w.nodes.set("kid", handed("kid", "teammate", OUTSIDE_EVENT, "root"));
    expect(w.lineage.cloudGuestDrivenHandoff("kid")).toBe(true);
    expect(w.lineage.cloudGuestDrivenHandoff(undefined, OUTSIDE_EVENT)).toBe(true);
    w.nodes.set("person", handed("person", "person-work", { kind: "user", request: "Do it" }));
    expect(w.lineage.cloudGuestDrivenHandoff("person")).toBe(false);
    expect(w.lineage.cloudGuestDrivenHandoff(undefined, OUTSIDE)).toBe(false);
    expect(w.lineage.confinedWhy("teammate")).toContain("An outside event, such as a webhook, started this work");
  });

  it("makes what the event's turn makes or changes outside work's, and a person's own turn's theirs", () => {
    const w = world();
    w.requests.set("teammate", OUTSIDE_EVENT);
    expect(w.lineage.eventTurn("teammate")).toBe(true);
    expect(w.lineage.routineFromOutside("teammate")).toBe(true);
    expect(w.lineage.handsNoLevel("teammate")).toBe(true);
    w.requests.set("teammate", { kind: "user", request: "Make me a routine" });
    expect(w.lineage.routineFromOutside("teammate")).toBe(false);
  });

  it("lets confined work reach only what is confined already, and everything else reach anything", () => {
    const w = world();
    w.runs.set("hook-run", webhookRun("hook-run"));
    w.confined.add("teammate");
    expect(w.lineage.mayReach("hook-run", "person-work")).toBe(false);
    expect(w.lineage.mayReach("hook-run", "teammate")).toBe(true);
    w.nodes.set("kid", handed("kid", "handed-work", OUTSIDE_EVENT));
    expect(w.lineage.mayReach("hook-run", "handed-work")).toBe(true);
    expect(w.lineage.mayReach("chat", "hook-run")).toBe(true);
    expect(w.lineage.mayReach("chat", "person-work")).toBe(true);
  });

  it("confines a run of a routine outside work wrote, and nothing of the conversation it ran in afterwards", () => {
    const run = world({ writer: () => CLOUD_OUTSIDE_KEY });
    run.runs.set("chat", { ...webhookRun("chat"), triggerSource: "manual" } as RoutineRun);
    expect(run.lineage.cloudGuestDriven("chat")).toBe(true);
    run.runs.delete("chat");
    expect(run.lineage.cloudGuestDriven("chat")).toBe(false);
  });

  it("keeps the event's work with a person after its turn, even a run that ended before its turn started, but not a person's later line", () => {
    const w = world();
    w.ended.set("hook-run", { ...webhookRun("hook-run"), status: "failed" } as RoutineRun);
    expect(w.lineage.cloudGuestDriven("hook-run")).toBe(false);
    expect(w.lineage.confinedWork("hook-run")).toBe(true);
    w.requests.set("hook-run", OUTSIDE_EVENT);
    expect(w.lineage.confinedWork("hook-run")).toBe(true);
    w.requests.set("hook-run", { kind: "user", request: "What happened?" });
    expect(w.lineage.confinedWork("hook-run")).toBe(false);
    expect(world({ team: false, solo: () => true }).lineage.confinedWork("hook-run")).toBe(false);
  });

  it("names outside work in its own words when the engine can't run confined", () => {
    const w = world();
    w.runs.set("hook-run", webhookRun("hook-run"));
    expect(w.lineage.guestEngineRefusal("hook-run")).toContain("An outside event, such as a webhook, started this work");
  });
});

describe("a Cloud only its owner has used, and a desktop", () => {
  it("runs an outside event's work, what it hands on and what it makes at the owner's level", () => {
    for (const where of [{ team: false, solo: () => true }, { home: false, team: false }]) {
      const w = world(where);
      w.runs.set("hook-run", webhookRun("hook-run"));
      w.requests.set("hook-run", OUTSIDE_EVENT);
      w.nodes.set("kid", handed("kid", "teammate", OUTSIDE_EVENT));
      expect(w.lineage.eventTurn("hook-run")).toBe(true);
      expect(w.lineage.cloudGuestDriven("hook-run")).toBe(false);
      expect(w.lineage.cloudGuestDrivenHandoff("kid")).toBe(false);
      expect(w.lineage.handsNoLevel("hook-run")).toBe(false);
      expect(w.lineage.routineFromOutside("hook-run")).toBe(false);
      expect(w.lineage.mayReach("hook-run", "person-work")).toBe(true);
    }
  });

  it("runs a routine webhook work wrote on a solo Cloud at the owner's level, and keeps one a Bot API key's conversation wrote confined", () => {
    const solo = world({ team: false, solo: () => true, writer: () => CLOUD_OUTSIDE_KEY, keyWrote: (id) => id === "keyed" });
    solo.runs.set("hooked-run", { ...webhookRun("hooked-run"), routineId: "hooked", triggerSource: "schedule" } as RoutineRun);
    solo.runs.set("keyed-run", { ...webhookRun("keyed-run"), routineId: "keyed", triggerSource: "schedule" } as RoutineRun);
    expect(solo.lineage.cloudGuestDriven("hooked-run")).toBe(false);
    expect(solo.lineage.routineRunsConfined("hooked")).toBe(false);
    expect(solo.lineage.cloudGuestDriven("keyed-run")).toBe(true);
    expect(solo.lineage.routineRunsConfined("keyed")).toBe(true);
  });
});

describe("work another person drives stays confined", () => {
  it("counts a routine outside work wrote as confined, and a person's only on a shared personal Cloud when it is not the owner's", () => {
    const team = world({ writer: (id) => (id === "made" ? CLOUD_OUTSIDE_KEY : "p_someone") });
    expect(team.lineage.routineRunsConfined("made")).toBe(true);
    expect(team.lineage.routineRunsConfined("persons")).toBe(false);
    const shared = world({ team: false, writer: (id) => (id === "owners" ? "owner" : "guest"), ownerPerson: (key) => key === "owner" });
    expect(shared.lineage.routineRunsConfined("owners")).toBe(false);
    expect(shared.lineage.routineRunsConfined("guests")).toBe(true);
  });

  it("on a personal Cloud someone else has used: a guest's thread, a routine they wrote, their line in a room, and what they hand on", () => {
    const opened = world({ team: false, guestOpened: (threadId) => threadId === "theirs" });
    expect(opened.lineage.cloudGuestDriven("theirs")).toBe(true);
    expect(opened.lineage.cloudGuestDriven("chat")).toBe(false);
    opened.nodes.set("root", handed("root", "theirs", OUTSIDE));
    opened.nodes.set("kid", handed("kid", "teammate", OUTSIDE, "root"));
    expect(opened.lineage.cloudGuestDrivenHandoff("kid")).toBe(true);
    expect(opened.lineage.handsNoLevel("theirs")).toBe(true);

    const written = world({ team: false, writer: () => "guest", ownerPerson: (key) => key === "owner" });
    written.runs.set("routine-run", { ...webhookRun("routine-run"), triggerSource: "schedule" } as RoutineRun);
    expect(written.lineage.cloudGuestDriven("routine-run")).toBe(true);

    const room = world({ team: false, ownerPerson: (key) => key === "owner" });
    room.rooms.add("room");
    room.lines.set("room", [{ role: "user", sender: { id: "owner" } }, { role: "user", sender: { id: "guest" } }]);
    expect(room.lineage.cloudGuestDriven("room")).toBe(true);
    room.lines.set("room", [{ role: "user", sender: { id: "guest" } }, { role: "user", sender: { id: "owner" } }]);
    expect(room.lineage.cloudGuestDriven("room")).toBe(false);
  });

  it("keeps a personal Cloud's own webhook run at its bot's level, as the owner's", () => {
    const shared = world({ team: false });
    shared.runs.set("hook-run", webhookRun("hook-run"));
    expect(shared.lineage.cloudGuestDriven("hook-run")).toBe(false);
    expect(shared.lineage.routineFromOutside("hook-run")).toBe(true);
  });
});

describe("the follow-up of a wait a person's own turn set", () => {
  const waitRun = (threadId: string, waitSetBy?: "owner" | "person") => webhookRun(threadId, { eventSource: "wait", ...(waitSetBy ? { waitSetBy } : {}) });

  it("is that person's work, not an outside event's", () => {
    for (const setBy of ["owner", "person"] as const) {
      const w = world();
      w.runs.set("hook-run", waitRun("hook-run", setBy));
      expect(outsideEvent(waitRun("hook-run", setBy))).toBe(false);
      expect(w.lineage.eventTurn("hook-run")).toBe(false);
      expect(w.lineage.cloudGuestDriven("hook-run")).toBe(false);
      expect(w.lineage.handsNoLevel("hook-run")).toBe(false);
    }
  });

  it("stays outside when nothing says who set the wait, as every wait from before did", () => {
    const w = world();
    w.runs.set("hook-run", waitRun("hook-run"));
    expect(outsideEvent(waitRun("hook-run"))).toBe(true);
    expect(w.lineage.cloudGuestDriven("hook-run")).toBe(true);
  });

  it("gives a webhook's or a connected app's run nothing, whatever it carries", () => {
    expect(outsideEvent(webhookRun("hook-run"))).toBe(true);
    expect(outsideEvent(webhookRun("hook-run", { waitSetBy: "owner" }))).toBe(true);
    expect(outsideEvent(webhookRun("hook-run", { eventSource: "app", waitSetBy: "owner" }))).toBe(true);
    expect(outsideEvent({ triggerSource: "schedule" })).toBe(false);
    const w = world();
    w.runs.set("hook-run", webhookRun("hook-run", { eventSource: "app", waitSetBy: "owner" }));
    expect(w.lineage.cloudGuestDriven("hook-run")).toBe(true);
  });
});

describe("a request's origin", () => {
  it("keeps an outside event's mark down a hand-off and a continuation, and gives a person's own line their own", () => {
    expect(requestWorkOrigin({ trigger: "webhook", event: true })).toEqual(OUTSIDE_EVENT);
    expect(requestWorkOrigin({ guest: true, handed: OUTSIDE_EVENT })).toEqual(OUTSIDE_EVENT);
    expect(requestWorkOrigin({ continued: OUTSIDE_EVENT })).toEqual(OUTSIDE_EVENT);
    expect(requestWorkOrigin({ trigger: "webhook" })).toEqual(OUTSIDE);
    expect(requestWorkOrigin({ guest: true, handed: OUTSIDE })).toEqual(OUTSIDE);
    expect(requestWorkOrigin({ line: { role: "user", kind: "text", text: "Summarise the payload above" } })).toEqual({ kind: "user", request: "Summarise the payload above" });
  });
});

describe("confinement explanations follow the conversation language without choosing branches by translated text", () => {
  it.each([
    ["en", "An outside event, such as a webhook, started this work", "This bot's AI can't run it that way.", "This conversation is from before the Cloud was only yours"],
    ["pt-br", "Um evento de fora, como um webhook, iniciou este trabalho", "A IA deste bot não pode trabalhar dessa forma.", "Esta conversa é de antes de o Cloud ser só seu"],
    ["de", "Ein Ereignis von außerhalb, etwa ein Webhook, hat diese Arbeit gestartet", "Die KI dieses Bots kann so nicht arbeiten.", "Diese Unterhaltung stammt aus der Zeit, bevor die Cloud nur dir gehörte"],
  ])("keeps both refusal branches in %s", (language, outside, prefix, old) => {
    const w = world({ language: () => language });
    w.runs.set("hook-run", webhookRun("hook-run"));
    expect(w.lineage.confinedWhy("hook-run")).toContain(outside);
    expect(w.lineage.guestEngineRefusal("hook-run")).toContain(prefix);
    expect(w.lineage.guestEngineRefusal("hook-run")).toContain(outside);
    expect(w.lineage.guestEngineRefusal("chat")).toContain(old);
    expect(w.lineage.guestEngineRefusal("chat")).not.toContain(prefix);
  });
});

describe("the origin of the work a routine's run hands on", () => {
  it("is the routine's, on the person's behalf, for a scheduled run", () => {
    expect(routineRunOrigin({ routineId: "daily", triggerSource: "schedule" }, { shared: false })).toEqual({ kind: "routine", source: "routine", ref: "daily" });
  });

  it("is the person's own set-up for a webhook's run on instructions they wrote, and still an outside event's, so a Team Cloud would confine it", () => {
    const run = webhookRun("hook-run", { ownInstructions: true });
    expect(routineRunOrigin(run, { shared: false })).toEqual({ kind: "routine", source: "webhook", ref: "hook" });
  });

  it("stays outside for a webhook whose task came in the request, whatever the place", () => {
    expect(routineRunOrigin(webhookRun("hook-run"), { shared: false })).toEqual({ kind: "outside", source: "webhook", ref: "hook" });
  });

  it("stays outside on a Team Cloud, where whoever wrote a webhook's instructions is not proven to be the person", () => {
    expect(routineRunOrigin(webhookRun("hook-run", { ownInstructions: true }), { shared: true })).toEqual({ kind: "outside", source: "webhook", ref: "hook" });
  });

  it("does not promote app events or waits through webhook metadata", () => {
    for (const eventSource of ["app", "wait"] as const) {
      const run = webhookRun("hook-run", { ownInstructions: true, eventSource });
      expect(routineRunOrigin(run, { shared: false }).kind).toBe("outside");
    }
  });

  it("keeps a wait's follow-up a person's own turn set as it was", () => {
    expect(routineRunOrigin(webhookRun("hook-run", { eventSource: "wait", waitSetBy: "owner" }), { shared: false })).toEqual({ kind: "outside", source: "routine", ref: "hook" });
  });
});
