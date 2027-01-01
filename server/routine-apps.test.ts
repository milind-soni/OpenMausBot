import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoutineManager, type Routine, type RoutineInput } from "./routines.ts";

const START = new Date(2026, 9, 22, 9, 0, 0).getTime();
const GMAIL = { app: "gmail", name: "Gmail" }, SHEETS = { app: "googlesheets", name: "Google Sheets" };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-apps-"));
  dirs.push(dir);
  const file = join(dir, "routines.json");
  let now = START;
  const emitted: Routine[] = [];
  const open = () => new RoutineManager({
    file, now: () => now, botState: () => "ready", createTask: () => ({ threadId: "thread-1" }), startTurn: async () => {},
    emit: (payload) => { if (payload.kind === "routine") emitted.push(payload.routine as Routine); },
  });
  const manager = open();
  const create = (extra: Partial<RoutineInput> = {}) => {
    const routine = manager.create({ name: "Morning mail", prompt: "Sort my mail.", botId: "scout", schedule: { type: "daily", time: "08:00", weekdays: [1] }, ...extra });
    emitted.length = 0;
    return routine;
  };
  return {
    file, manager, emitted, create, open,
    advance: (ms: number) => { now += ms; },
    saved: () => JSON.parse(readFileSync(file, "utf8")).routines as Routine[],
    edit: (change: (routine: Record<string, unknown>) => void) => {
      const held = JSON.parse(readFileSync(file, "utf8"));
      held.routines.forEach(change);
      writeFileSync(file, JSON.stringify(held));
    },
    reopened: () => open().listRoutines(),
  };
}

describe("an automation whose app is signed out", () => {
  it("says so until the app works again, also after a restart", () => {
    const h = harness(), routine = h.create();
    h.advance(60_000);
    expect(h.manager.setSignedOut(routine.id, GMAIL)).toBe(true);
    const signedOut = [{ ...GMAIL, at: START + 60_000 }];
    expect(h.emitted).toEqual([expect.objectContaining({ id: routine.id, signedOut })]);
    expect(h.saved()[0]).toMatchObject({ signedOut });
    expect(h.reopened()[0]).toMatchObject({ signedOut });

    expect(h.manager.clearSignedOut(routine.id, "gmail", true)).toBe(true);
    expect(h.emitted).toHaveLength(2);
    expect(h.emitted[1]).not.toHaveProperty("signedOut");
    expect(h.saved()[0]).not.toHaveProperty("signedOut");
    expect(h.reopened()[0]).not.toHaveProperty("signedOut");
  });

  it("says so for each of its apps, until that one works again", () => {
    const h = harness(), routine = h.create();
    h.manager.setSignedOut(routine.id, GMAIL);
    h.advance(60_000);
    h.manager.setSignedOut(routine.id, SHEETS);
    const both = [{ ...GMAIL, at: START }, { ...SHEETS, at: START + 60_000 }];
    expect(h.manager.routineById(routine.id)!.signedOut).toEqual(both);
    expect(h.reopened()[0]!.signedOut).toEqual(both);
    expect(h.manager.clearSignedOut(routine.id, "gmail", true)).toBe(true);
    expect(h.manager.routineById(routine.id)!.signedOut).toEqual([both[1]]);
  });

  it("asks nothing for what its checks could not read, once the last of its apps works again", async () => {
    const h = harness(), routine = h.create({ checks: ["mail"] });
    h.edit((saved) => { Object.assign(saved, { checkTrouble: "Couldn't read Gmail.", checkTroubleCode: "routines.server.checksFailed", signedOut: [{ ...GMAIL, at: START }, { ...SHEETS, at: START }] }); });
    const manager = h.open(), trouble = () => manager.routineById(routine.id)!.checkTrouble;
    manager.clearSignedOut(routine.id, "gmail", true);
    expect(trouble()).toBe("Couldn't read Gmail.");
    manager.clearSignedOut(routine.id, "googlesheets", true);
    expect(manager.routineById(routine.id)).not.toHaveProperty("checkTrouble");
    expect(manager.routineById(routine.id)).not.toHaveProperty("checkTroubleCode");
  });

  it("goes on to say what its checks could not read when the app was given up", () => {
    const h = harness(), routine = h.create({ checks: ["mail"] });
    h.edit((saved) => { Object.assign(saved, { checkTrouble: "Couldn't read Gmail.", signedOut: [{ ...GMAIL, at: START }] }); });
    const manager = h.open();
    expect(manager.clearSignedOut(routine.id, "gmail", false)).toBe(true);
    expect(manager.routineById(routine.id)).toMatchObject({ checkTrouble: "Couldn't read Gmail." });
    expect(manager.routineById(routine.id)).not.toHaveProperty("signedOut");
  });

  it("is not a change to the automation, so a confirmation card for it still applies", () => {
    const h = harness(), routine = h.create({ checks: ["mail"], accounts: { gmail: "ca_old" } });
    h.advance(60_000);
    h.manager.setSignedOut(routine.id, GMAIL);
    h.manager.accountReplaced("gmail", "ca_old", "ca_new");
    h.manager.clearSignedOut(routine.id, "gmail", true);
    expect(h.manager.routineById(routine.id)).toMatchObject({ updatedAt: routine.updatedAt, editedAt: routine.editedAt });
  });

  it("keeps since when when it is told again, and answers that nothing changed", () => {
    const h = harness(), routine = h.create();
    h.manager.setSignedOut(routine.id, GMAIL);
    h.advance(60_000);
    expect(h.manager.setSignedOut(routine.id, GMAIL)).toBe(false);
    expect(h.emitted).toHaveLength(1);
    expect(h.manager.setSignedOut(routine.id, { ...GMAIL, account: "ca_work" })).toBe(true);
    expect(h.manager.routineById(routine.id)!.signedOut).toEqual([{ ...GMAIL, account: "ca_work", at: START }]);
  });

  it("answers that nothing changed for an automation that is not there, or does not wait for the app", () => {
    const h = harness(), routine = h.create();
    expect(h.manager.setSignedOut("gone", GMAIL)).toBe(false);
    expect(h.manager.clearSignedOut("gone", "gmail", true)).toBe(false);
    expect(h.manager.clearSignedOut(routine.id, "gmail", true)).toBe(false);
    h.manager.setSignedOut(routine.id, GMAIL);
    expect(h.manager.clearSignedOut(routine.id, "slack", true)).toBe(false);
    expect(h.emitted).toHaveLength(1);
  });

  it("keeps saying so while it is renamed, moved to another time, paused and turned on again, and can be deleted", () => {
    const h = harness(), routine = h.create({ checks: ["mail"], accounts: { gmail: "ca_old" } });
    h.manager.setSignedOut(routine.id, GMAIL);
    for (const patch of [{ name: "Evening mail" }, { schedule: { type: "daily", time: "18:00", weekdays: [1] } }, { enabled: false }, { enabled: true }] as const) {
      expect(h.manager.update(routine.id, patch as Partial<RoutineInput>)).toMatchObject({ ...patch, signedOut: [{ ...GMAIL, at: START }] });
    }
    expect(h.manager.remove(routine.id)).toBe(true);
    expect(h.reopened()).toEqual([]);
  });

  it.each<[what: string, patch: Partial<RoutineInput>]>([
    ["its instructions", { prompt: "Sort my notes." }], ["its bot", { botId: "helper" }], ["what it checks", { checks: ["calendar"] }], ["the account it reads", { accounts: { gmail: "ca_other" } }],
  ])("says so no longer once the person changed %s", (_what, patch) => {
    const h = harness(), routine = h.create({ checks: ["mail"], accounts: { gmail: "ca_old" } });
    h.manager.setSignedOut(routine.id, GMAIL);
    expect(h.manager.update(routine.id, patch)).not.toHaveProperty("signedOut");
  });

  it.each<[what: string, value: unknown]>([
    ["a word", "gmail"], ["nothing", null], ["no list", { ...GMAIL, at: START }], ["an empty list", []], ["no name", [{ app: "gmail", at: START }]], ["an empty app", [{ app: "", name: "Gmail", at: START }]],
    ["no time", [GMAIL]], ["a time that is none", [{ ...GMAIL, at: "today" }]], ["a time out of range", [{ ...GMAIL, at: -1 }]], ["a name without end", [{ ...GMAIL, name: "G".repeat(500), at: START }]],
  ])("loads without the mark when it is %s", (_what, value) => {
    const h = harness(), routine = h.create();
    h.edit((saved) => { saved.signedOut = value; });
    const [loaded] = h.reopened();
    expect(loaded).toMatchObject({ id: routine.id, enabled: true, name: "Morning mail" });
    expect(loaded).not.toHaveProperty("signedOut");
  });

  it("keeps the mark but not an account that cannot be one", () => {
    const h = harness();
    h.create();
    h.edit((saved) => { saved.signedOut = [{ ...GMAIL, at: START, account: 7, more: "text" }]; });
    expect(h.reopened()[0]!.signedOut).toEqual([{ ...GMAIL, at: START }]);
  });
});

describe("an account the person signed in to again", () => {
  it("is the one its automations read from then on, also after a restart", () => {
    const h = harness();
    const checks: Partial<RoutineInput> = { checks: ["mail", "calendar"] };
    const both = h.create({ ...checks, accounts: { gmail: "ca_old", googlecalendar: "ca_day" } });
    const sameIdOtherApp = h.create({ ...checks, accounts: { googlecalendar: "ca_old" } });
    const other = h.create({ ...checks, accounts: { gmail: "ca_other" } });
    const any = h.create(checks);
    expect(h.manager.accountReplaced("gmail", "ca_old", "ca_new")).toEqual([both.id]);
    expect(h.emitted.map((one) => one.id)).toEqual([both.id]);
    const accounts = (routines: Routine[]) => Object.fromEntries(routines.map((one) => [one.id, one.accounts]));
    const after = { [both.id]: { gmail: "ca_new", googlecalendar: "ca_day" }, [sameIdOtherApp.id]: { googlecalendar: "ca_old" }, [other.id]: { gmail: "ca_other" }, [any.id]: undefined };
    expect(accounts(h.manager.listRoutines())).toEqual(after);
    expect(accounts(h.reopened())).toEqual(after);
  });

  it("is still to be done after the automations couldn't be read or saved", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const h = harness(), routine = h.create({ checks: ["mail"], accounts: { gmail: "ca_old" } }), kept = readFileSync(h.file);
    writeFileSync(h.file, "{ not json");
    expect(() => h.open().accountReplaced("gmail", "ca_old", "ca_new")).toThrow("could not be read");

    writeFileSync(h.file, kept);
    const manager = h.open();
    rmSync(h.file);
    mkdirSync(join(h.file, "in its place"), { recursive: true });
    expect(() => manager.accountReplaced("gmail", "ca_old", "ca_new")).toThrow();
    expect(manager.routineById(routine.id)).toMatchObject({ accounts: { gmail: "ca_old" } });
    expect(h.emitted).toEqual([]);
    rmSync(h.file, { recursive: true });
    expect(manager.accountReplaced("gmail", "ca_old", "ca_new")).toEqual([routine.id]);
    expect(h.reopened()[0]).toMatchObject({ accounts: { gmail: "ca_new" } });
  });

  it("changes nothing when no automation was set up on the old one", () => {
    const h = harness();
    h.create();
    expect(h.manager.accountReplaced("gmail", "ca_old", "ca_new")).toEqual([]);
    expect(h.manager.accountReplaced("constructor", "ca_old", "ca_new")).toEqual([]);
    expect(h.emitted).toEqual([]);
  });
});
