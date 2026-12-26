import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cleanScript } from "../routine-input.ts";
import { setScriptsRefused, TEAM_CLOUD_SCRIPTS } from "../routine-script-place.ts";
import { scriptSha256 } from "../routine-script.ts";
import type { Routine } from "../routines.ts";
import { routineScriptChecks, routineScriptTools, type RoutineScriptHost } from "./routine-script-host.ts";

const dirs: string[] = [];
afterEach(() => {
  setScriptsRefused(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function host(over: Partial<RoutineScriptHost> = {}): RoutineScriptHost & { minted: unknown[]; ended: string[] } {
  const root = mkdtempSync(join(tmpdir(), "omb-script-host-"));
  dirs.push(root);
  const minted: unknown[] = [], ended: string[] = [];
  return {
    port: () => 1, begin: () => "gen-1", revoke: (threadId, generation) => { ended.push(`revoke ${threadId} ${generation}`); }, release: (turn) => { ended.push(`release ${turn.threadId}`); },
    mint: (capability) => { minted.push(capability); return "token"; },
    browserIntegration: async () => ({ integration: { env: { OMB_BROWSER_TOKEN: "b" } } }),
    bot: (id) => (id === "own" ? { id, cwd: join(root, "own-folder") } : { id }),
    workspaceDir: (botId) => join(root, "bots", botId),
    toolkits: async () => ["zoho", "zoho_mail"],
    team: false, minted, ended, ...over,
  };
}

describe("a routine script's run on this server", () => {
  it("makes a new bot's folder for its first command, and leaves a folder the person chose alone", () => {
    const h = host();
    const tools = routineScriptTools(h);
    const folder = tools.folder("new-bot");
    expect(folder.endsWith(join("bots", "new-bot"))).toBe(true);
    expect(existsSync(folder)).toBe(true);
    expect(tools.folder("own")).toContain("own-folder");
    expect(existsSync(tools.folder("own"))).toBe(false);
  });

  it("mints its capabilities as a turn of the bot's own, and ends them with what the turn held", () => {
    const h = host();
    const tools = routineScriptTools(h);
    const turn = { botId: "b", threadId: "routine-script-r1", generation: tools.open("b", "routine-script-r1") };
    tools.mint(turn, "connectors");
    tools.close(turn);
    expect(h.minted).toEqual([{ botId: "b", threadId: "routine-script-r1", generation: "gen-1", kind: "connectors", depth: 0, skillAuthoring: false, createdBots: 0, openedThreads: 0 }]);
    expect(h.ended).toEqual(["revoke routine-script-r1 gen-1", "release routine-script-r1"]);
  });

  it("hands a run the connected apps' toolkits, to tell which app a tool belongs to", async () => {
    expect(await routineScriptTools(host()).toolkits?.()).toEqual(["zoho", "zoho_mail"]);
  });

  it("refuses scripts on a Team Cloud, when one is saved and when one already there runs", async () => {
    const checks = routineScriptChecks(undefined, host({ team: true }));
    expect(() => cleanScript({ code: "return;" })).toThrow(TEAM_CLOUD_SCRIPTS);
    const code = "return { send: { prompt: 'x' } };";
    const routine = { id: "r1", botId: "b", prompt: "Do it.", schedule: { type: "interval", everyMinutes: 5, anchorAt: 0 }, script: { code, sha256: scriptSha256(code), uses: [] } } as unknown as Routine;
    expect(await checks.check(routine, { manual: false })).toMatchObject({ trouble: expect.stringContaining("Team Cloud"), script: { outcome: "failed" } });
    routineScriptChecks(undefined, host());
    expect(cleanScript({ code: "return;" })).toMatchObject({ uses: [] });
  });
});

it("allows isolated Team Cloud event state without minting capabilities or sending AI work", async () => {
  const h = host({ team: true });
  const checks = routineScriptChecks(undefined, h);
  expect(() => cleanScript({ code: "await fetch('https://example.com');" }, true)).toThrow(TEAM_CLOUD_SCRIPTS);
  const script = cleanScript({ code: "return {state:event.data};" }, true);
  const routine = { id: "r1", botId: "b", prompt: "Record", schedule: { type: "event" }, script } as Routine;
  const context = { manual: false, event: { id: "one", type: "test", data: 123, receivedAt: 10 } };
  expect(await checks.check(routine, context)).toMatchObject({ script: { state: 123, outcome: "quiet" } });
  routine.script = cleanScript({ code: "return {send:{prompt:'wake'}};" }, true);
  expect(await checks.check(routine, context)).toMatchObject({ script: { outcome: "failed" }, trouble: expect.stringContaining("Team Cloud") });
  expect(h.minted).toEqual([]);
});
