import { describe, expect, it } from "vitest";
import { routineMessageView } from "./routine-message";

describe("routineMessageView", () => {
  it("drops the header and the trigger id line", () => {
    expect(routineMessageView('[Scheduled routine "Morning \\"brief\\"" — do this now:]\nTrigger id: 4978fdfc-0000-4000-8000-000000000000\nCheck my inbox.\nThen summarise.'))
      .toEqual({ name: 'Morning "brief"', prompt: "Check my inbox.\nThen summarise." });
  });

  it("reads a header with no trigger id line", () => {
    expect(routineMessageView('[Routine "Tidy" — do this now:]\nTrigger id is what I want to know'))
      .toEqual({ name: "Tidy", prompt: "Trigger id is what I want to know" });
  });

  it("leaves a normal message alone", () => {
    expect(routineMessageView("Check my inbox.")).toBeNull();
  });

  it("leaves a message that only quotes the header mid-text alone", () => {
    expect(routineMessageView('Why does it say\n[Routine "Tidy" — do this now:]\nTrigger id: abc\nin my chat?')).toBeNull();
    expect(routineMessageView('[Routine "Tidy" is broken]')).toBeNull();
  });
});
