// A person's own Claude subscription sign-in on a Team Cloud (engine-homes/own-claude.ts): any member signs in, checks and
// signs out their own, in their own engine home, while the team's rules allow Claude. An admin's request to the account's
// sign-in routes is their own too: a subscription sign-in is never the team's.
import { signInReasonOf } from "../../shared/sign-in-outcome.ts";
import { ownClaudeAccount, type OwnStatus } from "../engine-homes/own-claude.ts";
import { personKey } from "../person-key.ts";
import type { ProviderAuthSessions } from "../provider-auth-sessions.ts";
import type { SessionRegistry } from "../sessions.ts";
import { userErrorFields } from "../user-errors.ts";
import { PASS } from "./table.ts";
import type { RouteContext } from "./pass.ts";

export interface OwnSignInRouteDeps {
  /** The team's rule that turns this engine off, if any. */
  policy(instance: { instanceId: string; driverKind: string }): string | undefined;
}

type Described = Record<string, unknown> & { instanceId?: unknown; snapshot?: Record<string, unknown> };

/** The engines as this person sees them: a subscription Claude account reads as their own sign-in does. */
export async function withOwnStatus(described: unknown, ctx: Pick<RouteContext, "auth">, deps: OwnSignInRouteDeps | undefined): Promise<unknown> {
  if (!deps || ctx.auth.kind !== "session" || !Array.isArray(described)) return described;
  const person = personKey(ctx.auth.session);
  return Promise.all((described as Described[]).map(async (instance) => {
    const account = typeof instance.instanceId === "string" ? ownClaudeAccount(instance.instanceId) : undefined;
    if (!account) return instance;
    const status: OwnStatus = await account.status(person).catch(() => ({ authenticated: false }));
    const { account: _team, authenticated: _nobody, ...snapshot } = instance.snapshot ?? {};
    return { ...instance, ownSignIn: true, snapshot: { ...snapshot, authenticated: status.authenticated, ...(status.account ? { account: status.account } : {}) } };
  }));
}

const ROUTE = /^\/api\/instances\/([\w.-]+)\/(own-auth|auth)\/(start|complete|cancel|sign-out|status)$/;

/** Answers a person's own sign-in on a Team Cloud; PASS for anything else, which the instance routes answer as before. */
export async function ownSignInRoute(ctx: RouteContext, deps: OwnSignInRouteDeps | undefined, auth: {
  sessions: Pick<SessionRegistry, "isLive">;
  providerAuthSessions: Pick<ProviderAuthSessions, "start" | "status" | "complete" | "cancel" | "signOut" | "revokeOwner">;
  forgetSnapshots(): void;
  instances(): Promise<unknown>;
}): Promise<typeof PASS | void> {
  const { req, res, url, path, method, json, readBody } = ctx;
  const match = ROUTE.exec(path);
  if (!match) return PASS;
  const [, instanceId, kind, action] = match as unknown as [string, string, string, string];
  const account = deps && ctx.auth.kind === "session" ? ownClaudeAccount(instanceId) : undefined;
  if (!account || ctx.auth.kind !== "session") return kind === "own-auth" ? json(res, 404, { error: "unknown instance" }) : PASS;
  const session = ctx.auth.session, owner = session.id;
  const login = account.login(personKey(session));
  if (method !== (action === "status" ? "GET" : "POST")) return PASS;
  res.setHeader("cache-control", "no-store");
  if (method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
  try {
    if (action === "status") {
      const state = await auth.providerAuthSessions.status(login.instanceId, owner, url.searchParams.get("flowId") ?? "");
      if (state.phase !== "waiting") auth.forgetSnapshots();
      return json(res, 200, { auth: state });
    }
    if (action === "start") {
      const refused = deps!.policy({ instanceId, driverKind: "claudeAgent" });
      if (refused) return json(res, 403, { error: refused });
      const started = await auth.providerAuthSessions.start(login, owner);
      if (!auth.sessions.isLive(session.id)) {
        auth.providerAuthSessions.revokeOwner(owner);
        return json(res, 401, { error: "Your session ended. Start a new sign-in." });
      }
      return json(res, 200, { auth: started });
    }
    if (action === "sign-out") {
      await auth.providerAuthSessions.signOut(login, owner);
      auth.forgetSnapshots();
      return json(res, 200, { instances: await auth.instances() });
    }
    const body = await readBody(req, 8192);
    const flowId = typeof body?.flowId === "string" ? body.flowId : "";
    if (action === "complete") {
      const code = typeof body?.code === "string" ? body.code : typeof body?.callbackUrl === "string" ? body.callbackUrl : "";
      if (!flowId || !code) return json(res, 400, { error: "flowId and a code or callbackUrl are required" });
      await auth.providerAuthSessions.complete(login.instanceId, owner, flowId, code);
      auth.forgetSnapshots();
      return json(res, 200, { ok: true });
    }
    await auth.providerAuthSessions.cancel(login.instanceId, owner, flowId);
    return json(res, 200, { ok: true });
  } catch (error) {
    const requested = error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
    const status = typeof requested === "number" && [400, 401, 404, 409, 413, 415].includes(requested) ? requested : 500;
    const reason = signInReasonOf(error);
    return json(res, status, { error: error instanceof Error ? error.message : String(error), ...userErrorFields(error), ...(reason ? { reason } : {}) });
  }
}
