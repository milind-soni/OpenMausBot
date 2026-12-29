import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn(async (_path: string, _init?: RequestInit) => ({ stopped: 0 })));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api }));
const { holdOf } = await import("./bot-pause");

const BOT = { id: "triage", section: " Support " };
const paused = (more: object, heldBots = ["triage"]) => ({ heldBots, pausedByPerson: { bots: [], departments: [], ...more } });
afterEach(() => api.mockClear());

it("finds nothing over a bot that takes work", () => {
  expect(holdOf(null, BOT)).toBeNull();
  expect(holdOf(paused({ bots: ["other"] }, ["other"]), BOT)).toBeNull();
});

it.each([
  ["all", { all: true, bots: ["triage"] }, { kind: "all", paused: false }],
  ["bot", { bots: ["triage"], departments: ["Support"] }, { kind: "bot", id: "triage", paused: false }],
  ["department", { departments: ["Support"] }, { kind: "department", id: "Support", paused: false }],
])("resumes what holds it: %s", async (by, state, body) => {
  const hold = holdOf(paused(state), BOT);
  expect(hold?.by).toBe(by);
  await hold!.resume();
  expect(JSON.parse(String(api.mock.calls[0]![1]!.body))).toEqual(body);
});
