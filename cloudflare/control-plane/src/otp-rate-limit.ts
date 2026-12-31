import { z } from "zod";

import { errorResponse } from "./http";

const OTP_SEND_PATHS = new Set([
  "/api/auth/email-otp/send-verification-otp",
  "/api/auth/email-otp/request-password-reset",
  "/api/auth/forget-password/email-otp",
]);
const RECIPIENT_WINDOW_MS = 15 * 60 * 1_000;
const RECIPIENT_MAX_ATTEMPTS = 3;
const RETENTION_MS = 24 * 60 * 60 * 1_000;
const UTF8 = new TextEncoder();
const recipientSchema = z.object({
  email: z.string().trim().min(1).max(254).toLowerCase(),
});

let cachedHmacKey: { secret: string; key: Promise<CryptoKey> } | null = null;

function hmacKeyFor(secret: string): Promise<CryptoKey> {
  if (!cachedHmacKey || cachedHmacKey.secret !== secret) {
    cachedHmacKey = {
      secret,
      key: crypto.subtle.importKey(
        "raw",
        UTF8.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    };
  }
  return cachedHmacKey.key;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function recipientKey(email: string, secret: string): Promise<string> {
  const key = await hmacKeyFor(secret);
  return hex(await crypto.subtle.sign("HMAC", key, UTF8.encode(email)));
}

async function normalizedRecipient(request: Request): Promise<string | null> {
  try {
    const parsed = recipientSchema.safeParse(await request.clone().json());
    return parsed.success ? parsed.data.email : null;
  } catch {
    return null;
  }
}

/**
 * Refuses with `429 rate_limited` and the seconds left (`Retry-After`) when the
 * recipient limit is exhausted. Invalid requests keep flowing to Better Auth
 * for validation. Security: the count is per requested address and is taken
 * before any account lookup, so the refusal never depends on whether the
 * address has an account.
 */
export async function limitedOTPResponse(request: Request, env: Env, url?: URL): Promise<Response | null> {
  const pathname = (url ?? new URL(request.url)).pathname;
  if (request.method !== "POST" || !OTP_SEND_PATHS.has(pathname)) return null;

  const email = await normalizedRecipient(request);
  if (!email) return null;

  const now = Date.now();
  const windowCutoff = now - RECIPIENT_WINDOW_MS;
  const key = await recipientKey(email, env.BETTER_AUTH_SECRET);
  // The limit and its retention sweep share one D1 batch: one round trip and
  // one transaction. The sweep never removes a row this request just wrote.
  const [result, , limit] = await env.DB.batch<{ window_started_at: number }>([
    env.DB.prepare(
      `INSERT INTO otp_recipient_rate_limits
        (recipient_key, window_started_at, attempts, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(recipient_key) DO UPDATE SET
         window_started_at = CASE
           WHEN window_started_at <= ? THEN excluded.window_started_at
           ELSE window_started_at
         END,
         attempts = CASE
           WHEN window_started_at <= ? THEN 1
           ELSE attempts + 1
         END,
         updated_at = excluded.updated_at
       WHERE window_started_at <= ? OR attempts < ?`,
    ).bind(key, now, now, windowCutoff, windowCutoff, windowCutoff, RECIPIENT_MAX_ATTEMPTS),
    env.DB.prepare(
      "DELETE FROM otp_recipient_rate_limits WHERE updated_at < ?",
    ).bind(now - RETENTION_MS),
    env.DB.prepare(
      "SELECT window_started_at FROM otp_recipient_rate_limits WHERE recipient_key = ?",
    ).bind(key),
  ]);
  if (result.meta.changes !== 0) return null;

  const response = errorResponse(429, "rate_limited");
  const windowEndsAt = limit.results[0].window_started_at + RECIPIENT_WINDOW_MS;
  response.headers.set("retry-after", String(Math.ceil((windowEndsAt - now) / 1_000)));
  return response;
}
