import { describe, expect, it } from "vitest";
import { endParkedRoot } from "./computer-park.ts";

function fixture(activity: string) {
  const activities = new Map([["thread", activity]]);
  const parkedSeats = new Map([["root", "computer"]]);
  const end = () => endParkedRoot(parkedSeats, { id: "root", botId: "bot", threadId: "thread" },
    (_botId, threadId) => activities.get(threadId), (_botId, threadId) => activities.set(threadId, "idle"));
  return { activities, parkedSeats, end };
}

describe("endParkedRoot", () => {
  it("sets a conversation whose parked turn ended without resuming back to idle", () => {
    const f = fixture("parked.computer");
    expect(f.activities.get("thread")).toBe("parked.computer");
    f.end();
    expect(f.activities.get("thread")).toBe("idle");
    expect(f.parkedSeats.has("root")).toBe(false);
  });

  it("leaves a conversation alone when its parked turn already resumed", () => {
    const f = fixture("parked.computer");
    f.parkedSeats.delete("root");
    f.end();
    expect(f.activities.get("thread")).toBe("parked.computer");
  });

  it("leaves a newer turn working in the same conversation alone", () => {
    const f = fixture("working");
    f.end();
    expect(f.activities.get("thread")).toBe("working");
    expect(f.parkedSeats.has("root")).toBe(false);
  });
});
