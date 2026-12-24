import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { accountsLine, checkedPrompt, watchPrompt } from "./host/check-prompts.ts";
import { sanitizeInput } from "./routine-input.ts";
import { loadCheckAccounts, loadRoutine } from "./routine-load.ts";
import { RoutineManager, type Routine, type RoutineInput } from "./routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const NOW = Date.parse("2026-12-06T08:00:00Z");
const base: RoutineInput = { name: "Watch", prompt: "Keep an eye on my day.", botId: "chief", schedule: { type: "interval", everyMinutes: 15, anchorAt: NOW } };

function manager() {
  const dir = mkdtempSync(join(tmpdir(), "omb-check-accounts-"));
  dirs.push(dir);
  return new RoutineManager({ file: join(dir, "routines.json"), botState: () => "ready", createTask: () => ({ threadId: "t" }), startTurn: async () => {} });
}

describe("a routine's mail and calendar accounts", () => {
  it("are kept only with checks, and only for the apps those checks read", () => {
    expect(sanitizeInput({ ...base, checks: ["mail", "calendar"], accounts: { gmail: "ca_mail", googlecalendar: "ca_cal" } }, NOW).accounts).toEqual({ gmail: "ca_mail", googlecalendar: "ca_cal" });
    expect(sanitizeInput({ ...base, checks: ["mail"], accounts: { gmail: "ca_mail", googlecalendar: "ca_cal" } }, NOW).accounts).toEqual({ gmail: "ca_mail" });
    expect(sanitizeInput({ ...base, accounts: { gmail: "ca_mail" } }, NOW)).not.toHaveProperty("accounts");
    expect(sanitizeInput({ ...base, checks: ["mail"], accounts: null }, NOW)).not.toHaveProperty("accounts");
  });

  it("refuse a choice that is not one connected account per known app", () => {
    for (const accounts of [{ slack: "ca_1" }, { gmail: "" }, { gmail: "has space" }, { gmail: 7 }, ["ca_1"], "ca_1"]) {
      expect(() => sanitizeInput({ ...base, checks: ["mail"], accounts } as unknown as RoutineInput, NOW)).toThrow("Choose a connected account");
    }
  });

  it("load back only well-formed ids for the apps its checks read", () => {
    expect(loadCheckAccounts({ gmail: "ca_1", outlook: "bad id", googlecalendar: "ca_2", extra: "ca_3" }, ["mail"])).toEqual({ gmail: "ca_1" });
    expect(loadCheckAccounts({ gmail: "ca_1" }, undefined)).toBeUndefined();
    const stored = { id: "r", ...sanitizeInput({ ...base, checks: ["mail"] }, NOW), nextRunAt: null, createdAt: NOW, updatedAt: NOW } as Routine;
    expect(loadRoutine({ ...stored, accounts: { gmail: "ca_1", googlecalendar: "ca_2" } }, NOW)!.accounts).toEqual({ gmail: "ca_1" });
    expect(loadRoutine({ ...stored, checks: undefined, accounts: { gmail: "ca_1" } }, NOW)).not.toHaveProperty("accounts");
  });

  it("change with an edit, stay through edits that leave them out, and go with null or with the checks", () => {
    const routines = manager();
    const made = routines.create({ ...base, checks: ["calendar", "mail", "runs"] });
    expect(made).not.toHaveProperty("accounts");
    expect(routines.update(made.id, { accounts: { gmail: "ca_mail" } })!.accounts).toEqual({ gmail: "ca_mail" });
    expect(routines.update(made.id, { name: "Watch my day" })!.accounts).toEqual({ gmail: "ca_mail" });
    expect(routines.update(made.id, { accounts: null })).not.toHaveProperty("accounts");
    routines.update(made.id, { accounts: { googlecalendar: "ca_cal" } });
    expect(routines.update(made.id, { checks: null })).not.toHaveProperty("accounts");
  });

  it("are named to the run, which is told to name them in every call", () => {
    expect(accountsLine(undefined)).toEqual([]);
    expect(accountsLine({})).toEqual([]);
    const line = accountsLine({ gmail: "ca_mail", googlecalendar: "ca_cal" })[0]!;
    expect(line).toContain('Gmail account id "ca_mail"');
    expect(line).toContain('Google Calendar account id "ca_cal"');
    const items = { mail: [], prep: [], runs: [] };
    expect(watchPrompt({ instructions: "Watch.", items, dismissedFrom: [], accounts: { gmail: "ca_mail" } })).toContain('Gmail account id "ca_mail"');
    expect(checkedPrompt({ instructions: "Check.", items, accounts: { outlook: "ca_out" } })).toContain('Outlook account id "ca_out"');
    expect(checkedPrompt({ instructions: "Check.", items })).not.toContain("account id");
  });
});
