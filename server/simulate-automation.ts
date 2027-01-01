import { automationEvent, matchesResume } from "./routine-events.ts";
import { checkedOutcome, isolatedTools } from "./host/routine-scripts.ts";
import { runScript } from "./routine-script-runner.ts";
import { scriptSha256 } from "./routine-script.ts";
import type { Routine } from "./routines.ts";

export async function simulateAutomation(routine: Routine, value: unknown) {
  const script = routine.script;
  if (routine.schedule.type !== "event" || !script || scriptSha256(script.code) !== script.sha256)
    throw Object.assign(new Error("Choose a saved event script"), { status: 409 });
  const now = Date.now(), event = automationEvent(value, now);
  const checkpoint = routine.scriptRun?.resume;
  if (checkpoint && !matchesResume(checkpoint, event)) return { action: "ignored" };
  if (routine.scriptRun?.result === "pending" && event.type === "workflow.timeout")
    return { action: "quiet", result: { ok: true, result: "unknown" } };
  const result = checkedOutcome(routine, await runScript({
    code: script.code, args: script.args, state: routine.scriptRun?.state ?? null, now, runs: routine.scriptRun?.runs ?? 0,
    event: { ...event }, owner: routine.botId, uses: [], tools: isolatedTools,
  }), Date.now());
  if (!result.ok) return { action: "failed", error: result.error };
  return { action: result.resume ? "wait" : result.send ? "send" : result.done ? "done" : "quiet", result };
}
