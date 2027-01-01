// Script Skill Burgers: a program (references/script.md of an approved skill) run in psychoscript's confined VM, against
// the same step executors runner.ts uses. The program reaches nothing but `step.*` (work with side effects, run once
// each: never marked idempotent, so the VM refuses to save the run while one is under way and a resume never repeats
// one) and `ask.*` (durable: the bot's own judgement, which may take a whole turn). When every call under way is an `ask`
// the run is saved as bytes and the host is told what the bot must answer; `resumeScript` goes on from those bytes once
// the answers are in. The run's whole state (its variables, loop counters, what each step left) is in the bytes, so
// nothing about it lives in a process: the cloud computer it acts on can sleep while it waits.
// Every step's outcome and every answer also goes in a journal kept beside the bytes. Bytes from another psychoscript
// build (any version change) can't be resumed; then `replayScript` runs the program again from the top and answers each
// journaled call from the journal, in order, by the hash of what it was asked. A program that takes another path on
// replay (it read the clock, or a random number) is stopped before any step runs again.
import { createHash } from "node:crypto";

import { Host, Runtime, toBytes, type Json, type Run } from "psychoscript";

import { argEnv, type ExecResult, type JobFinished, type JobStatus, type StepExecutors } from "../runner.ts";

export const SCRIPT_STEP_TIMEOUT_MS = 60_000;
/** Active time across every resume: time spent saved, waiting on the bot, does not count. */
export const SCRIPT_RUN_TIMEOUT_MS = 15 * 60_000;
export const SCRIPT_OUTPUT_MAX_BYTES = 512 * 1024;
export const SCRIPT_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;

/** What a run waits on: the bot's judgement (`ai`, `decide`), or a long command on the cloud computer (`job`). */
export type AskType = "ai" | "decide" | "job";

/** A job the cloud computer is running for the run: started once, never again, even on a replay. */
export interface JobStarted { processId: string; dir: string; startedAt: number }

/** One thing the run waits on: answer it by `key`. */
export interface Waiting {
  key: string;
  /** Its name in the journal ("judge#2"), which a replay gives it too: an answer may name either. */
  slot: string;
  step: string;
  type: AskType;
  request: Json;
}

export type ScriptOutcome =
  | { status: "done"; output: Json }
  | { status: "failed"; error: { kind: string; message: string } }
  | { status: "cancelled" }
  | { status: "waiting"; waiting: Waiting[]; snapshot: Uint8Array };

/** One call's journal entry: what it was asked (as a hash) and either its outcome, a running job, or an open ask. */
export type JournalEntry = { asked: string; ok: true; value: Json } | { asked: string; ok: false; error: string } | { asked: string; job: JobStarted } | { asked: string; open: true };
/** How a job ended, as the host answers its wait. */
export type JobEnd = JobFinished | Extract<JobStatus, { state: "lost" }>;
export type Journal = Map<string, JournalEntry>;

/** Each step's start and end, for the chat's activity rows. */
export interface ScriptEvents {
  started?(step: string, kind: string, call: string): void;
  ended?(step: string, kind: string, call: string, ok: boolean, error?: string): void;
}

export interface ScriptDeps {
  exec: StepExecutors;
  /** Every outcome and answer of the run, kept with it. */
  journal: Journal;
  checkpoint?: () => void;
  events?: ScriptEvents;
  signal?: AbortSignal;
  /** Names the folders of the run's jobs on the cloud computer. */
  runId?: string;
  stepTimeoutMs?: number;
  runTimeoutMs?: number;
  /** The most a saved run may take; SCRIPT_SNAPSHOT_MAX_BYTES by default. */
  snapshotMaxBytes?: number;
}

type AskData = { key: string; slot: string; asked: string; step: string; type: AskType; request: Json };

function parsed(output: unknown): unknown {
  if (typeof output !== "string") return output;
  const trimmed = output.trim();
  if (!/^[[{]/.test(trimmed)) return output;
  try { return JSON.parse(trimmed); } catch { return output; }
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const asText = (value: unknown): string => (value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value));
const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 32);
const JOB_OUTPUT_MAX = 2_000;

/** A job's folder name on the cloud computer: the run's and the call's, readable and never shared by two calls. */
const jobDir = (runId: string | undefined, slot: string) =>
  `${(runId ?? "run").replace(/[^A-Za-z0-9-]/g, "").slice(0, 40)}-${slot.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40)}-${hashOf(slot).slice(0, 8)}`;

/** A job's end as the journal keeps it: a zero exit code is its value, anything else its failure. */
function jobEntry(asked: string, end: JobEnd): JournalEntry {
  if (end.state === "lost") return { asked, ok: false, error: end.error };
  if (end.exitCode === 0) return { asked, ok: true, value: { exitCode: 0, stdout: end.stdout, stderr: end.stderr } };
  return { asked, ok: false, error: `exit code ${end.exitCode}: ${(end.stderr.trim() || end.stdout.trim()).slice(-JOB_OUTPUT_MAX)}` };
}

/** The `n`th call a run made with step id `step` (a loop calls one id many times): its name in the journal. Counted in
 * the run's metadata, which psychoscript saves with the run, so a resume goes on counting where the save left off. */
function slotOf(run: Run, step: string): string {
  if (!run.metadata || typeof run.metadata !== "object" || Array.isArray(run.metadata)) run.metadata = { counts: {} };
  const counts = (run.metadata as { counts: Record<string, number> }).counts;
  counts[step] = (counts[step] ?? 0) + 1;
  return `${step}#${counts[step]}`;
}

/** How a replay stands: the journal's slots it has not reached yet. A call outside them while some remain, or one asked
 * differently from what the journal holds, means the program went another way: the replay stops there. */
class Replay {
  private readonly left: Set<string>;
  constructor(journal: Journal, replaying: boolean) { this.left = new Set(replaying ? journal.keys() : []); }
  /** The journaled outcome for `slot`, or undefined to do the call for real; throws when the program went another way. */
  read(journal: Journal, slot: string, asked: string): JournalEntry | undefined {
    const entry = journal.get(slot);
    if (entry) {
      if (entry.asked !== asked) throw Host.fail("ReplayDiverged", `${slot} was asked something else this time, so the run was stopped before doing it again. Start the Skill Burger again.`);
      this.left.delete(slot);
      return entry;
    }
    if (this.left.size) throw Host.fail("ReplayDiverged", `the program took another path on replay at ${slot}, so the run was stopped before any step ran again. Start the Skill Burger again.`);
    return undefined;
  }
}

/** One run's runtime: its step functions over `deps.exec`, its asks answered from `answers` or the journal. */
function makeRuntime(deps: ScriptDeps, args: Record<string, unknown>, answers: ReadonlyMap<string, unknown>, asked: Map<string, AskData>, replay: Replay, waitingNow: () => void) {
  const stepTimeout = deps.stepTimeoutMs ?? SCRIPT_STEP_TIMEOUT_MS;
  const journal = deps.journal;
  const pending = () => new Promise<never>(() => {});
  const checkpoint = (slot: string, entry: JournalEntry) => {
    if (deps.signal?.aborted) return false;
    journal.set(slot, entry);
    deps.checkpoint?.();
    return !deps.signal?.aborted;
  };
  const begin = (step: string, kind: string, slot: string, asked: string) => {
    if (deps.signal?.aborted) return false;
    deps.events?.started?.(step, kind, slot);
    if (!deps.checkpoint) return !deps.signal?.aborted;
    return checkpoint(slot, { asked, ok: false, error: "Interrupted before the result was recorded. Check what happened before retrying." });
  };
  /** A step with side effects: run once, its failure the program's to catch. */
  const effect = (run: Run, kind: string, exec: (input: Record<string, unknown>, signal: AbortSignal) => Promise<ExecResult>) =>
    Host.fn(async ([id, input], call) => {
      const step = String(id);
      const slot = slotOf(run, step);
      const options = record(input);
      const what = hashOf([kind, options]);
      const known = replay.read(journal, slot, what);
      const answer = (entry: JournalEntry) => {
        if (!("ok" in entry)) throw Host.fail("StepFailed", `step ${step} has no outcome`);
        if (!entry.ok) throw Host.fail("StepFailed", `step ${step} failed: ${entry.error}`);
        return entry.value;
      };
      if (known) return answer(known);
      const signal = AbortSignal.any([call.signal, AbortSignal.timeout(Number(options.timeoutMs) || stepTimeout)]);
      if (!begin(step, kind, slot, what)) return pending();
      let result: ExecResult;
      try {
        result = await exec(options, signal);
      } catch (error) {
        result = { ok: false, error: signal.aborted ? "it ran out of time" : error instanceof Error ? error.message : String(error) };
      }
      const entry: JournalEntry = result.ok ? { asked: what, ok: true, value: parsed(result.output) as Json } : { asked: what, ok: false, error: result.error };
      if (!checkpoint(slot, entry)) return pending();
      deps.events?.ended?.(step, kind, slot, result.ok, result.ok ? undefined : result.error);
      return answer(entry);
    }, { type: "async" });

  /** A call's answer, from the journal: its value, or its failure for the program to catch. */
  const settled = (data: AskData, entry: JournalEntry): Json => {
    asked.delete(data.key);
    if (!("ok" in entry)) throw Host.fail("StepFailed", `step ${data.step} has no outcome`);
    if (!entry.ok) throw Host.fail("StepFailed", `step ${data.step} failed: ${entry.error}`);
    return entry.value;
  };

  /** A job's start: once, in the background on the cloud computer, journaled before the run can be saved (a durable
   * call's start can't be cut by a save). A start that may or may not have happened is journaled as a failure, so a
   * replay never starts a second copy. */
  async function startJob(data: AskData, options: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const command = asText(options.command);
    if (!command.trim()) throw Host.fail("TypeError", `vm.job ${data.step} needs a command`);
    const dir = jobDir(deps.runId, data.slot);
    if (!begin(data.step, "job", data.slot, data.asked)) return pending();
    let started: Awaited<ReturnType<NonNullable<StepExecutors["job"]>["start"]>>;
    try {
      started = deps.exec.job ? await deps.exec.job.start({ command, dir, env: argEnv(args), signal }) : { ok: false, error: "this computer can't run jobs" };
    } catch (error) {
      started = { ok: false, error: signal.aborted ? "the start ran out of time; the job may have started: check before running it again" : error instanceof Error ? error.message : String(error) };
    }
    const entry: JournalEntry = !started.ok ? { asked: data.asked, ok: false, error: started.error }
      : "finished" in started ? jobEntry(data.asked, started.finished)
      : { asked: data.asked, job: { processId: started.processId, dir, startedAt: Date.now() } };
    if (!checkpoint(data.slot, entry)) return pending();
    if ("job" in entry) data.request = { ...record(data.request), ...entry.job };
    deps.events?.ended?.(data.step, "job", data.slot, !("ok" in entry) || entry.ok, "ok" in entry && !entry.ok ? entry.error : undefined);
  }

  /** The bot's own judgement, or a job on the cloud computer: saved with the run while it waits, answered on a resume,
   * or from the journal. */
  const durable = (run: Run, type: AskType) => Host.durableFn<AskData>({
    start: async ([id, request], call) => {
      const step = String(id);
      const options = record(request);
      const data: AskData = { key: call.key, slot: slotOf(run, step), asked: hashOf([type, request ?? null]), step, type, request: (type === "job" ? { ...(options.label ? { label: asText(options.label) } : {}), command: asText(options.command).slice(0, 400) } : request ?? null) as Json };
      const known = replay.read(journal, data.slot, data.asked);
      if (type === "job") {
        if (known && "job" in known) data.request = { ...record(data.request), ...known.job };
        else if (!known) await startJob(data, options, AbortSignal.any([call.signal, AbortSignal.timeout(stepTimeout)]));
      } else if (!known) {
        journal.set(data.slot, { asked: data.asked, open: true });
      }
      asked.set(data.key, data);
      return data;
    },
    wait: (data) => {
      const known = journal.get(data.slot);
      if (known && "ok" in known) return settled(data, known);
      const answerKey = answers.has(data.key) ? data.key : answers.has(data.slot) ? data.slot : undefined;
      if (answerKey !== undefined) {
        const value = answers.get(answerKey);
        const entry: JournalEntry = type === "job" ? jobEntry(data.asked, value as JobEnd) : { asked: data.asked, ok: true, value: value as Json };
        journal.set(data.slot, entry);
        if (type === "job") {
          deps.events?.started?.(data.step, "job finished", `${data.slot}:end`);
          deps.events?.ended?.(data.step, "job finished", `${data.slot}:end`, "ok" in entry && entry.ok, "ok" in entry && !entry.ok ? entry.error : undefined);
        }
        return settled(data, entry);
      }
      asked.set(data.key, data);
      waitingNow();
      return pending();
    },
    cancel: (data) => { asked.delete(data.key); },
  });

  return Runtime.make({
    limits: { timeoutMs: deps.runTimeoutMs ?? SCRIPT_RUN_TIMEOUT_MS, maxOutputBytes: SCRIPT_OUTPUT_MAX_BYTES },
    globals: (run) => ({
      step: {
        shell: effect(run, "shell", (input, signal) => deps.exec.shell({
          command: String(input.command), ...(input.cwd ? { cwd: String(input.cwd) } : {}), env: argEnv(args),
          ...(input.stdin !== undefined ? { stdin: asText(input.stdin) } : {}), where: input.where === "vm" ? "vm" : "bot",
          tool: input.where === "vm" ? "vm" : "shell", signal, maxBytes: SCRIPT_OUTPUT_MAX_BYTES,
        })),
        app: effect(run, "app", (input, signal) => deps.exec.app({
          app: String(input.app), tool: String(input.tool), args: record(input.args), ...(input.account ? { account: String(input.account) } : {}),
          signal, maxBytes: SCRIPT_OUTPUT_MAX_BYTES,
        })),
        browser: effect(run, "browser", async (input, signal) => {
          const url = asText(input.url);
          return /^https?:\/\//i.test(url) ? deps.exec.browser({ url, where: input.where === "vm" ? "vm" : "browser", signal }) : { ok: false, error: `not a web address: ${url.slice(0, 80)}` };
        }),
        file: effect(run, "file", (input, signal) => deps.exec.file({ path: String(input.path), content: asText(input.content), signal })),
      },
      ask: { ai: durable(run, "ai"), decide: durable(run, "decide") },
      vm: { job: durable(run, "job") },
    }),
  });
}

type Program = ReturnType<ReturnType<typeof Runtime.make>["program"]>;
type Outcome = Awaited<ReturnType<Program["run"]>>;
type Ended = Exclude<Outcome, { ok: "suspended" }>;

function resultOf(outcome: Ended): ScriptOutcome {
  if (outcome.ok) return { status: "done", output: outcome.value };
  return { status: "failed", error: { kind: outcome.error.kind, message: outcome.error.message } };
}

/** Saves `program` once it waits only on asks. While a step with side effects is still under way a suspend is refused,
 * and tried again once that step is done, so a step is never cut in half by a save. A state that can't be saved at all
 * (over the size limit, or holding something with no saved form) is the run's end: it would otherwise wait on the bot
 * with nothing to resume from. */
async function saveWhenWaiting(program: Program, settled: Promise<void>, maxBytes: number): Promise<Outcome | { cannotSave: string }> {
  await settled;
  for (;;) {
    try {
      return await program.suspend({ maxBytes });
    } catch (error) {
      const blocked = error instanceof Error && error.name === "SuspendError" ? (error as Error & { running?: unknown[] }).running : undefined;
      if (!blocked) throw error;
      if (blocked.length === 0) return { cannotSave: (error as Error).message };
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

/** Runs `program` until it ends, fails, is cancelled, or waits only on asks; then saves it. */
async function drive(program: Program, asked: Map<string, AskData>, signals: { settle: () => void }, deps: ScriptDeps): Promise<ScriptOutcome> {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  if (deps.signal?.aborted) return { status: "cancelled" };
  deps.signal?.addEventListener("abort", cancel, { once: true });
  try {
    const running = program.run({ signal: stop.signal });
    const settled = new Promise<void>((done) => { signals.settle = done; });
    const saved = saveWhenWaiting(program, settled, deps.snapshotMaxBytes ?? SCRIPT_SNAPSHOT_MAX_BYTES);
    saved.catch(() => {});
    // Whichever comes first: the program's own end, or a save (which `running` also reports, as the same suspended state).
    const first = await Promise.race([
      running.then((outcome) => ({ outcome }), (error: unknown) => ({ thrown: error })),
      saved.then((outcome) => ("cannotSave" in outcome ? outcome : { outcome })),
    ]);
    if ("thrown" in first) {
      if (deps.signal?.aborted) return { status: "cancelled" };
      throw first.thrown;
    }
    if ("cannotSave" in first) {
      stop.abort();
      await running.catch(() => {});
      return { status: "failed", error: { kind: "SaveFailed", message: first.cannotSave } };
    }
    const { outcome } = first;
    if (outcome.ok === "suspended") {
      return { status: "waiting", waiting: [...asked.values()].map(({ key, slot, step, type, request }) => ({ key, slot, step, type, request })), snapshot: toBytes(outcome.state) };
    }
    signals.settle();
    return resultOf(outcome);
  } finally {
    deps.signal?.removeEventListener("abort", cancel);
  }
}

function runOf(deps: ScriptDeps, args: Record<string, unknown>, answers: ReadonlyMap<string, unknown>, replaying: boolean) {
  const asked = new Map<string, AskData>();
  const signals = { waiting: false, settle: () => {} };
  // The wait of the first ask to have no answer starts the save; the VM runs on meanwhile and may start other asks too
  // (Promise.all over several), and every one of them is saved with the run.
  const runtime = makeRuntime(deps, args, answers, asked, new Replay(deps.journal, replaying), () => {
    if (!signals.waiting) { signals.waiting = true; setTimeout(() => signals.settle(), 0); }
  });
  return { runtime, asked, signals };
}

/** Starts a program with the run's args bound as `args`. */
export async function startScript(source: string, args: Record<string, unknown>, deps: ScriptDeps, runId?: string): Promise<ScriptOutcome> {
  return runSource(source, args, deps, new Map(), false, runId);
}

/** Runs a saved program again from the top after its bytes could not be resumed: every call the journal holds is
 * answered from it, the rest happen for real, and `answers` answer asks still open. */
export async function replayScript(source: string, args: Record<string, unknown>, answers: Readonly<Record<string, unknown>>, deps: ScriptDeps, runId?: string): Promise<ScriptOutcome> {
  return runSource(source, args, deps, new Map(Object.entries(answers)), true, runId);
}

async function runSource(source: string, args: Record<string, unknown>, deps: ScriptDeps, answers: ReadonlyMap<string, unknown>, replaying: boolean, runId?: string): Promise<ScriptOutcome> {
  const { runtime, asked, signals } = runOf(deps, args, answers, replaying);
  const compiled = runtime.compile(source);
  if (!compiled.ok) return { status: "failed", error: { kind: compiled.error.kind, message: compiled.error.message } };
  return drive(runtime.program(compiled.value, { bindings: { args: args as Json }, ...(runId ? { runId } : {}) }), asked, signals, deps);
}

/** Goes on from saved bytes with `answers` by ask key. `args` must be the run's own (its shell steps read them). A
 * `SnapshotError` (bytes from another build) comes back as a failure of that kind, for the caller to replay. */
export async function resumeScript(snapshot: Uint8Array, answers: Readonly<Record<string, unknown>>, args: Record<string, unknown>, deps: ScriptDeps): Promise<ScriptOutcome> {
  const { runtime, asked, signals } = runOf(deps, args, new Map(Object.entries(answers)), false);
  try {
    return await drive(runtime.resume(snapshot), asked, signals, deps);
  } catch (error) {
    if (error instanceof Error && error.name === "SnapshotError") return { status: "failed", error: { kind: "SnapshotError", message: error.message } };
    throw error;
  }
}
