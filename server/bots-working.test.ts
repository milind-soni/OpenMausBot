import { describe, expect, it } from "vitest";
import type { BotActivity } from "../shared/wire.ts";
import { botsWorking, tellWorkChanges, type WorkChanged } from "./bots-working.ts";
import { ACTIVITY_BUSY, RoomActivities } from "./room-activities.ts";
import type { StoreChange, TaskRecord } from "./store.ts";

const turn = (activity: BotActivity, busy = ACTIVITY_BUSY.has(activity)) => ({ activity, busy }) as TaskRecord;

function place(...bots: TaskRecord[][]) {
  const listeners = new Set<(change: StoreChange) => void>();
  return {
    bots: bots.map((tasks, index) => ({ id: `bot-${index}`, tasks })),
    roomActivities: new RoomActivities(),
    onChange(listener: (change: StoreChange) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    changed(change: StoreChange = { type: "bot", botId: "bot-0" }) { for (const listener of listeners) listener(change); },
  };
}

describe("botsWorking", () => {
  it("is true while any conversation or room has a turn running", () => {
    expect(botsWorking(place())).toBe(false);
    expect(botsWorking(place([turn("idle"), turn("dead")], [turn("idle")]))).toBe(false);
    expect(botsWorking(place([turn("idle")], [turn("idle"), turn("working")]))).toBe(true);
    const room = place([turn("idle")]);
    room.roomActivities.set("bot-0", "room-1", "working");
    expect(botsWorking(room)).toBe(true);
    room.roomActivities.set("bot-0", "room-1", "idle");
    expect(botsWorking(room)).toBe(false);
  });

  it("does not count a turn or a room that waits on a person, unless another one works", () => {
    const waiting = place([turn("waiting-on-you")]);
    waiting.roomActivities.set("bot-0", "room-1", "waiting-on-you");
    expect(botsWorking(waiting)).toBe(false);
    waiting.roomActivities.set("bot-0", "room-2", "working");
    expect(botsWorking(waiting)).toBe(true);
    expect(botsWorking(place([turn("waiting-on-you"), turn("working")]))).toBe(true);
    expect(botsWorking(place([turn("waiting-on-you", false)]))).toBe(false);
  });

  it("does not count a bot that lives on a Cloud or another server, whose turn in a room here runs there", () => {
    const far = Object.assign(place([turn("idle")]), { standIns: new Map([["link-cloud-atlas", { id: "link-cloud-atlas", busy: true, tasks: [turn("working")] }]]) });
    far.roomActivities.set("link-cloud-atlas", "room-1", "working");
    expect(botsWorking(far)).toBe(false);
  });
});

describe("tellWorkChanges", () => {
  const looked = () => new Promise((resolve) => setImmediate(resolve));

  it("tells the first start and the last stop, once each", async () => {
    const at = place([turn("idle")], [turn("idle")]);
    const told: WorkChanged[] = [];
    const stop = tellWorkChanges(at, (message) => told.push(message));
    at.changed();
    await looked();
    expect(told).toEqual([]);

    at.bots[0]!.tasks[0] = turn("working");
    at.changed();
    at.changed();
    await looked();
    at.bots[1]!.tasks[0] = turn("working");
    at.changed();
    await looked();
    at.bots[0]!.tasks[0] = turn("idle");
    at.changed();
    await looked();
    expect(told).toEqual([{ type: "openmausbot:work-changed" }]);

    at.bots[1]!.tasks[0] = turn("waiting-on-you");
    at.changed();
    await looked();
    expect(told).toHaveLength(2);

    at.bots[1]!.tasks[0] = turn("working");
    at.changed();
    stop();
    await looked();
    expect(told).toHaveLength(2);
  });

  it("notices a working bot that is deleted", async () => {
    const at = place([turn("working")]);
    const told: WorkChanged[] = [];
    tellWorkChanges(at, (message) => told.push(message));
    at.changed();
    await looked();
    at.bots.length = 0;
    at.changed({ type: "bot.deleted", botId: "bot-0" });
    await looked();
    expect(told).toHaveLength(2);
  });
});
