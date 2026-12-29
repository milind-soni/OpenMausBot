import { describe, expect, it } from "vitest";
import { modelSwitchFor, turnRanOn } from "./model-switch-row.ts";

const a = { instanceId: "one", model: "A" };
const b = { instanceId: "one", model: "B" };
const first = { id: "1", role: "bot", kind: "text", ranOn: a } as const;
const last = { id: "2", role: "bot", kind: "text" } as const;
const path = () => [first, last];

describe("a reply from another model than the one before", () => {
  it("names both models, on another engine or on the same one", () => {
    expect(modelSwitchFor(path, last.id, b)).toEqual({ ranOn: b, modelSwitch: { from: a, to: b } });
    const elsewhere = { ...a, instanceId: "two" };
    expect(modelSwitchFor(path, last.id, elsewhere)).toEqual({ ranOn: elsewhere, modelSwitch: { from: a, to: elsewhere } });
  });

  it("is compared with the last reply on the open branch that says what it ran on", () => {
    const branch = () => [first, { ...first, id: "asked", role: "user" as const, ranOn: b }, { ...last, id: "quick" }, last, { ...first, id: "later", ranOn: b }];
    expect(modelSwitchFor(branch, last.id, b)).toEqual({ ranOn: b, modelSwitch: { from: a, to: b } });
    expect(modelSwitchFor(branch, "on another branch", b)).toEqual({});
  });

  it("says nothing of a first reply, of the same model, or of a turn that does not count", () => {
    expect(modelSwitchFor(() => [last], last.id, a)).toEqual({ ranOn: a });
    expect(modelSwitchFor(path, last.id, { ...a })).toEqual({ ranOn: a });
    expect(modelSwitchFor(path, last.id, undefined)).toEqual({});
  });
});

describe("what a finished turn ran on", () => {
  it("is the engine and model it was sent to, without the effort", () => {
    const sentTo = { ...a, effort: "high" as const };
    expect(turnRanOn({ sentTo, endedOn: "one" })).toEqual(a);
    expect(turnRanOn({ sentTo, endedOn: "two" })).toEqual({ instanceId: "two", model: "A" });
  });

  it("is the model the session named when the engine put another one in its place", () => {
    expect(turnRanOn({ sentTo: a, endedOn: "one", session: { instanceId: "one", turnId: "t", model: "B" } })).toEqual(b);
    expect(turnRanOn({ sentTo: a, endedOn: "one", session: { instanceId: "two", turnId: "t", model: "B" } })).toEqual(a);
  });

  it("is left open for a quick reply and for a turn that was sent nowhere", () => {
    expect(turnRanOn({ sentTo: a, endedOn: "one", quickModel: "B" })).toBeUndefined();
    expect(turnRanOn({ endedOn: "one" })).toBeUndefined();
  });
});
