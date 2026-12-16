// Fails closed once configured: an unanswered check must never read as "the person released control", nor as "a person
// took control", whose text is reserved for the harness saying a person holds the computer.

/** Under the 60 seconds an engine may give one tool call (Codex's default), with room for the action itself. */
export const CONTROL_WAIT_MS = 45_000;
/** A call that waited longer is not performed: a late action could outlive a call the engine already retried, and happen twice. */
export const CONTROL_ACT_WITHIN_MS = 5_000;
/** Past the harness's longest answer, so a check it still legitimately holds is never cut off and misread. */
const READ_TIMEOUT_MS = CONTROL_WAIT_MS + 10_000;
const MAX_CONTROL_RESPONSE_BYTES = 64 * 1024;
const WAIT_WORDS = `${CONTROL_WAIT_MS / 1000} seconds`;

function cancelResponseBody(response: Response): void {
  void response.body?.cancel?.().catch(() => {});
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const lenHeader = response.headers?.get("content-length");
  const contentLength = lenHeader != null ? Number(lenHeader) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    cancelResponseBody(response);
    return null;
  }

  try {
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const buffer = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder().decode(buffer).replace(/^\uFEFF/, "");
      return JSON.parse(text) as unknown;
    }

    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) return null;
    return JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  } catch {
    return null;
  }
}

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
const TURN_ENDED: ControlState = { held: true, helpOpen: false, blockedReason: CONTROL_TURN_ENDED };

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
      if (res.status === 401) {
        cancelResponseBody(res);
        return TURN_ENDED;
      }
      if (!res.ok) {
        cancelResponseBody(res);
        return UNCONFIRMED;
      }
      const body = await readBoundedJson(res, MAX_CONTROL_RESPONSE_BYTES) as {
        held?: unknown;
        helpOpen?: unknown;
        reason?: unknown;
        blockedReason?: unknown;
      } | null;
      if (typeof body?.held !== "boolean" || typeof body?.helpOpen !== "boolean") return UNCONFIRMED;
      return {
        held: body.held,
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
