// EXPERIMENT: runs a Skill Burger program (compile.ts, or one written by hand) in psychoscript's confined VM, against the
// same step executors runner.ts uses. The program reaches nothing but `step.*` (work with side effects, run once each:
// never marked idempotent, so the VM refuses to save the run while one is under way and a resume never repeats one) and
// `ask.*` (durable: the bot's turn, or teammates', which may take hours). When every call under way is an `ask`, the run
// is saved as bytes and the host gets what the bot must answer; `resumeScript` goes on from those bytes, in this process
// or another, once the answers are in. The program's whole state (its variables, its loop counters, what each step left)
// is in the bytes: nothing about the run lives in a process, so the computer it acts on can sleep while it waits.
import { createHmac, timingSafeEqual } from "node:crypto";

import { Host, Runtime, SnapshotError, toBytes, type Json, type Run } from "psychoscript";

import type { Workflow } from "../../../shared/skill-burger/format.ts";
import { argEnv, runArgs, type ExecResult, type StepExecutors } from "../runner.ts";
import { compileWorkflow } from "./compile.ts";

export const SCRIPT_STEP_TIMEOUT_MS = 60_000;
/** Active time across every resume: time spent saved, waiting on the bot, does not count. */
export const SCRIPT_RUN_TIMEOUT_MS = 15 * 60_000;
export const SCRIPT_OUTPUT_MAX_BYTES = 512 * 1024;
export const SCRIPT_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;

export type AskType = "ai" | "decide" | "teammates";

/** One thing the run waits on: answer it by `key`. */
export interface Waiting {
  key: string;
  step: string;
  type: AskType;
  request: Json;
}

export type ScriptOutcome =
  | { status: "done"; output: Json }
  | { status: "failed"; error: { kind: string; message: string } }
  | { status: "waiting"; waiting: Waiting[]; snapshot: Uint8Array };

/** Each step's start and end, for the run card. */
export interface ScriptEvents {
  started?(step: string, kind: string): void;
  ended?(step: string, kind: string, ok: boolean): void;
}

/** A saved run's bytes are JSON: psychoscript checks the program's own code against its hash, but nothing guards what
 * the run holds (each step's output, every variable), and a resume acts on whatever it reads. So the bytes leave this
 * module sealed with a key only the server has, and a resume refuses any seal that doesn't match. They are kept on the
 * server like any run's state; the bot is given a run id, never the bytes. */
const MAC_BYTES = 32;

export function sealSnapshot(bytes: Uint8Array, key: Uint8Array): Uint8Array {
  const mac = createHmac("sha256", key).update(bytes).digest();
  const sealed = new Uint8Array(MAC_BYTES + bytes.length);
  sealed.set(mac, 0);
  sealed.set(bytes, MAC_BYTES);
  return sealed;
}

export function unsealSnapshot(sealed: Uint8Array, key: Uint8Array): Uint8Array | null {
  if (sealed.length <= MAC_BYTES) return null;
  const bytes = sealed.subarray(MAC_BYTES);
  const want = createHmac("sha256", key).update(bytes).digest();
  return timingSafeEqual(want, sealed.subarray(0, MAC_BYTES)) ? bytes : null;
}

export interface ScriptDeps {
  exec: StepExecutors;
  /** The server's key for sealing saved runs. */
  sealKey: Uint8Array;
  /** Each step's output and each answer, by step and call count ("fetch#1"), kept with the run beside its saved bytes.
   * When the bytes can't be resumed (another build of psychoscript, after an update), the program runs again from the
   * top and every step the journal holds is answered from it, not run: it reaches the same wait with no side effect
   * repeated. Without one, there is no way back from a build change. */
  journal?: Map<string, Json>;
  /** The most a saved run may take; SCRIPT_SNAPSHOT_MAX_BYTES by default. */
  snapshotMaxBytes?: number;
  events?: ScriptEvents;
  stepTimeoutMs?: number;
  runTimeoutMs?: number;
}

type AskData = { key: string; slot: string; step: string; type: AskType; request: Json };

function parsed(output: unknown): unknown {
  if (typeof output !== "string") return output;
  const trimmed = output.trim();
  if (!/^[[{]/.test(trimmed)) return output;
  try { return JSON.parse(trimmed); } catch { return output; }
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const asText = (value: unknown): string => (value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value));

/** The `n`th call a run made for step `step` (a loop calls one id many times): its name in the journal. Counted in the
 * run's metadata, which psychoscript saves with the run, so a resume goes on counting where the save left off. */
function slotOf(run: Run, step: string): string {
  if (!run.metadata || typeof run.metadata !== "object" || Array.isArray(run.metadata)) run.metadata = { counts: {} };
  const counts = (run.metadata as { counts: Record<string, number> }).counts;
  counts[step] = (counts[step] ?? 0) + 1;
  return `${step}#${counts[step]}`;
}

/** One run's runtime: its step functions over `deps.exec`, its asks answered from `answers`. */
function makeRuntime(deps: ScriptDeps, args: Record<string, unknown>, answers: ReadonlyMap<string, unknown>, asked: Map<string, AskData>, waitingNow: () => void) {
  const stepTimeout = deps.stepTimeoutMs ?? SCRIPT_STEP_TIMEOUT_MS;
  const journal = deps.journal;
  /** A step with side effects: run once, its failure the program's to catch. A step the journal already holds is not
   * run again: its recorded output is the answer (a replay after an update). */
  const effect = (run: Run, kind: string, exec: (input: Record<string, unknown>, signal: AbortSignal) => Promise<ExecResult>) =>
    Host.fn(async ([id, input], call) => {
      const step = String(id);
      const slot = slotOf(run, step);
      if (journal?.has(slot)) return journal.get(slot) as Json;
      const options = record(input);
      const signal = AbortSignal.any([call.signal, AbortSignal.timeout(Number(options.timeoutMs) || stepTimeout)]);
      deps.events?.started?.(step, kind);
      let result: ExecResult;
      try {
        result = await exec(options, signal);
      } catch (error) {
        result = { ok: false, error: signal.aborted ? "it ran out of time" : error instanceof Error ? error.message : String(error) };
      }
      deps.events?.ended?.(step, kind, result.ok);
      if (!result.ok) throw Host.fail("StepFailed", `step ${step} failed: ${result.error}`);
      const output = parsed(result.output) as Json;
      journal?.set(slot, output);
      return output;
    }, { type: "async" });

  /** A step the bot or its teammates do: saved with the run while it waits, answered on a resume, or from the journal. */
  const durable = (run: Run, type: AskType) => Host.durableFn<AskData>({
    start: ([id, request], call) => {
      const data: AskData = { key: call.key, slot: slotOf(run, String(id)), step: String(id), type, request: (request ?? null) as Json };
      asked.set(data.key, data);
      return data;
    },
    wait: (data) => {
      const answer = answers.has(data.key) ? answers.get(data.key) : journal?.get(data.slot);
      if (answer !== undefined) {
        asked.delete(data.key);
        journal?.set(data.slot, answer as Json);
        return answer as Json;
      }
      asked.set(data.key, data);
      waitingNow();
      return new Promise<never>(() => {});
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
      ask: { ai: durable(run, "ai"), decide: durable(run, "decide"), team: durable(run, "teammates") },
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

/** Runs `program` until it ends, fails, or waits only on asks; then saves it. */
async function drive(program: Program, asked: Map<string, AskData>, signals: { waiting: boolean; settle: () => void }, sealKey: Uint8Array, snapshotMaxBytes = SCRIPT_SNAPSHOT_MAX_BYTES): Promise<ScriptOutcome> {
  const stop = new AbortController();
  const running = program.run({ signal: stop.signal });
  const settled = new Promise<void>((done) => { signals.settle = done; });
  const saved = saveWhenWaiting(program, settled, snapshotMaxBytes);
  // Whichever comes first: the program's own end, or a save (which `running` also reports, as the same suspended state).
  const first = await Promise.race([running.then((outcome) => ({ outcome })), saved.then((outcome) => ("cannotSave" in outcome ? outcome : { outcome }))]);
  if ("cannotSave" in first) {
    stop.abort();
    await running.catch(() => {});
    return { status: "failed", error: { kind: "SaveFailed", message: first.cannotSave } };
  }
  const { outcome } = first;
  if (outcome.ok === "suspended") {
    return { status: "waiting", waiting: [...asked.values()].map(({ key, step, type, request }) => ({ key, step, type, request })), snapshot: sealSnapshot(toBytes(outcome.state), sealKey) };
  }
  signals.settle();
  void saved.catch(() => {});
  return resultOf(outcome);
}

function runOf(deps: ScriptDeps, args: Record<string, unknown>, answers: ReadonlyMap<string, unknown>) {
  const asked = new Map<string, AskData>();
  const signals = { waiting: false, settle: () => {} };
  // The wait of the first ask to have no answer starts the save; the VM runs on meanwhile and may start other asks too
  // (Promise.all over several), and every one of them is saved with the run.
  const runtime = makeRuntime(deps, args, answers, asked, () => { if (!signals.waiting) { signals.waiting = true; setTimeout(() => signals.settle(), 0); } });
  return { runtime, asked, signals };
}

/** Starts a program with the run's args bound as `args`. */
export async function startScript(source: string, args: Record<string, unknown>, deps: ScriptDeps, runId?: string): Promise<ScriptOutcome> {
  const { runtime, asked, signals } = runOf(deps, args, new Map());
  const compiled = runtime.compile(source);
  if (!compiled.ok) return { status: "failed", error: { kind: compiled.error.kind, message: compiled.error.message } };
  return drive(runtime.program(compiled.value, { bindings: { args: args as Json }, ...(runId ? { runId } : {}) }), asked, signals, deps.sealKey, deps.snapshotMaxBytes);
}

/** Starts a saved Skill Burger: its program, with the args it was saved with as defaults under what the request gave, as
 * runner.ts fills them. The args it returns are the ones every resume of this run must be given. */
export async function startWorkflow(workflow: Workflow, given: Record<string, unknown>, deps: ScriptDeps, runId?: string): Promise<{ args: Record<string, unknown>; outcome: ScriptOutcome }> {
  const args = runArgs(workflow, given);
  return { args, outcome: await startScript(compileWorkflow(workflow), args, deps, runId) };
}

/** Goes on from a saved run with `answers` by ask key. `args` must be the run's own (its shell steps read them). */
export async function resumeScript(snapshot: Uint8Array, answers: Readonly<Record<string, unknown>>, args: Record<string, unknown>, deps: ScriptDeps): Promise<ScriptOutcome> {
  const bytes = unsealSnapshot(snapshot, deps.sealKey);
  if (!bytes) return { status: "failed", error: { kind: "SnapshotError", message: "The saved run's seal does not match: it was changed, or saved by another server." } };
  const { runtime, asked, signals } = runOf(deps, args, new Map(Object.entries(answers)));
  try {
    return await drive(runtime.resume(bytes), asked, signals, deps.sealKey, deps.snapshotMaxBytes);
  } catch (error) {
    if (error instanceof SnapshotError || (error instanceof Error && error.name === "SnapshotError")) return { status: "failed", error: { kind: "SnapshotError", message: error.message } };
    throw error;
  }
}
