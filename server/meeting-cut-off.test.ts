import { expect, it } from "vitest";
import { parseMeetingCutOff } from "../shared/meeting-cut-off.ts";

it("keeps a well-formed note and drops anything else without an error", () => {
  expect(parseMeetingCutOff({ messageId: "m-1", heard: "Which", unheard: ["m-2", 4, "../x"] })).toEqual({ messageId: "m-1", heard: "Which", unheard: ["m-2"] });
  expect(parseMeetingCutOff({ messageId: "m-1", heard: "a".repeat(900) })?.heard).toHaveLength(600);
  expect(parseMeetingCutOff({ unheard: ["m-2"] })).toEqual({ unheard: ["m-2"] });
  for (const bad of [undefined, null, "m-1", [], {}, { heard: "Which" }, { messageId: "a b", unheard: "m" }]) expect(parseMeetingCutOff(bad)).toBeNull();
});
