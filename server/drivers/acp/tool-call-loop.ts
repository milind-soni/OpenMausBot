import type { SendTurnInput } from "../../contracts.ts";

/** Qwen Code's ACP `session/prompt` refusal (JSON-RPC data.code LOOP_DETECTED) when its tool-call
 * loop guard stops a turn. Qwen keeps the session; the next prompt is how the turn continues. */
const LOOP_DETECTED = "LOOP_DETECTED";
const LOOP_MESSAGE = "Tool-call loop protection stopped this turn.";

const CONTINUED = Symbol("toolCallLoopContinued");

export const TOOL_CALL_LOOP_CONTINUE =
  "Continue from the results you already have. Do not repeat a tool call you already made. Reply to the conversation in your own words.";

export function toolCallLoopStopped(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === "object" && (data as { code?: unknown }).code === LOOP_DETECTED) return true;
  const message = error instanceof Error ? error.message : "";
  return message.includes(LOOP_MESSAGE);
}

export function toolCallLoopContinued(turn: object): boolean {
  return (turn as { [CONTINUED]?: boolean })[CONTINUED] === true;
}

/** A steer prompt that failed on the stopped attempt is kept on that attempt's steering, which the continuation
 * replaces: wait for the steers still out, then hand a failure back so the turn does not end as a success.
 * A steer can wait on an open approval, which only settlement cancels, so the wait also ends once blocked() is true. */
export async function toolCallLoopSteerFailure(steering?: { promptAnswered(): Promise<void> | null; failure?: unknown; failures?: unknown[] }, blocked?: () => boolean): Promise<unknown> {
  const drained = Promise.resolve(steering?.promptAnswered()).then(() => undefined, () => undefined);
  if (!blocked) await drained;
  else if (!blocked()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const opened = new Promise<void>((resolve) => {
      const check = () => { if (blocked()) resolve(); else timer = setTimeout(check, 50); };
      check();
    });
    try { await Promise.race([drained, opened]); } finally { clearTimeout(timer); }
  }
  // A steer prompt that ended with the same loop stop is the stopped run itself, not a lost follow-up.
  // Any other failure is handed back, whichever steer failed first.
  const failures = steering?.failures ?? (steering?.failure !== undefined ? [steering.failure] : []);
  return failures.find((failure) => !toolCallLoopStopped(failure));
}

export function toolCallLoopFollowUp(turn: SendTurnInput, sessionId: string): SendTurnInput {
  return Object.assign({
    ...turn,
    text: TOOL_CALL_LOOP_CONTINUE,
    images: undefined,
    videos: undefined,
    startupRecovery: undefined,
    sessionReset: undefined,
    resumeCursor: sessionId,
  }, { [CONTINUED]: true });
}
