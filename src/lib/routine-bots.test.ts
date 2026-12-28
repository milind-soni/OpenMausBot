import { describe, expect, it } from "vitest";
import { ROUTINE_BOTS_MAX, routineBotList, routineBotsField, routineTakesSeveralBots } from "./routine-bots";

describe("an automation that runs for several bots, in the editor", () => {
  it("lists every bot it runs for, its own bot first", () => {
    expect(routineBotList({ botId: "a" })).toEqual(["a"]);
    expect(routineBotList({ botId: "a", botIds: ["a", "b", "c"] })).toEqual(["a", "b", "c"]);
  });

  it("offers several bots only where the server accepts them", () => {
    expect(routineTakesSeveralBots("bot", false)).toBe(true);
    expect(routineTakesSeveralBots("room-goal", false)).toBe(false);
    expect(routineTakesSeveralBots("bot", true)).toBe(false);
    expect(routineTakesSeveralBots("bot", false, { checks: [] as never })).toBe(false);
    expect(routineTakesSeveralBots("bot", false, { deliver: "brief" })).toBe(false);
    expect(routineTakesSeveralBots("bot", false, { script: { code: "" } as never })).toBe(false);
  });

  it("sends the new list when the picks change, at most the server's limit", () => {
    expect(routineBotsField(["a", "b"])).toEqual({ botIds: ["a", "b"] });
    expect(routineBotsField(["a", "b"], { botId: "a" })).toEqual({ botIds: ["a", "b"] });
    const many = Array.from({ length: ROUTINE_BOTS_MAX + 2 }, (_, index) => `bot-${index}`);
    expect(routineBotsField(many).botIds).toHaveLength(ROUTINE_BOTS_MAX);
  });

  it("takes a several-bot routine back to one bot with an empty list", () => {
    expect(routineBotsField(["a"], { botId: "a", botIds: ["a", "b"] })).toEqual({ botIds: [] });
    expect(routineBotsField(["b"], { botId: "a", botIds: ["a", "b"] })).toEqual({ botIds: [] });
  });

  it("sends nothing when the bots stay, so a bot the editor cannot show stays on the routine", () => {
    expect(routineBotsField(["a"])).toEqual({});
    expect(routineBotsField(["a"], { botId: "a" })).toEqual({});
    expect(routineBotsField(["a", "hidden"], { botId: "a", botIds: ["a", "hidden"] })).toEqual({});
  });
});
