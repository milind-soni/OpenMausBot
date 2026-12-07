import { describe, expect, it } from "vitest";
import { activeDepartmentLinks, crossDepartmentEdge, departmentPairKey } from "./cross-dept-handoff";
import type { TeamMapEdge } from "./team-map";
import type { Bot } from "@/state/store";

const makeBot = (overrides: Partial<Bot> & { id: string; name: string }): Bot => ({
  threadId: `${overrides.id}-main`,
  messages: [],
  busy: false,
  ...overrides,
} as Bot);

describe("cross-dept-handoff", () => {
  const engBot = makeBot({ id: "b-eng", name: "Eng Chief", section: "Engineering" });
  const engBot2 = makeBot({ id: "b-eng-2", name: "QA Bot", section: "Engineering" });
  const designBot = makeBot({ id: "b-des", name: "Design Chief", section: "Design" });
  const opsBot = makeBot({ id: "b-ops", name: "Ops Bot", section: "Operations" });
  const generalBot = makeBot({ id: "b-gen", name: "Helper" });
  const bots = [engBot, engBot2, designBot, opsBot, generalBot];
  const byId = new Map(bots.map((bot) => [bot.id, bot]));

  it("identifies only live edges crossing two distinct named departments", () => {
    expect(crossDepartmentEdge({ sourceBotId: "b-eng", targetBotId: "b-des", state: "running" }, byId)).toEqual({
      from: "Engineering",
      to: "Design",
      state: "running",
    });
    expect(crossDepartmentEdge({ sourceBotId: "b-eng", targetBotId: "b-eng-2", state: "running" }, byId)).toBeNull();
    expect(crossDepartmentEdge({ sourceBotId: "b-eng", targetBotId: "b-des", state: "connected" }, byId)).toBeNull();
    expect(crossDepartmentEdge({ sourceBotId: "b-eng", targetBotId: "b-gen", state: "running" }, byId)).toBeNull();
  });

  it("aggregates active department link states with running taking priority over queued", () => {
    const edges: TeamMapEdge[] = [
      { sourceBotId: "b-eng", targetBotId: "b-des", state: "queued" },
      { sourceBotId: "b-des", targetBotId: "b-eng", state: "running" },
      { sourceBotId: "b-eng", targetBotId: "b-ops", state: "queued" },
    ];
    const links = activeDepartmentLinks(edges, bots);
    expect(links.get(departmentPairKey("Engineering", "Design"))).toEqual({ from: "Design", to: "Engineering", state: "running" });
    expect(links.get(departmentPairKey("Engineering", "Operations"))).toEqual({ from: "Engineering", to: "Operations", state: "queued" });
  });
});
