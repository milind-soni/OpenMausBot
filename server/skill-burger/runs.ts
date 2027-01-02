// The bot's side of running and changing Skill Burgers: the internal routes behind the run_workflow and workflow_edit
// tools. A run is the bot's own turn doing the steps, so every step goes through the doors that turn has (executors.ts),
// and each step shows in the chat as it starts and ends, which is what the burger card cooks and stacks from.
import { join } from "node:path";
import { z } from "zod";

import { RUN_STEP_MARK } from "../../shared/skill-burger/layers.ts";
import type { WorkflowStep } from "../../shared/skill-burger/format.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { applyEditWithTargets, createEditUndo, editSchema } from "./edit.ts";
import { createExecutors, type ExecutorContext } from "./executors.ts";
import { createRunHistory } from "./history.ts";
import type { RunLease } from "./run-lease.ts";
import { createRunStates } from "./run-state.ts";
import { resumeRun, startRun, type RunDeps, type RunEnvelope, type RunState, type StepExecutors, type StepResult } from "./runner.ts";
import { createScriptBurgers, type ScriptTurn } from "./script/burger.ts";
import { createScriptRuns } from "./script/state.ts";
import { skillsLibraryRoot } from "../skill-library.ts";
import { findWorkflowSkill, replaceWorkflowSkill, workflowSkillListed } from "./store.ts";
import { burgerTurn, type BurgerHostDeps, type CallingTurn } from "./turn-host.ts";

export const RUN_PATH = "/api/internal/skill-burgers/run";
export const RESUME_PATH = "/api/internal/skill-burgers/resume";
export const EDIT_PATH = "/api/internal/skill-burgers/edit";
export const UNDO_PATH = "/api/internal/skill-burgers/undo";

/** What a run's step rows publish: the chat's own tool events, which the server turns into activity rows. */
export interface StepEvent {
  type: "item.started" | "item.completed";
  itemId: string;
  title?: string;
  input?: string;
  ok?: boolean;
  output?: string;
}

export interface BurgerTurn extends Pick<ExecutorContext, "internal" | "connected" | "desk"> {
  botId: string;
  threadId: string;
  cwd: string;
  publish(event: StepEvent): void;
  /** Saved burgers are everyone's: whether a bot's own turn may change one (not on a Team Cloud, where only whoever saved
   * it, or an admin, does). */
  mayEditBurgers: boolean;
}

const CANT_EDIT = "On a Team Cloud a bot can't change a saved Skill Burger: whoever saved it, or an admin, can.";
const runBody = z.object({ name: z.string().min(1).max(64), args: z.record(z.string(), z.unknown()).optional() }).strict();
const resumeBody = z.object({ run: z.string().min(1).max(64), response: z.string().max(20_000) }).strict();
const undoBody = z.object({ undo: z.string().min(1).max(64) }).strict();

const DETAIL_MAX = 6_000;
/** A step's detail as its row carries it: a few replies of a few hundred characters, never the whole of them. */
function boundedDetail(detail: StepResult["detail"]): StepResult["detail"] {
  if (!detail?.replies) return detail;
  const each = Math.floor(DETAIL_MAX / Math.max(1, detail.replies.length));
  return { ...detail, replies: detail.replies.slice(0, 8).map((reply) => ({ ...reply, text: reply.text.slice(0, Math.min(600, each)) })) };
}

/** The step rows a run publishes, each started before it ends, even a step the run passed over. */
function stepEvents(turn: BurgerTurn, open: Map<string, Set<string>>): RunDeps["events"] {
  const itemId = (run: string, step: WorkflowStep) => `burger-${run}-${step.id}`;
  const start = (run: string, name: string, step: WorkflowStep) => {
    const seen = open.get(run) ?? new Set<string>();
    open.set(run, seen);
    if (seen.has(step.id)) return;
    seen.add(step.id);
    turn.publish({ type: "item.started", itemId: itemId(run, step), title: step.label, input: JSON.stringify({ [RUN_STEP_MARK]: run, name, step: step.id }) });
  };
  return {
    started: start,
    action(run, name, step, index, update) {
      const id = `${itemId(run, step)}-a${index}`;
      const seen = open.get(run) ?? new Set<string>();
      open.set(run, seen);
      if ("line" in update || !seen.has(id)) {
        seen.add(id);
        turn.publish({ type: "item.started", itemId: id, title: "line" in update ? update.line : step.label, input: JSON.stringify({ [RUN_STEP_MARK]: run, name, step: step.id, action: index }) });
      }
      if (!("line" in update)) turn.publish({ type: "item.completed", itemId: id, ok: update.ok, output: JSON.stringify({ state: update.ok ? "done" : "failed", ...(update.ok ? {} : { error: update.output }) }) });
    },
    ended(run: string, name: string, step: WorkflowStep, result: StepResult) {
      start(run, name, step);
      turn.publish({
        type: "item.completed", itemId: itemId(run, step), ok: result.state !== "failed",
        output: JSON.stringify({ state: result.state, ...(result.case ? { case: result.case } : {}), ...(result.error ? { error: result.error } : {}), ...(result.detail ? { detail: boundedDetail(result.detail) } : {}) }),
      });
    },
  };
}

/** A script Skill Burger the bot may run by this name: its approved program, why it can't run, or null for none. */
export type ScriptLookup = (botId: string, name: string) => { source: string; sha256: string } | { error: string } | null;

export function createSkillBurgerRuns(deps: {
  dataDir: string; root?: string; host?: BurgerHostDeps; executors?: (turn: BurgerTurn) => StepExecutors; scripts?: ScriptLookup;
  ran?: (use: { name: string; botId: string; threadId: string }) => void;
}) {
  const states = createRunStates(join(deps.dataDir, "skill-burger-runs"));
  const scriptRuns = createScriptRuns(join(deps.dataDir, "skill-burger-scripts"));
  const recoverStore = (label: string, store: { recover(): number }) => {
    try {
      store.recover();
    } catch (error) {
      console.warn(`skill burger: could not recover paused ${label}`, error);
    }
  };
  recoverStore("runs", states);
  recoverStore("script runs", scriptRuns);
  const scripts = createScriptBurgers(scriptRuns);
  const history = createRunHistory(join(deps.dataDir, "skill-burger-runs"));
  const editUndo = createEditUndo(deps.root ?? skillsLibraryRoot());
  const open = new Map<string, Set<string>>();
  const executors = (turn: BurgerTurn) => deps.executors?.(turn) ?? createExecutors({ botId: turn.botId, cwd: turn.cwd, internal: turn.internal, ...(turn.connected ? { connected: turn.connected } : {}), ...(turn.desk ? { desk: turn.desk } : {}) });
  const scriptTurn = (turn: BurgerTurn, signal: AbortSignal): ScriptTurn => ({ botId: turn.botId, threadId: turn.threadId, exec: executors(turn), publish: (event) => turn.publish(event), signal });
  async function runSteps(turn: BurgerTurn, signal: AbortSignal, run: (options: RunDeps) => Promise<RunEnvelope>, lease?: RunLease<RunState>) {
    let beforeSend: RunState | undefined;
    try {
      const envelope = await run({
        exec: executors(turn), events: stepEvents(turn, open), signal,
        save: (state) => lease ? lease.saveNext(state) : states.save(state),
        checkpoint(state) {
          beforeSend = lease?.phase === "p" && state.delegation?.pendingSend && !state.delegation.requests.length ? lease.state : undefined;
          lease ??= states.saveClaimed(state);
          try {
            lease.checkpoint(state);
          } catch (error) {
            if (state.delegation?.requests.length) {
              try {
                lease.saveNext(state);
              } catch {
                // Never release an older checkpoint that can resend accepted work.
                lease.commit();
              }
            }
            throw error;
          }
        },
        release: () => beforeSend ? lease?.saveNext(beforeSend) : lease?.release(),
      });
      if (envelope.status !== "cancelled") lease?.commit();
      return envelope;
    } finally {
      lease?.release();
    }
  }

  const finished = (turn: BurgerTurn, name: string | undefined, envelope: RunEnvelope) => {
    if (envelope.status !== "needs_input") open.delete(envelope.run);
    if (name) history.record({ name, botId: turn.botId, threadId: turn.threadId }, envelope);
    return envelope;
  };

  const internalRoutes = (turn: BurgerTurn): RouteHandler => async ({ req, res, path, method, json, readBody }) => {
    if (method !== "POST" || ![RUN_PATH, RESUME_PATH, EDIT_PATH, UNDO_PATH].includes(path)) return PASS;
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    if (res.destroyed) controller.abort();
    const body = await readBody(req);
    if (path === RUN_PATH) {
      const parsed = runBody.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "run_workflow needs the Skill Burger's name." });
      const found = findWorkflowSkill(turn.botId, parsed.data.name, deps.root);
      if (!found) {
        const listed = workflowSkillListed(turn.botId, parsed.data.name, deps.root);
        if (listed !== false) {
          return json(res, 422, { error: "The saved workflow could not be verified. Check the skill library before running it again." });
        }
        // A script Skill Burger: a skill of this bot's whose references/script.md holds an approved program.
        const script = deps.scripts?.(turn.botId, parsed.data.name);
        if (!script) return json(res, 404, { error: `No Skill Burger named "${parsed.data.name}" here. Check the names in your skills index.` });
        if ("error" in script) return json(res, 422, { error: script.error });
        deps.ran?.({ name: parsed.data.name, botId: turn.botId, threadId: turn.threadId });
        const envelope = await scripts.start({ name: parsed.data.name, source: script.source, ...(parsed.data.args ? { args: parsed.data.args } : {}) }, scriptTurn(turn, controller.signal));
        return json(res, 200, finished(turn, parsed.data.name, envelope));
      }
      deps.ran?.({ name: parsed.data.name, botId: turn.botId, threadId: turn.threadId });
      const envelope = await runSteps(turn, controller.signal, (options) => startRun({ name: parsed.data.name, botId: turn.botId, threadId: turn.threadId, sha256: found.sha256, workflow: found.workflow, fileTargets: found.fileTargets, ...(parsed.data.args ? { args: parsed.data.args } : {}) }, options));
      return json(res, 200, finished(turn, parsed.data.name, envelope));
    }
    if (path === RESUME_PATH) {
      const parsed = resumeBody.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "Resume needs the run's token and your response." });
      const { run, response } = parsed.data;
      if (scriptRuns.has(run)) {
        const lease = scriptRuns.claim(run, turn.botId);
        if (!lease) return json(res, 404, { error: "That run can't be resumed: it finished, was resumed already, or is more than a day old." });
        const { name, source } = lease.state;
        try {
          let still: ReturnType<ScriptLookup>;
          try {
            still = deps.scripts ? deps.scripts(turn.botId, name) : { source, sha256: "" };
          } catch (error) {
            console.warn("skill burger: could not look up a paused run's script", error);
            still = { error: "The skill couldn't be read just now." };
          }
          if (!still) {
            lease.commit();
            return json(res, 404, { error: `No Skill Burger named "${name}" here any more, so this run has ended.` });
          }
          if ("error" in still) return json(res, 422, { error: `${still.error} The run still waits: resume it again once that is fixed.` });
          const envelope = await scripts.resume(lease, response, scriptTurn(turn, controller.signal));
          return json(res, 200, finished(turn, name, envelope));
        } finally {
          lease.release();
        }
      }
      const lease = states.claim(run, turn.botId);
      if (!lease) return json(res, 404, { error: "That run can't be resumed: it finished, was resumed already, or is too old (a day, or a week when it stopped at a failed step)." });
      const state = lease.state;
      try {
        if (!findWorkflowSkill(turn.botId, state.name, deps.root)) {
          if (workflowSkillListed(turn.botId, state.name, deps.root) === false) {
            lease.commit();
            return json(res, 404, { error: `No Skill Burger named "${state.name}" here any more, so this run has ended.` });
          }
          return json(res, 422, { error: `The Skill Burger "${state.name}" couldn't be read just now. The run still waits: resume it again once that is fixed.` });
        }
        const envelope = await runSteps(turn, controller.signal, (options) => resumeRun({ ...state, threadId: turn.threadId }, response, options), lease);
        return json(res, 200, finished(turn, state.name, envelope));
      } finally {
        lease.release();
      }
    }
    if (path === UNDO_PATH) {
      const parsed = undoBody.safeParse(body);
      const kept = parsed.success ? editUndo.take(parsed.data.undo) : null;
      if (!kept) return json(res, 404, { error: "There is nothing to undo with that id." });
      const found = findWorkflowSkill(turn.botId, kept.name, deps.root);
      if (!found) return json(res, 404, { error: "That Skill Burger is gone." });
      if (!turn.mayEditBurgers) return json(res, 403, { error: CANT_EDIT });
      const restored = replaceWorkflowSkill({ name: kept.name, workflow: kept.previous, fileTargets: kept.fileTargets, sha256: kept.sha256, root: deps.root });
      if ("stale" in restored) return json(res, 409, { error: "The Skill Burger changed since; undo isn't safe now." });
      return "error" in restored ? json(res, 422, restored) : json(res, 200, { skill: restored });
    }
    const raw = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const name = typeof raw.name === "string" ? raw.name : "";
    const { name: _name, ...rest } = raw;
    const edit = editSchema.safeParse(rest);
    if (!name || !edit.success) return json(res, 400, { error: `workflow_edit needs name and a change: ${edit.success ? "name" : edit.error.issues[0]?.message ?? ""}` });
    const found = findWorkflowSkill(turn.botId, name, deps.root);
    if (!found) return json(res, 404, { error: `No Skill Burger named "${name}" here.` });
    if (!turn.mayEditBurgers) return json(res, 403, { error: CANT_EDIT });
    const next = applyEditWithTargets(found.workflow, edit.data, found.fileTargets);
    if ("error" in next) return json(res, 422, next);
    const saved = replaceWorkflowSkill({ name, ...next, sha256: found.sha256, root: deps.root });
    if ("stale" in saved) return json(res, 409, { error: "The Skill Burger changed meanwhile; read it again and retry." });
    if ("error" in saved) return json(res, 422, saved);
    return json(res, 200, { skill: saved, undo: editUndo.keep(name, found.workflow, saved.sha256, found.fileTargets) });
  };

  /** The routes for one agents tool call: `authorization` is the bearer it came with. */
  const routesFor = (calling: CallingTurn, authorization: string | undefined): RouteHandler => (ctx) =>
    ctx.method === "POST" && [RUN_PATH, RESUME_PATH, EDIT_PATH, UNDO_PATH].includes(ctx.path) && deps.host
      ? internalRoutes(burgerTurn(deps.host, calling, authorization))(ctx)
      : Promise.resolve(PASS);

  /** For a turn the teammates' replies resume: the line that sends it back into the run it paused for them. */
  const waitingNote = (threadId: string, handoffs: readonly string[]): string | null => {
    const waiting = states.waitingIn(threadId, handoffs);
    return waiting ? `These replies are for the Skill Burger "${waiting.name}": first call run_workflow with resume ${JSON.stringify(waiting.id)} and response "back", then do what it says.` : null;
  };

  return { internalRoutes, routesFor, history, waitingNote };
}
