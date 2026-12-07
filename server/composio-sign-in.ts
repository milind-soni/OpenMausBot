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

const createdSchema = z.object({ id: z.string().min(1), expiresAt: z.string().optional() });
const polledSchema = z.object({ status: z.string(), api_key: z.string().nullable().optional() });

export type SignInState =
  | { state: "none" }
  | { state: "waiting"; url: string }
  | { state: "linked"; key: string }
  | { state: "timedOut" }
  | { state: "refused"; reason: string };

interface Pending { id: string; verifier: string; url: string; deadline: number; polledAt: number }

export function createComposioSignIn(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  let pending: Pending | null = null;

  return {
    async start(): Promise<SignInState> {
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const res = await fetch(`${apiBase()}/cli/create-session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "user", source: "OpenMausBot", code_challenge: challenge, code_challenge_method: "S256" }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(await responseError(res, `Composio sign-in: HTTP ${res.status}`));
      const created = createdSchema.parse(await res.json());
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
      const res = await fetch(`${apiBase()}/cli/get-session?${new URLSearchParams({ id: current.id })}`, {
        headers: { "x-cli-session-secret": current.verifier },
        signal: AbortSignal.timeout(15_000),
      });
      if (pending !== current) return pending ? { state: "waiting", url: pending.url } : { state: "none" };
      if (res.status >= 400 && res.status < 500) {
        pending = null;
        return { state: "refused", reason: await responseError(res, `HTTP ${res.status}`) };
      }
      if (!res.ok) return { state: "waiting", url: current.url };
      const body = polledSchema.parse(await res.json());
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
