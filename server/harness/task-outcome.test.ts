import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { applyStagedSkillWrite, setSkillEnabled, stageSkillWrite } from "../skills.ts";
import type { Message } from "../store.ts";
import { checkOutcome, resumeProgress, settleTask, taskCheck } from "./task-outcome.ts";

const request: Message = { id: "a", role: "user", at: 1, origin: "client", kind: "text", text: "Save as a skill for future chats about Maple-102." };
const current: Message = { ...request, id: "b", text: "Resume" };

it("binds a save claim to the active receipt for this bot, thread, and request", () => {
  const botId = "test-" + crypto.randomUUID();
  const check = taskCheck(botId, "t", "a", request.text!, undefined, false)!;
  const name = "maple-report";
  const content = "---\nname: maple-report\ndescription: Use for Maple-102 reports.\nsource: person-rule\n---\nUse GOLD.\n";
  const stage = stageSkillWrite(botId, { action: "create", files: [{ path: "SKILL.md", content }], source: "learn:conversation" });
  if ("error" in stage) throw new Error(stage.error);
  const receipt: Message = { id: "r", at: 2, role: "bot", kind: "options",
    card: { title: "", subtitle: "", options: [], skillRequest: {
      version: 1, botId, threadId: "t", requestId: "receipt", name, action: "create", gist: "", stagedId: stage.id, sha256: stage.sha256, warnings: [], createdAt: 2,
    } } };
  const rows = () => [request, receipt];
  expect(settleTask(check, "Saved.", () => [receipt, request]).text).toContain("couldn't verify");
  expect(checkOutcome(check, "Saved.", rows).issue).toContain("pending");
  receipt.card!.answered = "allow";
  expect(checkOutcome(check, "Saved.", rows).issue).toContain("no longer matches");
  expect(applyStagedSkillWrite(botId, stage.id)).toMatchObject({ enabled: true });
  expect(settleTask(check, "Saved.", rows)).toEqual({});
  expect(checkOutcome({ ...check, threadId: "other" }, "Saved.", rows).issue).toContain("couldn't verify");
  expect(checkOutcome({ ...check, botId: "other" }, "Saved.", rows).issue).toContain("couldn't verify");
  setSkillEnabled(botId, name, false);
  expect(checkOutcome(check, "Saved.", rows).issue).toContain("disabled");
  setSkillEnabled(botId, name, true);
  expect(checkOutcome(check, "Saved.", rows).issue).toBeUndefined();
  const next = stageSkillWrite(botId, { action: "update", targetName: name, files: [{ path: "SKILL.md", content: content.replace("GOLD", "RED") }], source: "learn:conversation" });
  if ("error" in next) throw new Error(next.error);
  expect(applyStagedSkillWrite(botId, next.id)).toMatchObject({ enabled: true });
  expect(checkOutcome(check, "Updated.", rows).issue).toContain("no longer matches");
});

it("checks the final JSON and re-reads a private output when resuming from persisted progress", () => {
  const root = mkdtempSync(join(tmpdir(), "resume-check-"));
  try {
    const check = taskCheck("bot", "t", "a", "Create report.csv and return only JSON", root, true)!;
    const file = join(root, "report.csv");
    const output = JSON.stringify({ path: file, rows: 1 });
    const failed = (text: string) => JSON.parse(settleTask(check, text, () => []).text!).verification_error;
    expect(failed("{")).toContain("valid JSON");
    expect(failed(output)).toContain("private folder");
    writeFileSync(file, "id,x\nA,9\n");
    const result = settleTask(check, output, () => []);
    expect(result.checkedFile?.path).toBe("report.csv");
    expect(result.text).toBeUndefined();
    const history: Message[] = [
      { ...request, text: "Create report.csv. Pause after A,9." },
      { id: "s", at: 2, kind: "activity", role: "bot", tool: { name: "Write", ok: true, input: "sensitive", output: "sensitive" } },
      { ...result, id: "r", at: 3, kind: "text", role: "bot", text: output },
      { id: "c", at: 4, role: "bot", kind: "compaction", engineCompaction: true }, current,
    ];
    const resume = () => resumeProgress("Continue", "b", root, () => JSON.parse(JSON.stringify(history)));
    expect(resume()).toContain("unchanged");
    expect(resume()).toContain("Write succeeded");
    expect(resume()).not.toContain("sensitive");
    writeFileSync(file, "id,x\nA,9\nB,3\n");
    expect(failed(output)).toContain("row count");
    expect(resume()).toContain("changed since last check");
    expect(resume()).toContain("data rows 2");
    history[3]!.compaction = { fresh: true, summary: "", firstKeptId: "", foldedThroughId: "", tokensBefore: 0, by: "person" };
    expect(resume()).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps interrupted operations uncertain, excludes other origins and skips ordinary turns", () => {
  const call: Message = { id: "s", at: 2, kind: "activity", role: "bot", tool: { name: "Submit" } };
  expect(resumeProgress("Resume", "b", undefined, () => [request, call, current])).toContain("Submit unconfirmed");
  expect(resumeProgress("Resume", "b", undefined, () => [{ ...request, origin: "api" }, call, current])).toBe("");
  const replay = resumeProgress("Resume", "b", undefined, () => [request, call, current], "User: " + request.text);
  expect(replay).not.toContain(request.text);
  expect(replay).toContain("Submit unconfirmed");
  expect(resumeProgress("Hello", "b", undefined, () => { throw new Error("unexpected lookup"); })).toBe("");
  expect(taskCheck("bot", "t", "a", "Explain CSV", undefined, false)).toBeUndefined();
});

it("verifies the specific reported path even when a filename comes first", () => {
  const root = mkdtempSync(join(tmpdir(), "ledger-check-"));
  try {
    const check = taskCheck("bot", "t", "a", "Create ledger.csv", root, false)!;
    const folder = mkdtempSync(join(root, "batch one-"));
    const file = join(folder, "ledger.csv");
    writeFileSync(file, "id,amount\nA,50\n");
    const verify = (reply: string) => settleTask(check, reply, () => []);
    const result = verify("Created `ledger.csv` with one row.\n\n`" + file + "`");
    expect(result.checkedFile?.path).toBe(join(folder.slice(root.length + 1), "ledger.csv"));
    writeFileSync(join(root, "ledger.csv"), "id,amount\nA,0\n");
    expect(verify("Saved ledger.csv at ../ledger.csv").turnSucceeded).toBe(false);
    expect(verify("`" + file + "` or other/ledger.csv").turnSucceeded).toBe(false);
    expect(verify(JSON.stringify({ path: "../ledger.csv", content: "ledger.csv" })).turnSucceeded).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
