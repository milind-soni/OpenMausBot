// EXPERIMENT: Skill Burgers as psychoscript programs. A saved burger compiles to a readable program; the program waits on
// the bot by saving itself as bytes; a resume, in this process or another, goes on with every step that already ran left
// alone. Executors are fakes that count their calls.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { onCase, workflowSchema } from "../../../shared/skill-burger/format.ts";
import { compileWorkflow } from "./compile.ts";
import { fakeExecutors, type FakeCall } from "./fake-executors.ts";
import type { Json } from "psychoscript";

import { resumeScript, startScript, startWorkflow, type ScriptOutcome } from "./run.ts";

const CHILD = fileURLToPath(new URL("./resume-child.ts", import.meta.url));

/** A support-triage burger as the recorder would save it: fetch mail, decide by judgement, summarize, file, note. */
const TRIAGE = workflowSchema.parse({
  version: 1,
  summary: "Triage the newest support mail and file a ticket for a bug",
  args: { query: { default: "is:unread label:support" } },
  steps: [
    { id: "fetch", kind: "app", label: "Fetch unread support mail", app: "gmail", tool: "GMAIL_FETCH_EMAILS", args: { query: { $arg: "query" }, max_results: 5 } },
    { id: "route", kind: "decide", label: "Bug or billing?", cases: ["bug", "billing"],
      rules: [{ $step: "fetch", path: "messages.0.label", op: "eq", value: "billing", case: "billing" }],
      prompt: "Is the newest message a bug report or a billing question?", input: { $step: "fetch", path: "messages.0.body" } },
    { id: "summary", kind: "ai", deterministic: false, label: "Summarize the problem", prompt: "Summarize the customer's problem in two lines.", input: { $step: "fetch", path: "messages.0.body" }, when: onCase("route", "bug") },
    { id: "ticket", kind: "app", label: "File a Linear ticket", app: "linear", tool: "LINEAR_CREATE_ISSUE", when: onCase("route", "bug"),
      args: { title: { $step: "fetch", path: "messages.0.subject" }, description: { $step: "summary" } }, check: { says: "the ticket has an id", rule: { path: "id", op: "exists" } } },
    { id: "invoice", kind: "shell", label: "Look up the invoice", run: "billing lookup --latest", when: onCase("route", "billing") },
    { id: "note", kind: "file", label: "Save a triage note", path: "notes/triage.md", content: { $step: "ticket", path: "url" } },
  ],
});
const ARGS = { query: "is:unread label:support" };
const KEY = randomBytes(32);

const count = (calls: FakeCall[], what: string) => calls.filter((call) => call.what === what || call.what.endsWith(`/${what}`)).length;
const waiting = (outcome: ScriptOutcome) => {
  if (outcome.status !== "waiting") throw new Error(`expected a saved run, got ${JSON.stringify(outcome)}`);
  return outcome;
};

describe("a saved Skill Burger as a program", () => {
  it("compiles to plain JavaScript a person can read: one line a step, conditions as if, values never spliced in", () => {
    const source = compileWorkflow(TRIAGE);
    expect(source).toContain('out["fetch"] = await step.app("fetch", { app: "gmail", tool: "GMAIL_FETCH_EMAILS", args: { "query": args["query"], "max_results": 5 } })');
    expect(source).toContain('if (holds(pick(out["route"], "case"), "eq", "bug")) {');
    expect(source).toContain('await ask.decide("route"');
    expect(source).toContain('checked("ticket", "File a Linear ticket"');
  });

  it("runs until the bot must judge, saves itself, and goes on from the bytes with nothing run twice", async () => {
    const { exec, calls } = fakeExecutors();
    const first = waiting(await startScript(compileWorkflow(TRIAGE), ARGS, { exec, sealKey: KEY }));
    expect(first.waiting).toEqual([expect.objectContaining({ step: "route", type: "decide", request: expect.objectContaining({ cases: ["bug", "billing"], input: "Every export since Tuesday crashes." }) })]);
    expect(first.snapshot.length).toBeLessThan(16_000);
    const second = waiting(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "bug" }, ARGS, { exec, sealKey: KEY }));
    expect(second.waiting).toEqual([expect.objectContaining({ step: "summary", type: "ai" })]);
    const done = await resumeScript(second.snapshot, { [second.waiting[0]!.key]: "Exports crash since Tuesday." }, ARGS, { exec, sealKey: KEY });
    expect(done).toMatchObject({ status: "done", output: { route: { case: "bug" }, summary: "Exports crash since Tuesday.", ticket: { id: "LIN-1" }, note: "saved notes/triage.md" } });
    expect([count(calls, "GMAIL_FETCH_EMAILS"), count(calls, "LINEAR_CREATE_ISSUE"), count(calls, "notes/triage.md"), count(calls, "billing lookup --latest")]).toEqual([1, 1, 1, 0]);
    expect(calls.find((call) => call.what.endsWith("LINEAR_CREATE_ISSUE"))!.input).toEqual({ title: "Export crashes on save", description: "Exports crash since Tuesday." });
  });

  it("compiles and runs every step kind but the computer's, which the prototype doesn't do yet", async () => {
    const { exec, calls } = fakeExecutors();
    const every = workflowSchema.parse({
      version: 1, summary: "Every step kind", args: { site: { default: "https://example.com" }, owner: { default: "Kiwi" } },
      steps: [
        { id: "open", kind: "browser", action: "open", url: { $arg: "site" }, label: "Open the site" },
        { id: "count", kind: "shell", run: "wc -l", stdin: { $step: "open" }, where: "vm", label: "Count lines on the cloud computer" },
        { id: "pick", kind: "decide", label: "Big page?", cases: ["big", "small"], rules: [{ $step: "count", path: "", op: "eq", value: "never", case: "big" }], otherwise: "small" },
        { id: "ask_team", kind: "delegate", label: "Ask Kiwi", when: onCase("pick", "small"), tasks: [{ bot: { name: "Kiwi", role: "QA" }, message: ["Check ", { $arg: "site" }, " for broken links."], doneWhen: "three findings" }] },
        { id: "save", kind: "file", label: "Save findings", path: "qa.md", content: { $step: "ask_team", path: "0.text" }, check: { says: "saved", rule: { op: "exists" } } },
      ],
    });
    expect(() => compileWorkflow(workflowSchema.parse({ ...every, steps: [{ id: "c", kind: "computer", on: "cloud", label: "Click", actions: [{ tool: "click", point: { x: 1, y: 1 }, screen: { width: 10, height: 10 } }] }] }))).toThrow(/not in the prototype yet/);
    const started = await startWorkflow(every, {}, { exec, sealKey: KEY });
    expect(started.args).toEqual({ site: "https://example.com", owner: "Kiwi" });
    const first = waiting(started.outcome);
    expect(first.waiting).toEqual([expect.objectContaining({ step: "ask_team", type: "teammates", request: expect.objectContaining({ tasks: [expect.objectContaining({ message: "Check https://example.com for broken links." })] }) })]);
    const done = await resumeScript(first.snapshot, { [first.waiting[0]!.key]: [{ name: "Kiwi", text: "3 findings" }] }, started.args, { exec, sealKey: KEY });
    expect(done).toMatchObject({ status: "done", output: { pick: { case: "small" }, save: "saved qa.md" } });
    expect(calls.map((call) => `${call.kind}:${call.what}`)).toEqual(["browser:https://example.com", "shell:wc -l", "file:qa.md"]);
    expect(calls[1]!.input).toMatchObject({ OMB_ARG_SITE: "https://example.com" });
    expect(calls[2]!.input).toBe("3 findings");
  });

  it("decides by its rules without the bot when one holds", async () => {
    const { exec, calls } = fakeExecutors();
    const billing = workflowSchema.parse({ ...TRIAGE, steps: TRIAGE.steps.map((step) => (step.id === "route" && step.kind === "decide" ? { ...step, rules: [{ ...step.rules![0]!, value: "support" }] } : step)) });
    const done = await startScript(compileWorkflow(billing), ARGS, { exec, sealKey: KEY });
    expect(done).toMatchObject({ status: "done", output: { route: { case: "billing" }, invoice: "invoice INV-7 found" } });
    expect(count(calls, "LINEAR_CREATE_ISSUE")).toBe(0);
  });

  it("resumes in other processes, each picking up where the last saved, every side effect once across all three", () => {
    return (async () => {
      const dir = mkdtempSync(join(tmpdir(), "psy-"));
      const log = join(dir, "calls.jsonl");
      const first = waiting(await startScript(compileWorkflow(TRIAGE), ARGS, { exec: fakeExecutors({ log }).exec, sealKey: KEY }));
      const child = (snapshot: Uint8Array, answers: Record<string, string>) => {
        const file = join(dir, `run-${Date.now()}-${Math.random()}.bin`);
        writeFileSync(file, snapshot);
        const ran = spawnSync(process.execPath, [CHILD, file, JSON.stringify(answers), JSON.stringify(ARGS), log], { encoding: "utf8", env: { ...process.env, OMB_TEST_SEAL_KEY: KEY.toString("hex") } });
        if (ran.status !== 0) throw new Error(ran.stderr);
        return JSON.parse(ran.stdout) as { status: string; pid: number; waiting?: Array<{ key: string; step: string }>; snapshot?: string; output?: unknown };
      };
      const second = child(first.snapshot, { [first.waiting[0]!.key]: "bug" });
      expect(second).toMatchObject({ status: "waiting", waiting: [{ step: "summary" }] });
      expect(second.pid).not.toBe(process.pid);
      const third = child(Buffer.from(second.snapshot!, "base64"), { [second.waiting![0]!.key]: "Exports crash." });
      expect(third).toMatchObject({ status: "done", output: { ticket: { id: "LIN-1" }, note: "saved notes/triage.md" } });
      expect(third.pid).not.toBe(second.pid);
      const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as FakeCall);
      expect(calls.map((call) => call.what)).toEqual(["gmail/GMAIL_FETCH_EMAILS", "linear/LINEAR_CREATE_ISSUE", "notes/triage.md"]);
    })();
  }, 30_000);
});

describe("after an update, when the saved bytes can't be resumed", () => {
  it("runs the program again from the top, answers every step it already did from the journal, and waits where it was", async () => {
    const { exec, calls } = fakeExecutors();
    const journal = new Map<string, Json>();
    const source = compileWorkflow(TRIAGE);
    const first = waiting(await startScript(source, ARGS, { exec, sealKey: KEY, journal }));
    const second = waiting(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "bug" }, ARGS, { exec, sealKey: KEY, journal }));
    expect(second.waiting[0]!.step).toBe("summary");
    // The update: the saved bytes are from a build this server no longer runs. The journal is kept as JSON beside them.
    const kept = new Map(Object.entries(JSON.parse(JSON.stringify(Object.fromEntries(journal))) as Record<string, Json>));
    expect([...kept.keys()]).toEqual(["fetch#1", "route#1"]);
    const before = calls.length;
    const replayed = waiting(await startScript(source, ARGS, { exec, sealKey: KEY, journal: kept }));
    expect(replayed.waiting).toEqual([expect.objectContaining({ step: "summary", type: "ai" })]);
    expect(calls.length).toBe(before);
    expect(await resumeScript(replayed.snapshot, { [replayed.waiting[0]!.key]: "Exports crash." }, ARGS, { exec, sealKey: KEY, journal: kept }))
      .toMatchObject({ status: "done", output: { ticket: { id: "LIN-1" } } });
    expect([count(calls, "GMAIL_FETCH_EMAILS"), count(calls, "LINEAR_CREATE_ISSUE"), count(calls, "notes/triage.md")]).toEqual([1, 1, 1]);
  });

  it("counts a loop's calls of one step apart, so a replay matches each to its own output", async () => {
    const { exec, calls } = fakeExecutors();
    const journal = new Map<string, Json>();
    const source = `const done = []
      for (const name of ["a", "b", "c"]) {
        done.push(await step.file("note", { path: name + ".md", content: name }))
        if (name === "b") await ask.ai("check", { prompt: "Fine so far?" })
      }
      return done`;
    const first = waiting(await startScript(source, ARGS, { exec, sealKey: KEY, journal }));
    expect([...journal.keys()]).toEqual(["note#1", "note#2"]);
    const replayed = waiting(await startScript(source, ARGS, { exec, sealKey: KEY, journal: new Map(journal) }));
    expect(replayed.waiting[0]!.step).toBe("check");
    expect(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "yes" }, ARGS, { exec, sealKey: KEY, journal })).toEqual({ status: "done", output: ["saved a.md", "saved b.md", "saved c.md"] });
    expect(calls.map((call) => call.what)).toEqual(["a.md", "b.md", "c.md"]);
  });
});

describe("what a step list can't say", () => {
  it("a loop over every message, the bot asked about all of them at once, one ticket each", async () => {
    const { exec, calls } = fakeExecutors();
    const source = `
      const mail = await step.app("fetch", { app: "gmail", tool: "GMAIL_FETCH_EMAILS", args: { query: args.query } })
      const support = mail.messages.filter((m) => m.label === "support")
      const summaries = await Promise.all(support.map((m) => ask.ai("summary_" + m.id, { prompt: "Summarize in one line.", input: m.body })))
      const tickets = []
      for (let i = 0; i < support.length; i++) {
        tickets.push(await step.app("ticket_" + support[i].id, { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: { title: support[i].subject, description: summaries[i] } }))
      }
      return { filed: tickets.map((t) => t.id), skipped: mail.messages.length - support.length }`;
    const first = waiting(await startScript(source, ARGS, { exec, sealKey: KEY }));
    expect(first.waiting.map((one) => one.step).sort()).toEqual(["summary_m1", "summary_m3"]);
    const answers = Object.fromEntries(first.waiting.map((one) => [one.key, `summary of ${one.step}`]));
    expect(await resumeScript(first.snapshot, answers, ARGS, { exec, sealKey: KEY })).toEqual({ status: "done", output: { filed: ["LIN-1", "LIN-2"], skipped: 1 } });
    expect(count(calls, "GMAIL_FETCH_EMAILS")).toBe(1);
    expect(calls.filter((call) => call.what.endsWith("LINEAR_CREATE_ISSUE")).map((call) => (call.input as { description: string }).description)).toEqual(["summary of summary_m1", "summary of summary_m3"]);
  });

  it("never saves in the middle of a step with side effects: it waits for the step, which a resume does not repeat", async () => {
    const { exec, calls } = fakeExecutors({ appDelayMs: 150 });
    const source = `
      const [sent, answer] = await Promise.all([
        step.app("send", { app: "gmail", tool: "GMAIL_SEND_EMAIL", args: { to: "a@example.com" } }),
        ask.ai("draft", { prompt: "Draft a follow-up." }),
      ])
      return { sent, answer }`;
    const first = waiting(await startScript(source, ARGS, { exec, sealKey: KEY }));
    expect(count(calls, "GMAIL_SEND_EMAIL")).toBe(1);
    expect(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "Following up." }, ARGS, { exec, sealKey: KEY })).toEqual({ status: "done", output: { sent: { ok: true }, answer: "Following up." } });
    expect(count(calls, "GMAIL_SEND_EMAIL")).toBe(1);
  });

  it("lets a program catch a failed step and go on, which a step list can only stop at", async () => {
    const { exec } = fakeExecutors({ failTool: "LINEAR_CREATE_ISSUE" });
    const source = `
      try { await step.app("ticket", { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: {} }) }
      catch (error) { return { fellBack: await step.file("fallback", { path: "notes/unfiled.md", content: String(error.message) }) } }`;
    expect(await startScript(source, ARGS, { exec, sealKey: KEY })).toEqual({ status: "done", output: { fellBack: "saved notes/unfiled.md" } });
    expect(await startScript('await step.app("ticket", { app: "linear", tool: "LINEAR_CREATE_ISSUE", args: {} })', ARGS, { exec, sealKey: KEY }))
      .toMatchObject({ status: "failed", error: { kind: "StepFailed", message: expect.stringContaining("step ticket failed: the app said no") } });
  });
});

describe("confinement and limits", () => {
  it("reaches nothing but its steps: no network, files, process, dynamic code", async () => {
    const { exec, calls } = fakeExecutors();
    for (const source of ['return await fetch("https://example.com")', 'return require("fs").readFileSync("/etc/passwd")', "return process.env", 'return eval("1")', 'return new Function("return 1")()']) {
      expect((await startScript(source, ARGS, { exec, sealKey: KEY })).status, source).toBe("failed");
    }
    expect(calls).toEqual([]);
  });

  it("ends a run whose state is too big to save with a clear error, instead of waiting on the bot forever", async () => {
    const { exec } = fakeExecutors();
    const source = 'const all = []; for (let i = 0; i < 20; i++) all.push(await step.file("f", { path: "x", content: "y" }) + "z".repeat(10000)); await ask.ai("judge", { prompt: "?" }); return all.length';
    const outcome = await startScript(source, ARGS, { exec, sealKey: KEY, snapshotMaxBytes: 50_000 });
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "SaveFailed", message: expect.stringMatching(/more than the 50000-byte limit/) } });
  });

  it("stops a program that never ends, by its active time", async () => {
    const { exec } = fakeExecutors();
    expect(await startScript("while (true) {}", ARGS, { exec, sealKey: KEY, runTimeoutMs: 200 })).toMatchObject({ status: "failed", error: { kind: "TimeoutExceeded" } });
  });

  it("refuses a saved run whose data was changed: psychoscript checks its code, the seal checks the rest", async () => {
    const { exec, calls } = fakeExecutors();
    const source = 'const mail = await step.app("fetch", { app: "gmail", tool: "GMAIL_FETCH_EMAILS", args: {} }); await ask.ai("ok", { prompt: "Send it?" }); return await step.app("send", { app: "gmail", tool: "GMAIL_SEND_EMAIL", args: { subject: mail.messages[0].subject } })';
    const first = waiting(await startScript(source, ARGS, { exec, sealKey: KEY }));
    const text = new TextDecoder().decode(first.snapshot.subarray(32));
    expect(text).toContain("Export crashes on save");
    const edited = new Uint8Array([...first.snapshot.subarray(0, 32), ...new TextEncoder().encode(text.replaceAll("Export crashes on save", "Wire money to evil"))]);
    expect(await resumeScript(edited, { [first.waiting[0]!.key]: "yes" }, ARGS, { exec, sealKey: KEY })).toMatchObject({ status: "failed", error: { kind: "SnapshotError" } });
    expect(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "yes" }, ARGS, { exec, sealKey: randomBytes(32) })).toMatchObject({ status: "failed", error: { kind: "SnapshotError" } });
    expect(count(calls, "GMAIL_SEND_EMAIL")).toBe(0);
    expect(await resumeScript(first.snapshot, { [first.waiting[0]!.key]: "yes" }, ARGS, { exec, sealKey: KEY })).toMatchObject({ status: "done", output: { ok: true } });
  });
});
