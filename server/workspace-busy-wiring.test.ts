// The backup gate's probe is filled in server/index.ts from the server's own state, which no test can boot cheaply in
// every condition. This reads that one call and holds each field to the state it was read from before the gate said
// why: a field filled from the wrong thing, or with a constant, fails here.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const INDEX = readFileSync(new URL("./index.ts", import.meta.url), "utf8");

/** The object literal passed to workspaceBusyReasons, split into its top-level `key: value` fields. */
function probeFields(): Map<string, string> {
  const start = INDEX.indexOf("workspaceBusyReasons({");
  expect(start, "the probe call in server/index.ts").toBeGreaterThan(0);
  let depth = 0, at = start + "workspaceBusyReasons(".length, field = "";
  const fields: string[] = [];
  for (; at < INDEX.length; at++) {
    const char = INDEX[at]!;
    if ("({[".includes(char)) { depth++; if (depth === 1) continue; }
    if (")}]".includes(char)) { depth--; if (depth === 0) break; }
    if (char === "," && depth === 1) { fields.push(field); field = ""; continue; }
    field += char;
  }
  fields.push(field);
  return new Map(fields.map((one) => one.replace(/\s+/g, " ").trim()).filter(Boolean).map((one) => {
    const colon = one.indexOf(":");
    return colon < 0 ? [one, one] : [one.slice(0, colon).trim(), one.slice(colon + 1).trim()];
  }));
}

it("fills every probe field from the state the quiet check read", () => {
  const fields = probeFields();
  const exact: Record<string, string> = {
    providerFleetReloading: "providerFleetReloading",
    providerSignIn: "Boolean(providerAuthSessions.active)",
    browserEngineInstall: "Boolean(browserEngineInstall)",
    routinesTicking: "Boolean(routines?.isTicking)",
    routinesChecking: "Boolean(routines?.isChecking)",
    calendarCallsTicking: "Boolean(calendarCalls?.isTicking)",
    botWaitsTicking: "Boolean(botWaits.isTicking)",
    checkBacksTicking: "Boolean(checkBacks.isTicking)",
    teamBoardTicking: "Boolean(teamBoard.isTicking)",
    suggestionsWorking: "proactive.suggestions?.working() === true",
    appWatchWorking: "proactive.appWatch?.working() === true",
    localVmImageBusy: "localVmImageBusy",
    localVmProvisionBusy: "localVmProvisionBusy",
    localVmModeChangeBusy: "Boolean(localVmModeChangeBusy)",
    localVmLifecycleBusy: "localVmLifecycleBusy.size",
    boatLifecycleBusy: "boatLifecycleBusyBots.size",
    computerPreviews: "computerPreviews.size",
    orphanBoatLifecycleBusy: "orphanBoatLifecycleBusyIds.size",
    computerProviderConfigTransitions: "computerProviderConfigTransitions.size",
    teamComputerInUse: "teamComputers.list().some((computer) => teamComputerInUse(computer))",
  };
  for (const [key, value] of Object.entries(exact)) expect(fields.get(key), key).toBe(value);
  const bots = fields.get("bots") ?? "";
  expect(bots.startsWith("store.bots.map(")).toBe(true);
  for (const part of ["id: bot.id", "activeTurn: botHasActiveTurn(bot.id)", 'waitingOnPerson: bot.activity === "waiting-on-you"',
    "automation: Boolean(routines?.activeRunForBot(bot.id))", "computerHeld: sharedVm.snapshot(bot.id).held"]) expect(bots, part).toContain(part);
  expect(fields.get("groups")).toBe("store.groups.map((group) => ({ id: group.id, working: groupIsWorking(group) }))");
  expect([...fields.keys()].sort()).toEqual([...Object.keys(exact), "bots", "groups"].sort());
});

it("makes the gate quiet exactly when there are no reasons, and tells them with a refusal", () => {
  expect(INDEX).toContain("idle: () => !workspaceBusyNow().length, reasons: workspaceBusyNow,");
  expect(INDEX).toMatch(/busy: \{ reasons: \(\) => workspaceBusyNow\(\), sees: \(auth: RequestAuth\) => visibleTo\(viewerFor\(auth\)\) \}/);
});
