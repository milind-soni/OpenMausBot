// Fails closed once configured: an unanswered check must never read as "the person released control", nor as "a person
// took control", whose text is reserved for the harness saying a person holds the computer.
import { readBoundedJson } from "./drivers/openai-chat-fetch.ts";

/** Under the 60 seconds an engine may give one tool call (Codex's default), with room for the action itself. */
export const CONTROL_WAIT_MS = 45_000;
/** A call that waited longer is not performed: a late action could outlive a call the engine already retried, and happen twice. */
export const CONTROL_ACT_WITHIN_MS = 5_000;
/** Past the harness's longest answer, so a check it still legitimately holds is never cut off and misread. */
const READ_TIMEOUT_MS = CONTROL_WAIT_MS + 10_000;
/** The harness answers a few small fields; a reply past this is not one, and is never buffered whole. */
const MAX_CONTROL_RESPONSE_BYTES = 64 * 1024;
const WAIT_WORDS = `${CONTROL_WAIT_MS / 1000} seconds`;

/** Only while a person holds the computer (the harness marks it `reason: "person"`). */
export const CONTROL_REFUSAL_PLAIN =
  "A person has taken control of this computer, so this call was NOT performed. " +
  "Do not act until they hand it back — the screen is changing under their hands. " +
  `To wait for them, take a screenshot: each computer call waits up to ${WAIT_WORDS} and returns as soon as they hand control back. ` +
  "Meanwhile you may work on anything that does not need this computer.";
/** Not forwarded: a click composed before their hands moved must never land on whatever is under it now. */
export const CONTROL_HANDED_BACK =
  "The person has handed this computer back. This call was NOT performed — the screen may have changed while they had it. " +
  "Take a fresh screenshot, then continue the task.";
export const CONTROL_WAITED =
  "This computer is free now, but this call had to wait for it, so it was NOT performed. " +
  "Call again. If you meant to click or type from an earlier screenshot, take a fresh one first — the screen may have changed while you waited.";
/** Only when the server knows this turn now holds the computer's seat: a late bridge answer or a wake-up wait proves no hand-over. */
export const CONTROL_WAITED_HELD =
  "This computer is free now, but this call had to wait for it, so it was NOT performed. This turn now has this computer. " +
  "Call again. If you meant to click or type from an earlier screenshot, take a fresh one first — the screen may have changed while you waited.";
/** The bridge's own answer for a call that sat behind the previous one: nothing says the computer was busy. */
export const CONTROL_CALL_LATE =
  "This call waited too long before it could run, so it was NOT performed. " +
  "Call again. If you meant to click or type from an earlier screenshot, take a fresh one first — the screen may have changed while you waited.";
/** The bridge's own answers for a call that was cancelled, or whose turn ended, before it had its result. */
export const CONTROL_CALL_STOPPED =
  "This call was stopped before it finished, so part of it may already have happened. " +
  "Take a fresh screenshot to see where this computer stands before you do anything else on it.";
export const CONTROL_CALL_STOPPED_BY_PERSON =
  "A person took control of this computer, so this call was stopped before it finished and part of it may already have happened. " +
  "If they still have it, your next call waits for them to hand it back. Take a fresh screenshot before you do anything else on it.";
export const CONTROL_CALL_WITHDRAWN = "This call was cancelled before it ran, so it was NOT performed.";
/** The bridge's own answer while the computer's helper is still starting again behind it. */
export const CONTROL_RESTARTING =
  "Computer control is still starting again, so this call was NOT performed. " +
  "Try again in a few seconds. If you meant to click or type from an earlier screenshot, take a fresh one first — the screen may have changed while you waited.";
export const CONTROL_BUSY_OPENING = "Another thread is using this computer.";
const NOT_CHECKED = "No screen or app state was checked.";
/** Another turn holds the seat right now; never says who, since the waiting model may not be allowed to see that thread. */
export const CONTROL_BUSY =
  `${CONTROL_BUSY_OPENING} This call was not performed. ${NOT_CHECKED} ` +
  `To check again, take a screenshot (each computer call waits up to ${WAIT_WORDS}) instead of ending your turn.`;
export const CONTROL_NOT_READY_OPENING = "This computer is not ready for this turn yet";
export const CONTROL_NOT_READY =
  `${CONTROL_NOT_READY_OPENING}, so this call was NOT performed. It may still be starting or being prepared; no screen or app state was checked. ` +
  `To keep waiting, take a screenshot (each computer call waits up to ${WAIT_WORDS}).`;
export const CONTROL_UNCONFIRMED =
  "OpenMausBot could not confirm that this computer is free, so this call was NOT performed and nothing happened on the screen. " +
  "Retry in a few seconds.";
/** The gate no longer accepts this call's turn capability (401: the turn settled, or its computer was switched or taken back), so no retry can succeed. */
export const CONTROL_TURN_ENDED =
  "This turn no longer has access to this computer (the turn already ended, or the computer was switched or taken back), so this call was NOT performed and nothing happened on the screen. " +
  "Retrying will not help: stop calling the computer tools now and end your turn. The computer can be used again in a new turn.";

export interface ControlState {
  takeSequence?: number;
  /** Differs from one turn to the next. */
  turn?: number;
  startupMs?: number;
  held: boolean;
  helpOpen: boolean;
  /** "person" only when the harness says a person holds the computer. */
  reason?: "person";
  blockedReason?: string;
}

export interface ControlClient {
  /** `call`: what a tools/call would open, sent along so a first ask can name it; such a read is never cached. */
  state(fresh?: boolean, call?: Record<string, string>): Promise<ControlState>;
  readonly configured: boolean;
}

const DISENGAGED: ControlState = { held: false, helpOpen: false };
const UNCONFIRMED: ControlState = { held: true, helpOpen: false, blockedReason: CONTROL_UNCONFIRMED };
export const TURN_ENDED: ControlState = { held: true, helpOpen: false, blockedReason: CONTROL_TURN_ENDED };

export function controlRefusal(state: Pick<ControlState, "reason" | "blockedReason">): string {
  return state.blockedReason ?? (state.reason === "person" ? CONTROL_REFUSAL_PLAIN : CONTROL_UNCONFIRMED);
}

export function createControlClient(options?: {
  url?: string;
  token?: string;
  cacheMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): ControlClient {
  const url = options?.url ?? process.env.OMB_CONTROL_URL ?? "";
  const token = options?.token ?? process.env.OMB_CONTROL_TOKEN ?? "";
  const cacheMs = options?.cacheMs ?? 750;
  const timeoutMs = options?.timeoutMs ?? READ_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const configured = Boolean(url && token);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  let cachedAt = 0;
  let cached: ControlState = DISENGAGED;

  async function read(call?: Record<string, string>): Promise<ControlState> {
    try {
      let target = url;
      if (call && Object.keys(call).length) {
        const withCall = new URL(url);
        for (const [key, value] of Object.entries(call)) withCall.searchParams.set(key, value);
        target = withCall.href;
      }
      const res = await fetchImpl(target, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 401 || !res.ok) {
        // Nothing in the body is read, so it is not left holding the connection.
        void res.body?.cancel().catch(() => {});
        return res.status === 401 ? TURN_ENDED : UNCONFIRMED;
      }
      // Too large, cut off or not JSON reads as no answer: the check fails closed.
      const body = await readBoundedJson(res, MAX_CONTROL_RESPONSE_BYTES).catch(() => null) as {
        takeSequence?: unknown;
        turn?: unknown;
        startupMs?: unknown;
        held?: unknown;
        helpOpen?: unknown;
        reason?: unknown;
        blockedReason?: unknown;
      } | null;
      if (typeof body?.held !== "boolean" || typeof body?.helpOpen !== "boolean") return UNCONFIRMED;
      return {
        held: body.held,
        ...(typeof body.takeSequence === "number" && Number.isSafeInteger(body.takeSequence) ? { takeSequence: body.takeSequence } : {}),
        ...(typeof body.turn === "number" ? { turn: body.turn } : {}),
        ...(typeof body.startupMs === "number" && Number.isSafeInteger(body.startupMs) && body.startupMs > 0 && body.startupMs <= CONTROL_WAIT_MS ? { startupMs: body.startupMs } : {}),
        helpOpen: body.helpOpen,
        ...(body.reason === "person" ? { reason: "person" as const } : {}),
        ...(typeof body.blockedReason === "string" && body.blockedReason.trim() ? { blockedReason: body.blockedReason } : {}),
      };
    } catch {
      return UNCONFIRMED;
    }
  }

  return {
    configured,
    async state(fresh = false, call?: Record<string, string>): Promise<ControlState> {
      if (!configured) return DISENGAGED;
      const now = Date.now();
      if (!fresh && !call && now - cachedAt < cacheMs) return cached;
      cached = await read(call);
      cachedAt = Date.now();
      return cached;
    },
  };
}
