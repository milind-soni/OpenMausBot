import { expect, it } from "vitest";
import { WorkspaceBackupMaintenance } from "./workspace-backup-maintenance.ts";

it("refuses in-flight requests and turns, gates new work, and unlocks on failure", async () => {
  const gate = new WorkspaceBackupMaintenance();
  let idle = true;
  let pauses = 0;
  let resumes = 0;
  const hooks = { idle: () => idle, pause: () => { pauses++; }, resume: () => { resumes++; }, flush: async () => {} };
  const release = gate.request();
  await expect(gate.run(async () => {}, hooks)).rejects.toMatchObject({ status: 409 });
  release();
  idle = false;
  await expect(gate.run(async () => {}, hooks)).rejects.toMatchObject({ status: 409 });
  idle = true;
  await expect(gate.run(async () => {
    expect(() => gate.request()).toThrow(/backup is in progress/);
    throw new Error("disk full");
  }, hooks)).rejects.toThrow("disk full");
  expect({ pauses, resumes, active: gate.active }).toEqual({ pauses: 1, resumes: 1, active: false });
  await gate.run(async () => "staged", hooks, true);
  expect(() => gate.assertAvailable()).toThrow(/restart/);
  expect(gate.pendingRestore).toBe(true);
  expect(resumes).toBe(1);
});

it("tells a refusal's reasons with a code, beside the English older clients show", async () => {
  const gate = new WorkspaceBackupMaintenance();
  const noop = { pause: () => {}, resume: () => {}, flush: async () => {} };
  const turn = { kind: "turn", botId: "vic", waitingOnPerson: true } as const;
  await expect(gate.run(async () => {}, { ...noop, idle: () => false, reasons: () => [turn] })).rejects.toMatchObject({
    status: 409, code: "workspace-busy", reasons: [turn],
    message: "Wait for bot turns, approvals, sign-ins, and computer actions to finish before backing up or restoring.",
  });
  // Requests still being answered while nothing else is busy: background work, never an empty list.
  const release = gate.request();
  await expect(gate.run(async () => {}, { ...noop, idle: () => true, reasons: () => [] })).rejects.toMatchObject({ status: 409, code: "workspace-busy", reasons: [{ kind: "background" }] });
  release();
  // Busy again once paused and flushed: its own English, the same code.
  let checks = 0;
  await expect(gate.run(async () => {}, { ...noop, idle: () => ++checks === 1, reasons: () => [{ kind: "signIn" }] })).rejects.toMatchObject({
    status: 409, code: "workspace-busy", reasons: [{ kind: "signIn" }], message: "The workspace is still finishing background work. Try again shortly.",
  });
  expect(gate.active).toBe(false);
  // A gate told no reasons still refuses with the code.
  await expect(gate.run(async () => {}, { ...noop, idle: () => false })).rejects.toMatchObject({ code: "workspace-busy", reasons: [{ kind: "background" }] });
});
