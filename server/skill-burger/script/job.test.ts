// vm.job: a long command on the cloud computer, started once in the background, checked on outside the program (so
// waiting on it costs the run no active time), and answered into the program as it ends. Nothing wakes the bot when a job
// ends, so while one runs the bot is handed a check-back, and the saved run is what keeps the job's place.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { OTHER_COMPUTER, UNKNOWN_PROCESS } from "../../cloud-computer-background.ts";
import { createExecutors, jobCommand, jobReport } from "../executors.ts";
import type { JobStatus } from "../runner.ts";
import { createScriptBurgers, type ScriptTurn } from "./burger.ts";
import { fakeExecutors, type FakeJob } from "./fake-executors.ts";
import { replayScript, startScript, type Journal } from "./run.ts";
import { createScriptRuns } from "./state.ts";

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
const tempRoot = () => { const root = mkdtempSync(join(tmpdir(), "script-job-")); roots.push(root); return root; };

function harness(options: Parameters<typeof fakeExecutors>[0] = {}) {
  const runs = createScriptRuns(tempRoot());
  const burgers = createScriptBurgers(runs);
  const fake = fakeExecutors(options);
  const turn = (signal = new AbortController().signal): ScriptTurn => ({ botId: "b1", threadId: "t1", exec: fake.exec, publish: () => {}, signal });
  const start = (source: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => burgers.start({ name: "build", source, args }, turn(signal));
  const resume = (run: string, response = "", signal?: AbortSignal) => {
    const saved = runs.take(run, "b1");
    if (!saved) throw new Error(`no saved run ${run}`);
    return burgers.resume(saved, response, turn(signal));
  };
  return { ...fake, runs, start, resume };
}

const finished = (exitCode: number, stdout = "", stderr = ""): JobStatus => ({ state: "finished", exitCode, stdout, stderr });

describe("vm.job", () => {
  it("starts the command once, hands the bot a check-back while it runs, and goes on with its output when it ends", async () => {
    const { jobs, calls, runs, start, resume } = harness();
    const PROGRAM = `const built = await vm.job("build", { label: "Build", command: "make all" })
const note = await ask.ai("summary", { prompt: "Summarize the build.", input: built.stdout })
return { exit: built.exitCode, note }`;
    const first = await start(PROGRAM, { target: "all" });
    expect(first).toMatchObject({ ok: true, status: "needs_input", steps: [{ id: "build#1", state: "handed" }], requiresInput: { type: "job", step: "build", label: "Build", resumeToken: first.run } });
    expect(first.requiresInput!.prompt).toContain("Nothing wakes you when it ends");
    expect(first.requiresInput!.prompt).toContain(`resume ${JSON.stringify(first.run)}`);
    expect(calls.filter((call) => call.kind === "job")).toEqual([{ kind: "job", what: "make all", input: { OMB_ARG_TARGET: "all" } }]);
    expect(jobs[0]!.dir).toMatch(/^[A-Za-z0-9._-]+$/);

    // Still running: the run is kept, the job never started again, and any response is ignored.
    expect(await resume(first.run, "done?")).toMatchObject({ status: "needs_input", requiresInput: { type: "job" } });
    expect(runs.has(first.run)).toBe(true);

    jobs[0]!.status = finished(0, "built 3 targets");
    expect(await resume(first.run)).toMatchObject({ status: "needs_input", steps: [{ id: "build#1", state: "done" }], requiresInput: { type: "ai_step", step: "summary", input: "built 3 targets" } });
    expect(await resume(first.run, "All three built.")).toMatchObject({ ok: true, status: "ok", output: { exit: 0, note: "All three built." } });
    expect(jobs).toHaveLength(1);
    expect(runs.has(first.run)).toBe(false);
  });

  it("finishes in one call when the job ends within the first check", async () => {
    const { start } = harness({ jobStatus: async () => finished(0, "ok\n") });
    expect(await start(`const r = await vm.job("quick", { command: "true" }); return r.stdout.trim()`)).toMatchObject({ ok: true, status: "ok", output: "ok" });
  });

  it("makes a non-zero exit or a lost job a failure the program can catch, and an uncaught one the run's end", async () => {
    const { jobs, start, resume } = harness();
    const first = await start(`const caught = []
for (const command of ["make a", "make b"]) {
  try { await vm.job("make", { command }) } catch (error) { caught.push(error.message) }
}
return caught`);
    jobs[0]!.status = finished(2, "", "boom\n");
    const second = await resume(first.run);
    expect(second).toMatchObject({ requiresInput: { type: "job" } });
    jobs[1]!.status = { state: "lost", error: "The cloud computer lost track of the job before it ended." };
    const done = await resume(first.run);
    expect(done).toMatchObject({ ok: true, status: "ok", steps: [{ id: "make#1", state: "failed" }, { id: "make#2", state: "failed" }] });
    expect(done.output).toEqual([expect.stringContaining("exit code 2: boom"), expect.stringContaining("lost track")]);

    const uncaught = harness({ jobStatus: async () => finished(1, "", "no space left") });
    expect(await uncaught.start(`await vm.job("deploy", { command: "deploy" }); return 1`)).toMatchObject({ ok: false, error: { type: "step_failed", message: expect.stringContaining("no space left") } });
  });

  it("hands the bot its ask first when an ask and a job are open together, and the response answers only the ask", async () => {
    const { jobs, start, resume } = harness();
    const first = await start(`const [built, name] = await Promise.all([vm.job("build", { command: "make" }), ask.ai("name", { prompt: "Name the release." })])
return { built: built.stdout, name }`);
    expect(first).toMatchObject({ requiresInput: { type: "ai_step", step: "name" } });
    expect(await resume(first.run, "Atlas")).toMatchObject({ status: "needs_input", requiresInput: { type: "job", step: "build" } });
    jobs[0]!.status = finished(0, "done");
    expect(await resume(first.run, "ignored")).toMatchObject({ ok: true, output: { built: "done", name: "Atlas" } });
  });

  it("never starts a job again on a replay after an update", async () => {
    const { exec, jobs } = harness();
    const journal: Journal = new Map();
    const SOURCE = `const r = await vm.job("build", { command: "make" }); return r.stdout`;
    const waiting = await startScript(SOURCE, {}, { exec, journal, runId: "r1" }, "r1");
    expect(waiting).toMatchObject({ status: "waiting", waiting: [{ type: "job", slot: "build#1", request: { processId: "bg-1-abcd0123" } }] });
    expect(journal.get("build#1")).toMatchObject({ job: { processId: "bg-1-abcd0123" } });
    const replayed = await replayScript(SOURCE, {}, { "build#1": finished(0, "built") }, { exec, journal, runId: "r1" }, "r1");
    expect(replayed).toEqual({ status: "done", output: "built" });
    expect(jobs).toHaveLength(1);
  });

  it("keeps the run when the turn is cancelled while a job is being checked", async () => {
    let check = 0;
    const { jobs, runs, start, resume } = harness({
      jobStatus: (job: FakeJob, { signal }) => (++check === 1 ? new Promise<JobStatus>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) : Promise.resolve(job.status)),
    });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const first = await start(`const r = await vm.job("build", { command: "make" }); return r.exitCode`, {}, stop.signal);
    expect(first).toMatchObject({ status: "needs_input", requiresInput: { type: "job" } });
    expect(runs.has(first.run)).toBe(true);
    jobs[0]!.status = finished(0);
    expect(await resume(first.run)).toMatchObject({ ok: true, output: 0 });
  });

  it("keeps the run, and its answer unspent, when the turn is cancelled while the bot answers an ask beside a job", async () => {
    let cancelling: AbortController | undefined;
    const { jobs, runs, start, resume } = harness({ jobStatus: async (job) => { cancelling?.abort(); return job.status; } });
    const first = await start(`const [built, name] = await Promise.all([vm.job("build", { command: "make" }), ask.ai("name", { prompt: "Name it." })])
return { built: built.exitCode, name }`);
    expect(first).toMatchObject({ requiresInput: { type: "ai_step" } });
    cancelling = new AbortController();
    expect(await resume(first.run, "Atlas", cancelling.signal)).toMatchObject({ status: "needs_input", requiresInput: { type: "ai_step", step: "name" } });
    expect(runs.has(first.run)).toBe(true);
    cancelling = undefined;
    expect(await resume(first.run, "Atlas")).toMatchObject({ requiresInput: { type: "job" } });
    jobs[0]!.status = finished(0);
    expect(await resume(first.run)).toMatchObject({ ok: true, output: { built: 0, name: "Atlas" } });
  });

  it("fails a start the cloud computer refused, once", async () => {
    const { calls, jobs, start } = harness();
    expect(await start(`await vm.job("build", { command: "refuse" }); return 1`)).toMatchObject({ ok: false, error: { type: "step_failed", message: expect.stringContaining("no cloud computer") } });
    expect(calls.filter((call) => call.kind === "job")).toHaveLength(1);
    expect(jobs).toHaveLength(0);
  });
});

describe("a job on the cloud computer", () => {
  const sh = (script: string, home: string) => {
    try {
      return { code: 0, stdout: execFileSync("sh", ["-c", script], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
    } catch (error) {
      const failed = error as { status: number; stdout: string; stderr: string };
      return { code: failed.status, stdout: failed.stdout, stderr: failed.stderr };
    }
  };

  it("leaves its exit code and output on disk, and reports them as its own both at its end and when read back later", () => {
    const home = tempRoot();
    const ran = sh(jobCommand("r1-build_1-0a1b2c3d", `echo "hi $OMB_ARG_WHO"; echo 'it'"'"'s bad' >&2; exit 3`, { OMB_ARG_WHO: "a'b" }), home);
    expect(ran).toEqual({ code: 3, stdout: "hi a'b\n", stderr: "it's bad\n" });
    expect(sh(jobReport("r1-build_1-0a1b2c3d"), home)).toEqual(ran);
    expect(sh(jobReport("never-started"), home)).toMatchObject({ code: 254, stderr: expect.stringContaining("left no exit code") });
    expect(() => jobReport("../escape")).toThrow();
  });

  it("asks the disk how a job ended once the cloud computer has forgotten it, and refuses a VM desktop", async () => {
    const seen: string[] = [];
    let vmDesktop = false;
    let replaced = false;
    const exec = createExecutors({
      botId: "b1", cwd: tempRoot(),
      async internal(_kind, path, body) {
        const params = (body as { params?: { name: string; arguments: Record<string, unknown> } }).params;
        seen.push(params ? `${params.name}${params.arguments.background ? " (background)" : ""}` : path);
        if (path === "/api/internal/vm-exec") return vmDesktop ? { ok: true, body: { exitCode: 0 } } : { ok: false, status: 409, body: { code: "no_vm_for_turn" } };
        if (params?.name === "exec" && params.arguments.background) return { ok: true, body: { result: { content: [{ type: "text", text: JSON.stringify({ processId: "bg-9-0a1b2c3d", status: "running" }) }] } } };
        if (params?.name === "exec_status") return { ok: true, body: { result: { isError: true, content: [{ type: "text", text: replaced ? OTHER_COMPUTER : UNKNOWN_PROCESS }] } } };
        // The new computer has no folder for the job: its report says so.
        if (replaced) return { ok: true, body: { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, exitCode: 254, stdout: "", stderr: "skill-burger: the job left no exit code\n" }) }] } } };
        return { ok: true, body: { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, exitCode: 4, stdout: "half", stderr: "disk full" }) }] } } };
      },
    });
    const signal = new AbortController().signal;
    expect(await exec.job!.start({ command: "make", dir: "r1-build", env: {}, signal })).toEqual({ ok: true, processId: "bg-9-0a1b2c3d" });
    expect(await exec.job!.status({ processId: "bg-9-0a1b2c3d", dir: "r1-build", waitSeconds: 0, signal })).toEqual({ state: "finished", exitCode: 4, stdout: "half", stderr: "disk full" });
    expect(seen).toEqual(["/api/internal/vm-exec", "exec (background)", "exec_status", "exec"]);
    // Started on a computer since replaced: lost, never left waiting.
    replaced = true;
    expect(await exec.job!.status({ processId: "bg-9-0a1b2c3d", dir: "r1-build", waitSeconds: 0, signal })).toMatchObject({ state: "lost" });
    vmDesktop = true;
    expect(await exec.job!.start({ command: "make", dir: "r1-build", env: {}, signal })).toMatchObject({ ok: false, error: expect.stringContaining("VM desktop") });
  });
});
