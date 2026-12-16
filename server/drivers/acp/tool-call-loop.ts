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

/** One follow-up on the session that just stopped. The room or chat prompt already went out; this one only says how to finish. */
export function toolCallLoopFollowUp(turn: SendTurnInput, sessionId: string): SendTurnInput {
  return Object.assign({
    ...turn,
    text: TOOL_CALL_LOOP_CONTINUE,
    system: undefined,
    systemStable: undefined,
    systemVolatile: undefined,
    images: undefined,
    videos: undefined,
    startupRecovery: undefined,
    sessionReset: undefined,
    resumeCursor: sessionId,
  }, { [CONTINUED]: true });
}
