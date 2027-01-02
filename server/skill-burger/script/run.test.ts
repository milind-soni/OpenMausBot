// Script Skill Burgers' engine: a program waits on the bot by saving itself as bytes, and goes on from them, in this
// process or another, with every step that already ran left alone. Executors are fakes that count their calls.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { fakeExecutors, type FakeCall } from "./fake-executors.ts";
import { replayScript, resumeScript, startScript, type Journal, type JournalEntry, type ScriptOutcome } from "./run.ts";

const CHILD = fileURLToPath(new URL("./resume-child.ts", import.meta.url));
const ARGS = { query: "is:unread label:support" };

const count = (calls: FakeCall[], what: string) => calls.filter((call) => call.what === what || call.what.endsWith(`/${what}`)).length;
const waiting = (outcome: ScriptOutcome) => {
  if (outcome.status !== "waiting") throw new Error(`expected a saved run, got ${JSON.stringify(outcome)}`);
  return outcome;
};

/** Mail in, one summary each from the bot (asked all at once), one ticket each, a note at the end. */
const TRIAGE = `
  const mail = await step.app("fetch", { app: "gmail", tool: "GMAIL_FETCH_EMAILS", args: { query: args.query } })
  const support = mail.messages.filter((m) => m.label === "support")
  const route = await ask.decide("route", { label: "Bug or billing?", prompt: "Is the newest message a bug or billing?", cases: ["bug", "billing"], input: support[0].body })
  if (route !== "bug") return { route }
  const summaries = await Promise.all(support.map((m) => ask.ai("summary", { prompt: "Summarize in one line.", input: m.body })))
  const tickets = []
  for (let i = 0; i < support.length; i++) {
    tickets.push(await step.app("ticket", { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: { title: support[i].subject, description: summaries[i] } }))
  }
  await step.file("note", { path: "notes/triage.md", content: tickets.map((t) => t.id).join(", ") })
  return { route, filed: tickets.map((t) => t.id) }`;

describe("a script waits on the bot by saving itself", () => {
  it("runs until the bot must judge, saves itself, and goes on from the bytes with nothing run twice", async () => {
    const { exec, calls } = fakeExecutors();
    const journal: Journal = new Map();
    const first = waiting(await startScript(TRIAGE, ARGS, { exec, journal }));
    expect(first.waiting).toEqual([expect.objectContaining({ step: "route", slot: "route#1", type: "decide", request: expect.objectContaining({ cases: ["bug", "billing"], input: "Every export since Tuesday crashes." }) })]);
    expect(first.snapshot.length).toBeLessThan(16_000);
    const second = waiting(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "bug" }, ARGS, { exec, journal }));
    expect(second.waiting.map((one) => one.slot).sort()).toEqual(["summary#1", "summary#2"]);
    const answers = Object.fromEntries(second.waiting.map((one) => [one.key, `summary ${one.slot}`]));
    expect(await resumeScript(second.snapshot, answers, ARGS, { exec, journal })).toEqual({ status: "done", output: { route: "bug", filed: ["LIN-1", "LIN-2"] } });
    expect([count(calls, "GMAIL_FETCH_EMAILS"), count(calls, "LINEAR_CREATE_ISSUE"), count(calls, "notes/triage.md")]).toEqual([1, 2, 1]);
    expect([...journal.keys()]).toEqual(["fetch#1", "route#1", "summary#1", "summary#2", "ticket#1", "ticket#2", "note#1"]);
  });

  it("resumes in other processes, each picking up where the last saved, every side effect once across all of them", () => {
    return (async () => {
      const dir = mkdtempSync(join(tmpdir(), "script-run-"));
      const log = join(dir, "calls.jsonl");
      const journalFile = join(dir, "journal.json");
      const journal: Journal = new Map();
      const first = waiting(await startScript(TRIAGE, ARGS, { exec: fakeExecutors({ log }).exec, journal }));
      writeFileSync(journalFile, JSON.stringify(Object.fromEntries(journal)));
      const child = (snapshot: Uint8Array, answers: Record<string, string>) => {
        const file = join(dir, `run-${Date.now()}-${Math.random()}.bin`);
        writeFileSync(file, snapshot);
        const ran = spawnSync(process.execPath, [CHILD, file, JSON.stringify(answers), JSON.stringify(ARGS), log, journalFile], { encoding: "utf8" });
        if (ran.status !== 0) throw new Error(ran.stderr);
        return JSON.parse(ran.stdout) as { status: string; pid: number; waiting?: Array<{ key: string; slot: string }>; snapshot?: string; output?: unknown };
      };
      const second = child(first.snapshot, { [first.waiting[0]!.key]: "bug" });
      expect(second).toMatchObject({ status: "waiting" });
      expect(second.pid).not.toBe(process.pid);
      const third = child(Buffer.from(second.snapshot!, "base64"), Object.fromEntries(second.waiting!.map((one) => [one.key, "summary"])));
      expect(third).toMatchObject({ status: "done", output: { filed: ["LIN-1", "LIN-2"] } });
      const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as FakeCall);
      expect(calls.map((call) => call.what)).toEqual(["gmail/GMAIL_FETCH_EMAILS", "linear/LINEAR_CREATE_ISSUE", "linear/LINEAR_CREATE_ISSUE", "notes/triage.md"]);
    })();
  }, 30_000);

  it("never saves in the middle of a step with side effects: it waits for the step, which a resume does not repeat", async () => {
    const { exec, calls } = fakeExecutors({ appDelayMs: 150 });
    const source = `
      const [sent, answer] = await Promise.all([
        step.app("send", { app: "gmail", tool: "GMAIL_SEND_EMAIL", args: { to: "a@example.com" } }),
        ask.ai("draft", { prompt: "Draft a follow-up." }),
      ])
      return { sent, answer }`;
    const journal: Journal = new Map();
    const first = waiting(await startScript(source, ARGS, { exec, journal }));
    expect(count(calls, "GMAIL_SEND_EMAIL")).toBe(1);
    expect(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "Following up." }, ARGS, { exec, journal })).toEqual({ status: "done", output: { sent: { ok: true }, answer: "Following up." } });
    expect(count(calls, "GMAIL_SEND_EMAIL")).toBe(1);
  });

  it("lets a program catch a failed step and go on; an uncaught one ends the run naming the step", async () => {
    const { exec } = fakeExecutors({ failTool: "LINEAR_CREATE_ISSUE" });
    const caught = `
      try { await step.app("ticket", { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: {} }) }
      catch (error) { return { fellBack: await step.file("fallback", { path: "notes/unfiled.md", content: String(error.message) }) } }`;
    expect(await startScript(caught, ARGS, { exec, journal: new Map() })).toEqual({ status: "done", output: { fellBack: "saved notes/unfiled.md" } });
    expect(await startScript('await step.app("ticket", { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: {} })', ARGS, { exec, journal: new Map() }))
      .toMatchObject({ status: "failed", error: { kind: "StepFailed", message: expect.stringContaining("step ticket failed: the app said no") } });
  });
});

describe("after an update, when the saved bytes can't be resumed", () => {
  it("runs the program again from the top, answers every call it already made from the journal, and waits where it was", async () => {
    const { exec, calls } = fakeExecutors();
    const journal: Journal = new Map();
    const first = waiting(await startScript(TRIAGE, ARGS, { exec, journal }));
    const second = waiting(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "bug" }, ARGS, { exec, journal }));
    // The update: the bytes are from a build this server no longer runs. The journal is kept as JSON beside them.
    const kept: Journal = new Map(Object.entries(JSON.parse(JSON.stringify(Object.fromEntries(journal))) as Record<string, JournalEntry>));
    const before = calls.length;
    const answers = Object.fromEntries(second.waiting.map((one) => [one.slot, `summary ${one.slot}`]));
    expect(await replayScript(TRIAGE, ARGS, answers, { exec, journal: kept })).toEqual({ status: "done", output: { route: "bug", filed: ["LIN-1", "LIN-2"] } });
    expect(calls.slice(before).map((call) => call.what)).toEqual(["linear/LINEAR_CREATE_ISSUE", "linear/LINEAR_CREATE_ISSUE", "notes/triage.md"]);
    expect(count(calls, "GMAIL_FETCH_EMAILS")).toBe(1);
  });

  it("replays a failure the program caught as the same failure, without running the step again", async () => {
    const { exec, calls } = fakeExecutors({ failTool: "LINEAR_CREATE_ISSUE" });
    const source = `let note
      try { await step.app("ticket", { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: {} }) } catch (error) { note = "unfiled" }
      const ok = await ask.ai("confirm", { prompt: "Fine?" })
      return { note, ok }`;
    const journal: Journal = new Map();
    const first = waiting(await startScript(source, ARGS, { exec, journal }));
    expect(journal.get("ticket#1")).toMatchObject({ ok: false, error: "the app said no" });
    expect(await replayScript(source, ARGS, { [first.waiting[0]!.slot]: "yes" }, { exec, journal })).toEqual({ status: "done", output: { note: "unfiled", ok: "yes" } });
    expect(count(calls, "LINEAR_CREATE_ISSUE")).toBe(1);
  });

  it("replays past an open ask started before a completed sibling step", async () => {
    const { exec, calls } = fakeExecutors();
    const source = `return await Promise.all([
      ask.ai("draft", { prompt: "Draft a follow-up." }),
      step.app("send", { app: "gmail", tool: "GMAIL_SEND_EMAIL", args: { to: "a@example.com" } }),
    ])`;
    const journal: Journal = new Map();
    const first = waiting(await startScript(source, ARGS, { exec, journal }));
    expect(journal.get("draft#1")).toMatchObject({ open: true });
    expect(await replayScript(source, ARGS, { [first.waiting[0]!.slot]: "Following up." }, { exec, journal }))
      .toEqual({ status: "done", output: ["Following up.", { ok: true }] });
    expect(count(calls, "GMAIL_SEND_EMAIL")).toBe(1);
  });

  it("stops a program that takes another path on replay before any step runs again", async () => {
    const { exec, calls } = fakeExecutors();
    const journal: Journal = new Map();
    // A program that branches on the clock, and one whose arguments change: neither may do a step again on replay.
    waiting(await startScript('const pick = Date.now() % 2 === 0 ? "even" : "odd"; await step.file(pick, { path: pick + ".md", content: "x" }); return await ask.ai("ok", { prompt: "?" })', ARGS, { exec, journal }));
    const changed = new Map([...journal].map(([slot, entry]) => [slot.startsWith("even") ? slot.replace("even", "odd") : slot.replace("odd", "even"), entry]));
    expect(await replayScript('const pick = Date.now() % 2 === 0 ? "even" : "odd"; await step.file(pick, { path: pick + ".md", content: "x" }); return await ask.ai("ok", { prompt: "?" })', ARGS, {}, { exec, journal: changed }))
      .toMatchObject({ status: "failed", error: { kind: "ReplayDiverged" } });
    const sameSlot = new Map([["note#1", { asked: "different", ok: true, value: "saved" } as JournalEntry]]);
    expect(await replayScript('await step.file("note", { path: "a.md", content: "x" }); return 1', ARGS, {}, { exec, journal: sameSlot }))
      .toMatchObject({ status: "failed", error: { kind: "ReplayDiverged" } });
    expect(calls).toHaveLength(1);
  });
});

describe("confinement and limits", () => {
  it("reaches nothing but its steps: no network, files, process, dynamic code", async () => {
    const { exec, calls } = fakeExecutors();
    for (const source of ['return await fetch("https://example.com")', 'return require("fs").readFileSync("/etc/passwd")', "return process.env", 'return eval("1")', 'return new Function("return 1")()']) {
      expect((await startScript(source, ARGS, { exec, journal: new Map() })).status, source).toBe("failed");
    }
    expect(calls).toEqual([]);
  });

  it("stops a program that never ends, by its active time, and one whose turn was cancelled", async () => {
    const { exec } = fakeExecutors();
    expect(await startScript("while (true) {}", ARGS, { exec, journal: new Map(), runTimeoutMs: 200 })).toMatchObject({ status: "failed", error: { kind: "TimeoutExceeded" } });
    const cancel = new AbortController();
    const slow = fakeExecutors({ appDelayMs: 5_000 });
    const running = startScript('await step.app("slow", { app: "x", tool: "T", args: {} }); return 1', ARGS, { exec: slow.exec, journal: new Map(), signal: cancel.signal });
    setTimeout(() => cancel.abort(), 50);
    expect(await running).toEqual({ status: "cancelled" });
  });

  it("ends a run whose state is too big to save with a clear error, instead of waiting on the bot forever", async () => {
    const { exec } = fakeExecutors();
    const source = 'const all = []; for (let i = 0; i < 20; i++) all.push(await step.file("f", { path: "x", content: "y" }) + "z".repeat(10000)); await ask.ai("judge", { prompt: "?" }); return all.length';
    expect(await startScript(source, ARGS, { exec, journal: new Map(), snapshotMaxBytes: 50_000 }))
      .toMatchObject({ status: "failed", error: { kind: "SaveFailed", message: expect.stringMatching(/more than the 50000-byte limit/) } });
  });
});
