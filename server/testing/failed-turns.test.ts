import { expect, it } from "vitest";

import { failedTurnTool } from "../../shared/failed-turn.ts";
import { failedTurns } from "./failed-turns.ts";

const asked = { role: "user", kind: "text", text: "Hello" };
const activity = (tool: object) => ({ role: "bot", kind: "activity", tool });

it("gives a failed turn's reason once, whether or not its digest says it", () => {
  const failed = activity(failedTurnTool("the engine stopped"));
  expect(failedTurns([asked, failed, { role: "bot", kind: "digest", digest: { error: "the engine stopped" } }]), "a bot's chat").toEqual(["the engine stopped"]);
  expect(failedTurns([asked, failed, { role: "bot", kind: "digest", digest: {} }]), "a group chat").toEqual(["the engine stopped"]);
});

it("does not take a tool that failed in an answered turn for a failed turn", () => {
  expect(failedTurns([asked, activity({ name: "Bash", ok: false }), activity({ name: "notice: retrying", ok: true }), { role: "bot", kind: "text", text: "error: is what the log said" }, { role: "bot", kind: "digest", digest: {} }])).toEqual([]);
});
