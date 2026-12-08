// run_workflow for a script Skill Burger: starts or resumes its program and answers in the envelope the tool already
// speaks (runner.ts's RunEnvelope), so the bot sees a script burger exactly as it sees a saved one: what ran, then the one
// thing it must do next. Each step the program does shows in the chat as its own activity row while it runs.
import { randomUUID } from "node:crypto";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { RUN_STEP_MARK } from "../../../shared/skill-burger/layers.ts";
import type { RunEnvelope, StepExecutors } from "../runner.ts";
import { replayScript, resumeScript, startScript, type JobEnd, type Journal, type ScriptDeps, type ScriptEvents, type ScriptOutcome, type Waiting } from "./run.ts";
import { journalOf, journalRecord, type ScriptRun, type ScriptRuns } from "./state.ts";

/** What an ask shows the bot of the value it is about. */
const HANDED_INPUT_MAX = 8_000;
const ERROR_MAX = 400;
/** The longest one run_workflow call waits on a run's jobs: under the tool call's own limits, and short enough that the
 * bot can do other work between checks. */
export const JOB_CHECK_SECONDS = 25;

export interface ScriptTurn {
  botId: string;
  threadId: string;
  exec: StepExecutors;
  publish(event: { type: "item.started" | "item.completed"; itemId: string; title?: string; input?: string; ok?: boolean; output?: string }): void;
  signal: AbortSignal;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const asText = (value: unknown): string => (value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value));
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

function parsed(text: string): unknown {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  try { return JSON.parse(trimmed); } catch { return text; }
}

/** The chat's rows for a run's steps, marked as a Skill Burger run's (so a finished run is never offered as a new burger). */
function rows(turn: ScriptTurn, run: string, name: string): ScriptEvents {
  const itemId = (call: string) => `burger-${run}-${call}`;
  return {
    started(step, kind, call) {
      turn.publish({ type: "item.started", itemId: itemId(call), title: `${step} (${kind})`, input: JSON.stringify({ [RUN_STEP_MARK]: run, name, step: call }) });
    },
    ended(_step, _kind, call, ok, error) {
      turn.publish({ type: "item.completed", itemId: itemId(call), ok, output: JSON.stringify({ state: ok ? "done" : "failed", ...(error ? { error: clip(redactSecretsInText(error), ERROR_MAX) } : {}) }) });
    },
  };
}

/** What the run did, in order, as the envelope lists steps. */
function stepsOf(journal: Journal): RunEnvelope["steps"] {
  return [...journal.entries()].map(([slot, entry]) => ({ id: slot, label: slot.replace(/#\d+$/, ""), state: !("ok" in entry) ? "handed" as const : entry.ok ? "done" as const : "failed" as const }));
}

const ERROR_TYPES: Record<string, NonNullable<RunEnvelope["error"]>["type"]> = { TimeoutExceeded: "timeout", StepFailed: "step_failed" };

/** The bot's open ask, if any: it is handed before any job, and the bot's response answers it alone. */
const openAsk = (waiting: Waiting[]) => waiting.find((one) => one.type !== "job");

/** Jobs still running, as the bot is handed them: nothing wakes it when they end, so it checks back or hands over. */
function jobsHanded(run: ScriptRun, note?: string): RunEnvelope["requiresInput"] {
  const jobs = run.waiting.filter((one) => one.type === "job");
  const first = jobs[0]!;
  const startedAt = Number(record(first.request).startedAt) || Date.now();
  const minutes = Math.max(0, Math.round((Date.now() - startedAt) / 60_000));
  const token = JSON.stringify(run.id);
  return {
    type: "job",
    step: first.step,
    label: typeof record(first.request).label === "string" ? String(record(first.request).label) : first.step,
    prompt: `${jobs.length > 1 ? `${jobs.length} jobs are` : `The job ${first.step} is`} still running on the cloud computer (${minutes} min so far).${note ? ` ${note}` : ""} `
      + `Nothing wakes you when it ends. To check again, call run_workflow with resume ${token} and no response; each check waits up to ${JOB_CHECK_SECONDS} s. `
      + `Check a few times if you have other work in this turn; otherwise tell the person it's still running and that resume ${token} picks it up within a day, then end your turn. Don't run its command again.`,
    resumeToken: run.id,
  };
}

/** One ask as the bot is handed it, or the run's jobs when it waits on nothing else. */
function asked(run: ScriptRun, note?: string): RunEnvelope["requiresInput"] {
  const first = openAsk(run.waiting);
  if (!first) return jobsHanded(run, note);
  const request = record(first.request);
  const cases = Array.isArray(request.cases) ? request.cases.map(String) : undefined;
  const prompt = typeof request.prompt === "string" && request.prompt.trim() ? request.prompt : `Decide: ${first.step}`;
  return {
    type: first.type === "decide" ? "decide" : "ai_step",
    step: first.step,
    label: typeof request.label === "string" ? request.label : first.step,
    prompt: first.type === "decide" && cases ? `${prompt} Answer with exactly one of: ${cases.map((one) => JSON.stringify(one)).join(", ")}.` : `${prompt} Resume the run with what you wrote as the response.`,
    resumeToken: run.id,
    ...(request.input !== undefined ? { input: clip(redactSecretsInText(asText(request.input)), HANDED_INPUT_MAX) } : {}),
    ...(first.type === "decide" && cases ? { cases } : {}),
  };
}

/** The run's open jobs that have ended, by key, after waiting up to `seconds` for them; and what to tell the bot when the
 * cloud computer couldn't be asked. */
async function jobEnds(waiting: Waiting[], exec: StepExecutors, seconds: number, signal: AbortSignal): Promise<{ ends: Record<string, JobEnd>; note?: string }> {
  const jobs = waiting.filter((one) => one.type === "job");
  if (!jobs.length || !exec.job) return { ends: {} };
  const ends: Record<string, JobEnd> = {};
  let note: string | undefined;
  await Promise.all(jobs.map(async (one) => {
    const request = record(one.request);
    const status = await exec.job!.status({ processId: String(request.processId ?? ""), dir: String(request.dir ?? ""), waitSeconds: seconds, signal })
      .catch((error: unknown) => ({ state: "unreachable" as const, error: error instanceof Error ? error.message : String(error) }));
    // By key, and by slot for a replay, whose calls get new keys.
    if (status.state === "finished" || status.state === "lost") { ends[one.key] = status; ends[one.slot] = status; }
    else if (status.state === "unreachable") note = `The cloud computer couldn't be asked this time (${clip(redactSecretsInText(status.error), 200)}).`;
  }));
  signal.throwIfAborted();
  return { ends, note };
}

export function createScriptBurgers(runs: ScriptRuns) {
  const depsFor = (turn: ScriptTurn, run: string, name: string, journal: Journal): ScriptDeps => ({ exec: turn.exec, journal, events: rows(turn, run, name), signal: turn.signal, runId: run });

  /** Goes on from saved bytes; bytes from another psychoscript build (this server was updated while the run waited) are
   * replayed instead, every step already done answered from the journal. */
  async function goOn(run: ScriptRun, answers: Record<string, unknown>, deps: ScriptDeps): Promise<ScriptOutcome> {
    const outcome = await resumeScript(Buffer.from(run.snapshot, "base64"), answers, run.args, deps);
    return outcome.status === "failed" && outcome.error.kind === "SnapshotError" ? replayScript(run.source, run.args, answers, deps, run.id) : outcome;
  }

  /** The run's answer. A waiting run is saved first (its file is what a resume takes, once), then, while it waits on jobs
   * alone, they are checked on for up to JOB_CHECK_SECONDS: the run is taken back and goes on as each ends. */
  async function settle(outcome: ScriptOutcome, base: Omit<ScriptRun, "waiting" | "snapshot" | "journal" | "createdAt">, journal: Journal, turn: ScriptTurn, deps: ScriptDeps, deadline = Date.now() + JOB_CHECK_SECONDS * 1_000): Promise<RunEnvelope> {
    for (;;) {
      const envelope = { protocolVersion: 1 as const, run: base.id, steps: stepsOf(journal) };
      if (outcome.status === "cancelled") return { ...envelope, ok: true, status: "cancelled" };
      if (outcome.status === "done") return { ...envelope, ok: true, status: "ok", output: outcome.output };
      if (outcome.status === "failed") return { ...envelope, ok: false, error: { type: ERROR_TYPES[outcome.error.kind] ?? "runtime_error", message: clip(redactSecretsInText(outcome.error.message), ERROR_MAX) } };
      const saved: ScriptRun = { ...base, waiting: outcome.waiting, journal: journalRecord(journal), snapshot: Buffer.from(outcome.snapshot).toString("base64"), createdAt: Date.now() };
      runs.save(saved);
      const handed = (note?: string) => ({ ...envelope, ok: true, status: "needs_input" as const, requiresInput: asked(saved, note) });
      const left = Math.floor((deadline - Date.now()) / 1_000);
      if (openAsk(saved.waiting) || left < 1 || turn.signal.aborted) return handed();
      let checked: Awaited<ReturnType<typeof jobEnds>>;
      try {
        checked = await jobEnds(saved.waiting, turn.exec, Math.min(left, JOB_CHECK_SECONDS), turn.signal);
      } catch {
        return handed();
      }
      if (!Object.keys(checked.ends).length) return handed(checked.note);
      const taken = runs.take(base.id, base.botId);
      if (!taken) return { ...envelope, ok: false, error: { type: "runtime_error", message: "This run was resumed somewhere else meanwhile." } };
      outcome = await goOn(taken, checked.ends, deps);
    }
  }

  return {
    async start(input: { name: string; source: string; args?: Record<string, unknown> }, turn: ScriptTurn): Promise<RunEnvelope> {
      const id = randomUUID();
      const args = input.args ?? {};
      const journal: Journal = new Map();
      const deps = depsFor(turn, id, input.name, journal);
      const outcome = await startScript(input.source, args, deps, id);
      return settle(outcome, { id, name: input.name, botId: turn.botId, threadId: turn.threadId, source: input.source, args }, journal, turn, deps);
    },

    /** Goes on once the bot answered the run's open ask (a decide answer must be one of its cases), or once a job it
     * waits on has ended. */
    async resume(run: ScriptRun, response: string, turn: ScriptTurn): Promise<RunEnvelope> {
      const base = { id: run.id, name: run.name, botId: run.botId, threadId: turn.threadId, source: run.source, args: run.args };
      if (!run.waiting.length) return { protocolVersion: 1, ok: false, run: run.id, steps: [], error: { type: "runtime_error", message: "This run has nothing to resume." } };
      // Kept until it goes on: a cancelled turn, or a check the cloud computer doesn't answer, leaves it resumable. Its day
      // runs from when it last went on, so a job the computer never answers about doesn't keep it forever.
      runs.save(run);
      const deadline = Date.now() + JOB_CHECK_SECONDS * 1_000;
      const handed = (note?: string): RunEnvelope => ({ protocolVersion: 1, ok: true, status: "needs_input", run: run.id, steps: stepsOf(journalOf(run.journal)), requiresInput: asked(run, note) });
      const ask = openAsk(run.waiting);
      const answers: Record<string, unknown> = {};
      if (ask) {
        let value: unknown = parsed(response);
        if (ask.type === "decide") {
          const cases = Array.isArray(record(ask.request).cases) ? (record(ask.request).cases as unknown[]).map(String) : [];
          const chosen = cases.find((one) => one.toLowerCase() === response.trim().replace(/^["']|["']$/g, "").toLowerCase());
          if (cases.length && !chosen) {
            return { protocolVersion: 1, ok: false, run: run.id, steps: [], error: { type: "runtime_error", message: `Answer with one of: ${cases.map((one) => JSON.stringify(one)).join(", ")}.`, step: ask.step, resumeToken: run.id } };
          }
          value = chosen ?? response.trim();
        }
        answers[ask.key] = value;
        answers[ask.slot] = value;
      }
      let checked: Awaited<ReturnType<typeof jobEnds>> = { ends: {} };
      try {
        checked = await jobEnds(run.waiting, turn.exec, ask ? 0 : JOB_CHECK_SECONDS, turn.signal);
      } catch {
        // The turn was cancelled while checking: the run stays as it was, its job running on.
      }
      if (turn.signal.aborted) return handed();
      if (!ask && !Object.keys(checked.ends).length) return handed(checked.note);
      const taken = runs.take(run.id, run.botId);
      if (!taken) return { protocolVersion: 1, ok: false, run: run.id, steps: [], error: { type: "runtime_error", message: "This run was resumed somewhere else meanwhile." } };
      const journal = journalOf(taken.journal);
      const deps = depsFor(turn, run.id, run.name, journal);
      return settle(await goOn(taken, { ...answers, ...checked.ends }, deps), base, journal, turn, deps, deadline);
    },
  };
}
export type ScriptBurgers = ReturnType<typeof createScriptBurgers>;
