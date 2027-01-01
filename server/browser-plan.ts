// One bot action on a session whose engine runs beside its Chrome (browser-remote.ts) as ONE request: the reads before
// it, the action, and the reads after it, in the order the home would make them, with the runner skipping what the home
// would skip (no reads of a Chrome that is not connected, no health read after one that failed, no page read after a
// failed action). The home then runs its own checks unchanged against the answers (BrowserSteps' tape): a click that
// cost ~36 relay round trips costs one (measured on the provider: 65 ms against 1,341 ms in the same region).
// Only an unrecorded call: a recorded step waits for the page to settle and pictures it, which stay separate requests.
import { answerOf, lostStep, stepOutcome, type RemoteEngine } from "./browser-remote.ts";
import type { RelayAnswer } from "./browser-relay.ts";
import { targetCheck, targetRefusal } from "./browser/agent-selector.ts";
import { OBSERVE_PAGE_SCRIPT } from "./browser-tool-shape.ts";
import { RUNNER_MAX_DEADLINE_MS, type RunnerResult, type RunnerStep } from "./cloud-browser/runner.ts";

/** The actions sent as one plan: the page actions agent-browser's MCP runs itself (upload and hover go as commands). */
export const PLANNED_TOOLS: ReadonlySet<string> = new Set(["click", "fill", "type", "press", "check", "uncheck", "select"].map((name) => `agent_browser_${name}`));
/** One read beside Chrome, as the home's own reads are capped (browser-steps.ts PASS_MS). */
const READ_MS = 1_000;
/** The page's text before and after, as the home's observe eval is capped. */
const OBSERVE_MS = 5_000;
/** The reads around the action, on top of the action's own time. */
const AROUND_MS = 20_000;

/** A read the home's checks make, and whether it is one of the page's health reads (which stop at the first that fails). */
export interface PlannedRead { body: Record<string, unknown>; health?: true }
export interface TapeEntry { body: Record<string, unknown>; answer: RelayAnswer | null }

const STATUS = { action: "stream_status" };
const OBSERVE = { action: "evaluate", script: OBSERVE_PAGE_SCRIPT };

/** Runs the plan and answers the action's engine to use for the rest of the call: the action and the two page reads come
 * from the plan, anything else goes to `remote` as before. `start` is called as the plan goes out (it counts as the
 * dispatched action from then on); `tape` hands the reads' answers to the home's checks. Throws as `remote.tool` does when
 * the action's outcome is not known. */
export async function planAction(options: {
  remote: RemoteEngine; tool: string; args: Record<string, unknown>; reads: { before: PlannedRead[]; after: PlannedRead[] };
  actionMs: number; start(): void; tape(before: TapeEntry[], after: TapeEntry[]): void;
}): Promise<RemoteEngine> {
  const { remote, tool, args, reads } = options;
  const steps: RunnerStep[] = [];
  const add = (step: RunnerStep) => steps.push(step) - 1;
  // Every read but the status waits for a connected Chrome: a read of a dead one could start another (browser-relay.ts).
  const read = (body: Record<string, unknown>, status: number | null, group?: string) =>
    add({ kind: "command", body, timeoutMs: READ_MS, ...(status === null ? {} : { if: { step: status, path: "data.connected" } }), ...(group ? { group } : {}) });
  const statusBefore = read(STATUS, null);
  const before = reads.before.map((one) => ({ body: one.body, at: read(one.body, statusBefore, one.health ? "health-before" : undefined) }));
  const check = targetCheck(tool, args);
  const count = check?.action === "evaluate" ? read(check, statusBefore) : null;
  const unique = count === null ? {} : { if: { step: count, path: "data.result", equals: 1 } };
  const observeBefore = add({ kind: "command", body: OBSERVE, timeoutMs: OBSERVE_MS, ...unique });
  const hover = check?.action === "hover" ? read(check, statusBefore) : null;
  const action = add({ kind: "tool", name: tool, arguments: args, timeoutMs: options.actionMs,
    ...(hover === null ? unique : { if: { step: hover, path: "success" } }) });
  const observeAfter = add({ kind: "command", body: OBSERVE, timeoutMs: OBSERVE_MS, if: { step: action, path: "isError", equals: true, not: true } });
  const statusAfter = read(STATUS, null);
  const after = reads.after.map((one) => ({ body: one.body, at: read(one.body, statusAfter, one.health ? "health-after" : undefined) }));
  options.start();
  const results = await remote.plan(steps, Math.min(RUNNER_MAX_DEADLINE_MS, options.actionMs + AROUND_MS));
  const answer = (at: number): RelayAnswer | null => {
    const result: RunnerResult | undefined = results[at];
    return result && "ok" in result && !lostStep(result) && result.value !== undefined ? answerOf(result.value) : null;
  };
  const outcome = results[action]!;
  const checked = count ?? hover;
  const value = checked !== null && "skipped" in outcome && outcome.skipped === "if"
    ? targetRefusal(answer(checked)?.data?.result, answer(checked)?.error, args.selector)
    : stepOutcome(outcome);
  options.tape(
    [{ body: STATUS, answer: answer(statusBefore) }, ...before.map((one) => ({ body: one.body, answer: answer(one.at) }))],
    [{ body: STATUS, answer: answer(statusAfter) }, ...after.map((one) => ({ body: one.body, answer: answer(one.at) }))],
  );
  // The observe eval's answer as the MCP eval the runtime reads it with would give it (parsePageState).
  const observed = (at: number) => {
    const page = answer(at);
    return page?.success && typeof page.data?.result === "string" ? { content: [{ type: "text", text: page.data.result }] } : { isError: true, content: [] };
  };
  let acted = false;
  return {
    ...remote,
    async tool(name, toolArgs, timeoutMs) {
      if (name === "agent_browser_eval" && toolArgs.script === OBSERVE_PAGE_SCRIPT) return observed(acted ? observeAfter : observeBefore);
      if (name === tool && !acted) { acted = true; return value; }
      return remote.tool(name, toolArgs, timeoutMs);
    },
  };
}
