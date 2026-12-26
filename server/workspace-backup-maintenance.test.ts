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

it("runs while a request only waits, and refuses it afterwards like a new one when a restore began meanwhile", async () => {
  const gate = new WorkspaceBackupMaintenance(), release = gate.request();
  const hooks = { idle: () => true, pause: () => {}, resume: () => {}, flush: async () => {} };
  let over = () => {};
  const wait = () => gate.aside(() => new Promise<void>((resolve) => { over = resolve; }));
  const first = wait();
  await expect(gate.run(async () => "copied", hooks)).resolves.toBe("copied");
  over();
  await first;
  await expect(gate.run(async () => "copied", hooks), "it is being answered now").rejects.toMatchObject({ status: 409 });
  await expect(gate.aside(async () => { throw new Error("unreadable"); })).rejects.toThrow("unreadable");
  await expect(gate.run(async () => "copied", hooks), "nor after a wait that failed").rejects.toMatchObject({ status: 409 });

  const second = wait();
  await gate.run(async () => {}, hooks, true);
  over();
  await expect(second).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/restart/) });
  release();
  expect((gate as unknown as { requests: number }).requests).toBe(0);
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
