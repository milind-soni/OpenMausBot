// A failed turn is stored as an activity row named "error: <what went wrong>",
// in a 1:1 chat and a room alike. A place that could not be used also stores
// its state, so the app words it again in the reader's language; the words
// stay English and whole for the phones, which read only them.
import type { PlaceRow } from "./place-view.ts";
import type { ServerText, ServerTextParams } from "./server-text.ts";

const MARKER = "error:";
type CreditRefusal = "used_up" | "ended" | "paused" | "too_low";

/** The longest cause a row keeps. Clients wrap the row and show it whole, so
 * this only bounds a pathological message (a provider's HTML body, a stack
 * trace); a sentence a person acts on fits, its next action included. */
export const FAILED_TURN_MAX_CHARS = 600;

export interface FailedTurnTool {
  name: string;
  ok: false;
  /** fixed by installing or signing in, not by retrying */
  setup?: boolean;
  terminal?: boolean;
  /** the installed Claude Code is too old for the model */
  claudeUpdate?: boolean;
  /** the place this turn could not use, and where that place came from */
  place?: PlaceRow;
  /** epoch ms when the usage limit that stopped this turn resets, when the engine said */
  limitResetsAt?: number;
  /** the Cloud's Claude credit refused this turn; `name` keeps why */
  trialCredit?: CreditRefusal;
  /** Catalog key for the cause, when it is one of the server's fixed notices; `name` keeps the English. */
  nameCode?: string;
  /** Values for the placeholders of `nameCode`. */
  nameParams?: ServerTextParams;
  /** the turn's reply came back; only a step it ran failed or wasn't allowed */
  partial?: boolean;
  /** the model never received this turn's prompt, so Retry can keep the live session */
  unsent?: true;
}

/** The activity row a failed turn is stored as. */
export function failedTurnTool(
  cause: string,
  flags: { setup?: boolean; terminal?: boolean; claudeUpdate?: boolean; place?: PlaceRow; limitResetsAt?: number; partial?: boolean; unsent?: true; trialCredit?: CreditRefusal; text?: ServerText } = {},
): FailedTurnTool {
  const words = cause.length > FAILED_TURN_MAX_CHARS ? `${cause.slice(0, FAILED_TURN_MAX_CHARS - 1)}…` : cause;
  return {
    name: `${MARKER} ${words}`,
    ok: false,
    ...(flags.setup ? { setup: true } : {}),
    ...(flags.terminal ? { terminal: true } : {}),
    ...(flags.claudeUpdate ? { claudeUpdate: true } : {}),
    ...(flags.place ? { place: flags.place } : {}),
    ...(flags.limitResetsAt ? { limitResetsAt: flags.limitResetsAt } : {}),
    ...(flags.trialCredit ? { trialCredit: flags.trialCredit } : {}),
    ...(flags.text ? { nameCode: flags.text.key, ...(flags.text.params ? { nameParams: flags.text.params } : {}) } : {}),
    ...(flags.partial ? { partial: true } : {}),
    ...(flags.unsent ? { unsent: true } : {}),
  };
}

/** The cause a failed-turn row carries, without its marker; null for any
 * other activity row. */
export function failedTurnCause(name: string): string | null {
  return name.startsWith(MARKER) ? name.slice(MARKER.length).trim() : null;
}
