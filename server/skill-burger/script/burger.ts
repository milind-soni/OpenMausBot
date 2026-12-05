// run_workflow for a script Skill Burger: starts or resumes its program and answers in the envelope the tool already
// speaks (runner.ts's RunEnvelope), so the bot sees a script burger exactly as it sees a saved one: what ran, then the one
// thing it must do next. Each step the program does shows in the chat as its own activity row while it runs.
import { randomUUID } from "node:crypto";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { RUN_STEP_MARK } from "../../../shared/skill-burger/layers.ts";
import type { RunEnvelope, StepExecutors } from "../runner.ts";
import { replayScript, resumeScript, startScript, type Journal, type ScriptDeps, type ScriptEvents, type ScriptOutcome } from "./run.ts";
import { journalOf, journalRecord, type ScriptRun, type ScriptRuns } from "./state.ts";

/** What an ask shows the bot of the value it is about. */
const HANDED_INPUT_MAX = 8_000;
const ERROR_MAX = 400;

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
  return [...journal.entries()].map(([slot, entry]) => ({ id: slot, label: slot.replace(/#\d+$/, ""), state: entry.ok ? "done" as const : "failed" as const }));
}

const ERROR_TYPES: Record<string, NonNullable<RunEnvelope["error"]>["type"]> = { TimeoutExceeded: "timeout", StepFailed: "step_failed" };

/** One ask as the bot is handed it. */
function asked(run: ScriptRun): RunEnvelope["requiresInput"] {
  const first = run.waiting[0]!;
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

export function createScriptBurgers(runs: ScriptRuns) {
  /** The run's answer: saved and handed to the bot while it waits, or its end. */
  const answer = (outcome: ScriptOutcome, base: Omit<ScriptRun, "waiting" | "snapshot" | "journal" | "createdAt">, journal: Journal): RunEnvelope => {
    const envelope = { protocolVersion: 1 as const, run: base.id, steps: stepsOf(journal) };
    if (outcome.status === "waiting") {
      const saved: ScriptRun = { ...base, waiting: outcome.waiting, journal: journalRecord(journal), snapshot: Buffer.from(outcome.snapshot).toString("base64"), createdAt: Date.now() };
      runs.save(saved);
      return { ...envelope, ok: true, status: "needs_input", requiresInput: asked(saved) };
    }
    if (outcome.status === "cancelled") return { ...envelope, ok: true, status: "cancelled" };
    if (outcome.status === "done") return { ...envelope, ok: true, status: "ok", output: outcome.output };
    return { ...envelope, ok: false, error: { type: ERROR_TYPES[outcome.error.kind] ?? "runtime_error", message: clip(redactSecretsInText(outcome.error.message), ERROR_MAX) } };
  };

  const depsFor = (turn: ScriptTurn, run: string, name: string, journal: Journal): ScriptDeps => ({ exec: turn.exec, journal, events: rows(turn, run, name), signal: turn.signal });

  return {
    async start(input: { name: string; source: string; args?: Record<string, unknown> }, turn: ScriptTurn): Promise<RunEnvelope> {
      const id = randomUUID();
      const args = input.args ?? {};
      const journal: Journal = new Map();
      const outcome = await startScript(input.source, args, depsFor(turn, id, input.name, journal), id);
      return answer(outcome, { id, name: input.name, botId: turn.botId, threadId: turn.threadId, source: input.source, args }, journal);
    },

    /** Goes on once the bot answered the run's first open ask; a decide answer must be one of its cases. */
    async resume(run: ScriptRun, response: string, turn: ScriptTurn): Promise<RunEnvelope> {
      const first = run.waiting[0];
      const base = { id: run.id, name: run.name, botId: run.botId, threadId: turn.threadId, source: run.source, args: run.args };
      if (!first) return { protocolVersion: 1, ok: false, run: run.id, steps: [], error: { type: "runtime_error", message: "This run has nothing to resume." } };
      let value: unknown = parsed(response);
      if (first.type === "decide") {
        const cases = Array.isArray(record(first.request).cases) ? (record(first.request).cases as unknown[]).map(String) : [];
        const chosen = cases.find((one) => one.toLowerCase() === response.trim().replace(/^["']|["']$/g, "").toLowerCase());
        if (cases.length && !chosen) {
          runs.save({ ...run, createdAt: Date.now() });
          return { protocolVersion: 1, ok: false, run: run.id, steps: [], error: { type: "runtime_error", message: `Answer with one of: ${cases.map((one) => JSON.stringify(one)).join(", ")}.`, step: first.step, resumeToken: run.id } };
        }
        value = chosen ?? response.trim();
      }
      const journal = journalOf(run.journal);
      const answers = { [first.key]: value, [first.slot]: value };
      const deps = depsFor(turn, run.id, run.name, journal);
      let outcome = await resumeScript(Buffer.from(run.snapshot, "base64"), answers, run.args, deps);
      // Bytes from another psychoscript build (this server was updated while the run waited): run the program again,
      // every step it already did answered from the journal.
      if (outcome.status === "failed" && outcome.error.kind === "SnapshotError") outcome = await replayScript(run.source, run.args, answers, deps, run.id);
      return answer(outcome, base, journal);
    },
  };
}
export type ScriptBurgers = ReturnType<typeof createScriptBurgers>;
