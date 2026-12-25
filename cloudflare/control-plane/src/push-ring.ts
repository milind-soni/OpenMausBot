// A bot ringing its owner's phone (README "Phone push relay", "Rings"; docs/phone-push.md "Rings"): a PushKit VoIP push
// on iPhone, which the app must report to CallKit as an incoming call, or a high-priority FCM data message on Android,
// which the app turns into a call notification. Names and ids only, never the bot's reason or any message text.
import { z } from "zod";

import { errorResponse } from "./http";
import { sendToRegistered, type DeviceRow, type PlannedDelivery, type PushConfig } from "./push";

const TOKEN = /^[A-Za-z0-9_:-]{64,4096}$/;
const ID = /^[\w-]{1,120}$/;
const PAIRING = /^[A-Za-z0-9_-]{8,64}$/;
/** A ring lasts 30 s; a little slack for the caller's clock. A push that would outlive this is refused. */
const RING_MAX_MS = 60_000;

function oneLine(max: number) {
  return z.string().min(1).max(max * 4).refine((value) => {
    if (value.trim() !== value || [...value].length > max) return false;
    return !/[\p{Cc}\u2028\u2029]/u.test(value);
  });
}

export const ringSchema = z.strictObject({
  v: z.literal(1),
  token: z.string().regex(TOKEN),
  platform: z.enum(["apns", "fcm"]),
  ring: z.strictObject({
    id: z.string().regex(ID),
    botId: z.string().regex(ID),
    botName: oneLine(80),
    threadId: z.string().regex(ID),
    pairing: z.string().regex(PAIRING).optional(),
    /** When the ring is over (epoch ms). */
    expiresAt: z.number().int().positive().max(8.64e15),
  }),
});
export type RingSendRequest = z.infer<typeof ringSchema>;

/** What the phone reads: `omb` on iPhone, FCM `body` as JSON on Android. */
export function ringData(request: RingSendRequest) {
  const { ring } = request;
  return {
    v: 1,
    kind: "call",
    id: ring.id,
    botId: ring.botId,
    botName: ring.botName,
    threadId: ring.threadId,
    ...(ring.pairing ? { pairing: ring.pairing } : {}),
    expiresAt: ring.expiresAt,
  };
}

/** A ring goes to an APNs token registered for `call` only, or to the FCM token the phone registered (FCM has one token
 * per app); the platform named must be the token's. An over or far-off ring is refused. */
export async function planRing(body: RingSendRequest, row: DeviceRow, config: PushConfig, now: number): Promise<PlannedDelivery | Response> {
  if (body.ring.expiresAt <= now || body.ring.expiresAt > now + RING_MAX_MS) return errorResponse(400, "invalid_request");
  if (row.platform !== body.platform) return errorResponse(404, "push_device_unknown");
  const seconds = Math.max(1, Math.ceil((body.ring.expiresAt - now) / 1_000));
  if (row.platform === "fcm") {
    if (!config.fcm) return errorResponse(503, "push_unavailable");
    return {
      kind: "fcm",
      config: config.fcm,
      payload: { message: { token: body.token, data: { type: "call", body: JSON.stringify(ringData(body)) }, android: { priority: "HIGH", ttl: `${seconds}s` } } },
    };
  }
  if (row.purpose !== "call") return errorResponse(404, "push_device_unknown");
  if (!config.apns) return errorResponse(503, "push_unavailable");
  // No `aps`: PushKit ignores it, and the app reports the call to CallKit itself before it does anything else.
  const expiresInSeconds = Math.floor(body.ring.expiresAt / 1_000) - Math.floor(now / 1_000);
  return { kind: "apns", config: config.apns, pushType: "voip", priority: 10, expiresInSeconds, payload: { omb: ringData(body) } };
}

export async function sendRingPush(request: Request, env: Env, pushFetch: typeof fetch, requestId: string): Promise<Response> {
  return sendToRegistered(request, env, pushFetch, requestId, ringSchema, planRing);
}
