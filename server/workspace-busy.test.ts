import { describe, expect, it } from "vitest";
import { busyReasonsSeenBy, workspaceBusyReasons, type WorkspaceBusyProbe } from "./workspace-busy.ts";

const QUIET: WorkspaceBusyProbe = {
  providerFleetReloading: false, providerSignIn: false, browserEngineInstall: false,
  routinesTicking: false, routinesChecking: false, calendarCallsTicking: false, botWaitsTicking: false, checkBacksTicking: false, teamBoardTicking: false, suggestionsWorking: false, appWatchWorking: false,
  localVmImageBusy: false, localVmProvisionBusy: false, localVmModeChangeBusy: false,
  localVmLifecycleBusy: 0, boatLifecycleBusy: 0, computerPreviews: 0, orphanBoatLifecycleBusy: 0, computerProviderConfigTransitions: 0,
  teamComputerInUse: false,
  bots: [{ id: "vic", activeTurn: false, waitingOnPerson: false, automation: false, computerHeld: false }],
  groups: [{ id: "room", working: false }],
};

/** The gate's quiet check as it was written before it was told why (server/index.ts), over the same conditions. */
function idleBefore(probe: WorkspaceBusyProbe): boolean {
  return !probe.providerFleetReloading && !probe.providerSignIn && !probe.browserEngineInstall &&
    !probe.routinesTicking && !probe.routinesChecking && !probe.calendarCallsTicking && !probe.botWaitsTicking && !probe.checkBacksTicking && !probe.teamBoardTicking && !probe.suggestionsWorking && !probe.appWatchWorking &&
    !probe.localVmImageBusy && !probe.localVmProvisionBusy && !probe.localVmModeChangeBusy &&
    !probe.localVmLifecycleBusy && !probe.boatLifecycleBusy && !probe.computerPreviews && !probe.orphanBoatLifecycleBusy &&
    !probe.computerProviderConfigTransitions && !probe.teamComputerInUse &&
    probe.bots.every((bot) => !bot.activeTurn && !bot.automation && !bot.computerHeld) &&
    probe.groups.every((group) => !group.working);
}

/** Each condition the check tests, alone, with what it is told as. */
const CONDITIONS: Array<[string, WorkspaceBusyProbe, unknown[]]> = [
  ...(["providerFleetReloading", "browserEngineInstall", "routinesTicking", "routinesChecking", "calendarCallsTicking", "botWaitsTicking", "checkBacksTicking",
    "teamBoardTicking", "suggestionsWorking", "appWatchWorking", "localVmImageBusy", "localVmProvisionBusy", "localVmModeChangeBusy"] as const)
    .map((key): [string, WorkspaceBusyProbe, unknown[]] => [key, { ...QUIET, [key]: true }, [{ kind: "background" }]]),
  ...(["localVmLifecycleBusy", "boatLifecycleBusy", "computerPreviews", "orphanBoatLifecycleBusy", "computerProviderConfigTransitions"] as const)
    .map((key): [string, WorkspaceBusyProbe, unknown[]] => [key, { ...QUIET, [key]: 1 }, [{ kind: "background" }]]),
  ["providerSignIn", { ...QUIET, providerSignIn: true }, [{ kind: "signIn" }]],
  ["teamComputerInUse", { ...QUIET, teamComputerInUse: true }, [{ kind: "teamComputer" }]],
  ["bot turn", { ...QUIET, bots: [{ ...QUIET.bots[0], activeTurn: true }] }, [{ kind: "turn", botId: "vic", waitingOnPerson: false }]],
  ["bot turn waiting on the person", { ...QUIET, bots: [{ ...QUIET.bots[0], activeTurn: true, waitingOnPerson: true }] }, [{ kind: "turn", botId: "vic", waitingOnPerson: true }]],
  ["bot automation", { ...QUIET, bots: [{ ...QUIET.bots[0], automation: true }] }, [{ kind: "automation", botId: "vic" }]],
  ["bot computer held", { ...QUIET, bots: [{ ...QUIET.bots[0], computerHeld: true }] }, [{ kind: "computer", botId: "vic" }]],
  ["group working", { ...QUIET, groups: [{ id: "room", working: true }] }, [{ kind: "group", groupId: "room" }]],
];

describe("workspaceBusyReasons", () => {
  it("gives no reason for a quiet workspace", () => {
    expect(workspaceBusyReasons(QUIET)).toEqual([]);
    expect(idleBefore(QUIET)).toBe(true);
  });

  it("names every condition the quiet check tests, and is quiet exactly when that check was", () => {
    // Every field of the probe is a condition: none is left out of the list below.
    const covered = new Set(CONDITIONS.map(([name]) => name));
    for (const key of Object.keys(QUIET)) if (key !== "bots" && key !== "groups") expect(covered.has(key), key).toBe(true);
    for (const [name, probe, reasons] of CONDITIONS) {
      expect(workspaceBusyReasons(probe), name).toEqual(reasons);
      expect(idleBefore(probe), name).toBe(false);
    }
  });

  it("matches the old check over every pair of conditions too", () => {
    for (const [, first] of CONDITIONS) for (const [, second] of CONDITIONS) {
      const both: WorkspaceBusyProbe = { ...first, ...Object.fromEntries(Object.entries(second).filter(([key, value]) => value !== (QUIET as unknown as Record<string, unknown>)[key])) };
      expect(workspaceBusyReasons(both).length === 0).toBe(idleBefore(both));
    }
  });

  it("marks waiting on the person only on a running turn: a card left over without a turn keeps nothing waiting", () => {
    const leftOver = { ...QUIET, bots: [{ ...QUIET.bots[0], waitingOnPerson: true }] };
    expect(workspaceBusyReasons(leftOver)).toEqual([]);
    expect(idleBefore(leftOver)).toBe(true);
  });

  it("lists each bot and group by id, background work once", () => {
    const probe: WorkspaceBusyProbe = { ...QUIET, routinesTicking: true, browserEngineInstall: true,
      bots: [{ id: "a", activeTurn: true, waitingOnPerson: false, automation: true, computerHeld: false }, { id: "b", activeTurn: false, waitingOnPerson: false, automation: false, computerHeld: true }],
      groups: [{ id: "g1", working: true }, { id: "g2", working: false }] };
    expect(workspaceBusyReasons(probe)).toEqual([
      { kind: "turn", botId: "a", waitingOnPerson: false }, { kind: "automation", botId: "a" }, { kind: "computer", botId: "b" },
      { kind: "group", groupId: "g1" }, { kind: "background" },
    ]);
  });
});

describe("busyReasonsSeenBy", () => {
  it("names only the bots and groups the person may see and counts the rest once each", () => {
    const sees = { bot: (id: string) => id !== "hidden", group: (id: string) => id !== "private-room" };
    expect(busyReasonsSeenBy([
      { kind: "turn", botId: "vic", waitingOnPerson: true },
      { kind: "turn", botId: "hidden", waitingOnPerson: false }, { kind: "automation", botId: "hidden" },
      { kind: "group", groupId: "private-room" }, { kind: "group", groupId: "room" }, { kind: "signIn" }, { kind: "background" },
    ], sees)).toEqual([
      { kind: "turn", botId: "vic", waitingOnPerson: true }, { kind: "group", groupId: "room" }, { kind: "signIn" }, { kind: "background" },
      { kind: "unseen", count: 2 },
    ]);
  });

  it("counts everything named when nobody may be named", () => {
    expect(busyReasonsSeenBy([{ kind: "computer", botId: "a" }, { kind: "group", groupId: "g" }], { bot: () => false, group: () => false }))
      .toEqual([{ kind: "unseen", count: 2 }]);
    expect(busyReasonsSeenBy([], { bot: () => true, group: () => true })).toEqual([]);
  });
});
