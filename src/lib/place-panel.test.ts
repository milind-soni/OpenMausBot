// The transport the panel of a bot open in place uses for its editor's requests, and its routine changes: each reaches
// the bot's place through this computer's server, or is refused before anything is sent.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock("@/state/api", async (original) => ({
  ...await original<typeof import("@/state/api")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    sent.push([(init?.method ?? "GET").toUpperCase(), path]);
    if (path.startsWith("/api/places/cloud/routines?")) return { routines: [{ id: "r1", botId: "cloud:scout" }], runs: [] };
    if (path.endsWith("/run")) return { run: { id: "u1" } };
    return {};
  }),
}));

const { placeEditorRequest, placeRoutineAction, readPlaceRoutines, reachesPlace, resetPlacePanelForTest } = await import("./place-panel");

beforeEach(() => { sent.length = 0; resetPlacePanelForTest(); });
afterEach(() => vi.clearAllMocks());

describe("the panel's requests for a bot open in place", () => {
  it("sends what is the bot's to its place, and refuses this computer's own routes before anything is sent", async () => {
    const request = placeEditorRequest("cloud:scout");
    await request("/api/bots/cloud:scout/soul");
    await request("/api/threads/cloud%3At1/messages?limit=1");
    await request("/api/skills-library/rough-cut");
    await request("/api/routines", { method: "POST", body: "{}" });
    await request("/api/routines/r1", { method: "PATCH", body: "{}" });
    for (const path of ["/api/vault", "/api/config", "/api/attachments", "/api/instances", "/api/bots/ledger/soul", "/api/bots/s0123abcd:scout", "/api/places/s0123abcd/routines", "/api/mcp/servers"]) {
      await expect(request(path, { method: "POST" }), path).rejects.toMatchObject({ status: 404, body: { code: "place_unsupported" } });
    }
    expect(sent.filter(([, path]) => !path.startsWith("/api/places/cloud/routines?"))).toEqual([
      ["GET", "/api/bots/cloud:scout/soul"], ["GET", "/api/threads/cloud%3At1/messages?limit=1"], ["GET", "/api/places/cloud/skills-library/rough-cut"],
      ["POST", "/api/places/cloud/routines"], ["PATCH", "/api/places/cloud/routines/r1"],
    ]);
  });

  it("changes, runs and removes only a routine its place listed as the bot's, and reads the list again after", async () => {
    await readPlaceRoutines("cloud:scout");
    sent.length = 0;
    const started = vi.fn();
    expect(await placeRoutineAction("cloud:scout", { type: "updateRoutine", routineId: "r1", patch: { enabled: false } })).toBe(true);
    expect(await placeRoutineAction("cloud:scout", { type: "runRoutine", routineId: "r1", onStarted: started })).toBe(true);
    expect(await placeRoutineAction("cloud:scout", { type: "deleteRoutine", routineId: "r2" })).toBe(false);
    expect(await placeRoutineAction("cloud:scout", { type: "createRoutine", input: { botId: "ledger" } as never })).toBe(false);
    expect(await placeRoutineAction("cloud:scout", { type: "select", id: "x" } as never)).toBe(false);
    expect(started).toHaveBeenCalledWith({ id: "u1" });
    expect(sent).toEqual([
      ["PATCH", "/api/places/cloud/routines/r1"], ["GET", "/api/places/cloud/routines?bot=cloud%3Ascout"],
      ["POST", "/api/places/cloud/routines/r1/run"], ["GET", "/api/places/cloud/routines?bot=cloud%3Ascout"],
    ]);
  });

  it("tells a path of the place's from one of this computer's", () => {
    expect(reachesPlace("/api/bots/cloud%3Ascout/memory", "cloud")).toBe(true);
    expect(reachesPlace("/api/attachments/cloud--a.png", "cloud")).toBe(true);
    expect(reachesPlace("/api/places/cloud/models", "cloud")).toBe(true);
    expect(reachesPlace("/api/attachments/a.png", "cloud")).toBe(false);
    expect(reachesPlace("/api/bots/scout", "cloud")).toBe(false);
    expect(reachesPlace("/api/places/s0123abcd/models", "cloud")).toBe(false);
  });
});
