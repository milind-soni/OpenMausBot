import { describe, expect, it } from "vitest";
import {
  activeCrossDeptHandoffForBot,
  activeCrossDeptHandoffForGroup,
  activeDepartmentLinkStates,
  crossDepartmentEdge,
  departmentPairKey,
} from "./cross-dept-handoff";
import type { TeamMapEdge } from "./team-map";
import type { Bot, Group } from "@/state/store";

const makeBot = (overrides: Partial<Bot> & { id: string; name: string }): Bot => ({
  threadId: `${overrides.id}-main`,
  messages: [],
  busy: false,
  ...overrides,
} as Bot);

const makeGroup = (overrides: Partial<Group> & { id: string; name: string }): Group => ({
  memberIds: [],
  threadId: `${overrides.id}-main`,
  messages: [],
  ...overrides,
} as Group);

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
      targetBotName: "Design Chief",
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
    const states = activeDepartmentLinkStates(edges, bots);
    expect(states.get(departmentPairKey("Engineering", "Design"))).toBe("running");
    expect(states.get(departmentPairKey("Engineering", "Operations"))).toBe("queued");
  });

  it("resolves live cross-department handoffs for bot chats (edges, delegation, and waitingOn)", () => {
    const edges: TeamMapEdge[] = [
      { sourceBotId: "b-eng", targetBotId: "b-des", state: "running", threadId: "b-eng-main" },
    ];
    expect(activeCrossDeptHandoffForBot({
      bot: engBot,
      bots,
      edges,
    })).toEqual({
      from: "Engineering",
      to: "Design",
      state: "running",
      targetBotName: "Design Chief",
    });

    const waitingEng = makeBot({
      id: "b-eng",
      name: "Eng Chief",
      section: "Engineering",
      threadId: "t-wait",
      tasks: [{
        threadId: "t-wait",
        title: "Ship",
        createdAt: 1,
        handoff: { id: "h1", at: 2, state: "waiting", waitingOn: { kind: "bot", name: "Ops Bot" } },
      }],
    });
    expect(activeCrossDeptHandoffForBot({
      bot: waitingEng,
      bots: [waitingEng, opsBot],
      edges: [],
    })).toEqual({
      from: "Engineering",
      to: "Operations",
      state: "waiting",
      targetBotName: "Ops Bot",
    });
  });

  it("resolves live cross-department handoffs for group chats via edges or cross-department active speaker", () => {
    const group = makeGroup({
      id: "g-eng",
      name: "Engineering",
      section: "Engineering",
      memberIds: ["b-eng", "b-des"],
      busyBotId: "b-des",
    });
    expect(activeCrossDeptHandoffForGroup({
      group,
      bots,
      edges: [],
    })).toEqual({
      from: "Engineering",
      to: "Design",
      state: "running",
      targetBotName: "Design Chief",
    });
  });
});
