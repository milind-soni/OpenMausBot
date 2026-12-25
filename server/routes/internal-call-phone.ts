// call_phone: a bot rings its owner's phone for a Live call and is told how the ring ended (docs/phone-push.md "Rings").
// The reason stays in the bot's own transcript (its tool call); the ring carries the bot's name and ids only.
import type { RingOutcome } from "../../shared/phone-push.ts";
import type { PhoneRings } from "../phone-ring.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export const CALL_PHONE_PATH = "/api/internal/call-phone";

export interface InternalCallPhoneRouteDeps {
  readBody(): Promise<unknown>;
  /** Why this turn may not ring (a Team Cloud, a room, no Live calls, not the owner's own turn), or null. */
  refusal(): string | null;
  turn: { botId: string; botName: string; threadId: string };
  rings: Pick<PhoneRings, "ring">;
}

const TEXT: Record<Exclude<RingOutcome, "unavailable">, string> = {
  answered: "They answered. A Live call with you is starting in this chat: talk to them there.",
  declined: "They declined the call. If it still matters, send them a message instead.",
  missed: "They did not answer within 30 seconds. If it still matters, send them a message instead.",
};

export function createInternalCallPhoneRoutes(deps: InternalCallPhoneRouteDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (method !== "POST" || path !== CALL_PHONE_PATH) return PASS;
    const raw = await deps.readBody();
    const reason = raw && typeof raw === "object" ? (raw as { reason?: unknown }).reason : undefined;
    if (typeof reason !== "string" || !reason.trim() || reason.length > 200) return json(res, 400, { error: "Give a short reason (at most 200 characters)." });
    const refusal = deps.refusal();
    if (refusal) return json(res, 403, { error: refusal });
    const { botId, botName, threadId } = deps.turn;
    const result = await deps.rings.ring({ botId, botName, threadId });
    const text = result.outcome === "unavailable" ? `The phone was not rung. ${result.why ?? ""} Send them a message instead.`.replace(/\s+/g, " ") : TEXT[result.outcome];
    return json(res, 200, { outcome: result.outcome, text });
  };
}
