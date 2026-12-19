// Sign in with Composio: the browser login Composio's own CLI uses for `composio login` (ComposioHQ/composio @ 59da5d7e,
// ts/packages/cli/src/effects/browser-login.ts and authorization-poll.ts): a CLI session is created with scope "user",
// the person approves it at the dashboard's `?cliKey=<id>` page, and polling the session returns their personal key once
// it is linked. The session is bound to a PKCE S256 secret (`code_challenge`, then `x-cli-session-secret` on every poll,
// API v3.1, Dec 2026), so a leaked approval link can't be used to fetch the key.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

import { apiBase, responseError } from "./composio-project.ts";

export const SIGN_IN_PAGE = process.env.OMB_COMPOSIO_WEB ?? "https://dashboard.composio.dev/";
/** The CLI's own bound (AUTHORIZATION_TIMEOUT_MINUTES): a longer wait outlives the session it waits for. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** The CLI's poll interval (AUTHORIZATION_POLL_INTERVAL_SECONDS); polls closer together reuse the last answer. */
const POLL_EVERY_MS = 5_000;
const SIGN_IN_RESPONSE_MAX_BYTES = 64 * 1024;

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

const createdSchema = z.object({ id: z.string().min(1), expiresAt: z.string().optional() });
const polledSchema = z.object({ status: z.string(), api_key: z.string().nullable().optional() });

export type SignInState =
  | { state: "none" }
  | { state: "waiting"; url: string }
  | { state: "linked"; key: string }
  | { state: "timedOut" }
  | { state: "refused"; reason: string };

interface Pending { id: string; verifier: string; url: string; deadline: number; polledAt: number }

export function createComposioSignIn(options: { now?: () => number; fetchImpl?: typeof fetch } = {}) {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  let pending: Pending | null = null;

  return {
    async start(): Promise<SignInState> {
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const res = await fetchImpl(`${apiBase()}/cli/create-session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "user", source: "OpenMausBot", code_challenge: challenge, code_challenge_method: "S256" }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(await responseError(res, `Composio sign-in: HTTP ${res.status}`));
      const created = createdSchema.parse(await readBoundedJson(res, SIGN_IN_RESPONSE_MAX_BYTES));
      const expires = created.expiresAt ? Date.parse(created.expiresAt) : Number.NaN;
      const url = `${SIGN_IN_PAGE}?${new URLSearchParams({ cliKey: created.id })}`;
      pending = { id: created.id, verifier, url, deadline: Math.min(now() + SIGN_IN_TIMEOUT_MS, Number.isFinite(expires) ? expires : Infinity), polledAt: 0 };
      return { state: "waiting", url };
    },

    /** One poll at most every few seconds. A linked answer is handed out once: the key then lives only where it is saved. */
    async poll(): Promise<SignInState> {
      if (!pending) return { state: "none" };
      const current = pending;
      if (now() >= current.deadline) {
        pending = null;
        return { state: "timedOut" };
      }
      if (now() - current.polledAt < POLL_EVERY_MS) return { state: "waiting", url: current.url };
      current.polledAt = now();
      const res = await fetchImpl(`${apiBase()}/cli/get-session?${new URLSearchParams({ id: current.id })}`, {
        headers: { "x-cli-session-secret": current.verifier },
        signal: AbortSignal.timeout(15_000),
      });
      if (pending !== current) {
        cancelResponseBody(res);
        return pending ? { state: "waiting", url: pending.url } : { state: "none" };
      }
      if (res.status >= 400 && res.status < 500) {
        pending = null;
        return { state: "refused", reason: await responseError(res, `HTTP ${res.status}`) };
      }
      if (!res.ok) {
        cancelResponseBody(res);
        return { state: "waiting", url: current.url };
      }
      const raw = await readBoundedJson(res, SIGN_IN_RESPONSE_MAX_BYTES);
      if (pending !== current) return pending ? { state: "waiting", url: pending.url } : { state: "none" };
      const body = polledSchema.parse(raw);
      if (body.status !== "linked") return { state: "waiting", url: current.url };
      pending = null;
      if (!body.api_key?.trim().startsWith("uak_")) return { state: "refused", reason: "Composio linked the sign-in but sent no personal key" };
      return { state: "linked", key: body.api_key.trim() };
    },

    cancel(): void {
      pending = null;
    },
  };
}

export type ComposioSignIn = ReturnType<typeof createComposioSignIn>;
