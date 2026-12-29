import { describe, expect, it } from "vitest";

import { seatState, type MeetingNow } from "./meeting-seats";

const quiet: MeetingNow = { speakingId: null, askingId: null, workingId: null, queuedIds: [] };

describe("what a member of a room meeting is doing", () => {
  it("is present while nothing concerns it", () => {
    expect(seatState("maya", quiet)).toBe("present");
    expect(seatState("maya", { ...quiet, speakingId: "theo", workingId: "ravi", queuedIds: ["ravi"] })).toBe("present");
  });

  it("is next while it waits its turn to answer", () => {
    expect(seatState("ravi", { ...quiet, workingId: "theo", queuedIds: ["ravi"] })).toBe("next");
  });

  it("is working while the room waits on its answer", () => {
    expect(seatState("theo", { ...quiet, workingId: "theo", queuedIds: ["ravi"] })).toBe("working");
  });

  it("is asking while its question waits for the person, even though its turn is still open", () => {
    expect(seatState("theo", { ...quiet, askingId: "theo", workingId: "theo" })).toBe("asking");
  });

  it("is speaking while its reply is read aloud, whatever else is true of it", () => {
    expect(seatState("theo", { speakingId: "theo", askingId: "theo", workingId: "theo", queuedIds: ["theo"] })).toBe("speaking");
  });

  it("is away when it cannot answer in this meeting, and has something for the person while nothing else concerns it", () => {
    expect(seatState("lena", { ...quiet, awayIds: ["lena"], hasSomethingIds: ["lena"] })).toBe("away");
    expect(seatState("maya", { ...quiet, hasSomethingIds: ["maya"] })).toBe("has-something");
    expect(seatState("maya", { ...quiet, workingId: "maya", hasSomethingIds: ["maya"] })).toBe("working");
  });
});
