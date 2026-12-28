import type { IncomingMessage, ServerResponse } from "node:http";

import { isInstallation } from "../../shared/session-end.ts";
import type { EmailSignIn } from "../account-signin.ts";
import { json, readBody } from "../harness/http.ts";
import { labelFromUserAgent, requestOrigin, requestSource, serializeSessionCookie } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";
import { refusalBody, userError } from "../user-errors.ts";

export const EMAIL_START_PATH = "/api/auth/email/start";
export const EMAIL_VERIFY_PATH = "/api/auth/email/verify";
/** An app's email sign-in (MausBot for Chrome, or the phone app): the session's token comes back in the body, never as a cookie. */
export const EMAIL_APP_VERIFY_PATH = "/api/auth/email/app-verify";
const PATHS = new Set([EMAIL_START_PATH, EMAIL_VERIFY_PATH, EMAIL_APP_VERIFY_PATH]);

export interface EmailSignInRouteDeps {
  cloudHome: boolean;
  emailSignIn: EmailSignIn;
  sessions: Pick<SessionRegistry, "attemptAllowed" | "noteFailure" | "clearFailures" | "issue">;
  cookieName: string;
  environment(): unknown;
  /** The host a sign-in code from here is for: never one a request merely claims on the open internet. */
  target(req: IncomingMessage): string | null;
  /** The `chrome-extension://` origins whose copy of MausBot may use the app sign-in. */
  extensionOrigins(): ReadonlySet<string>;
}

/** The refusal's stable `code`, from its text key: `serverError.email.codeWrong` is `email_code_wrong`. */
export const refusalCode = (errorKey: string | undefined): string | undefined =>
  errorKey?.replace(/^serverError\./, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/\./g, "_").toLowerCase();

const withCode = <T extends { errorKey?: string }>(body: T): T & { code?: string } => {
  const code = refusalCode(body.errorKey);
  return code ? { ...body, code } : body;
};

export async function emailSignInRoute(deps: EmailSignInRouteDeps, req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
  if (method !== "POST" || !PATHS.has(path)) return false;
  const app = path === EMAIL_APP_VERIFY_PATH;
  // Never on a Cloud home: it is personal, and the owner's devices sign in through the Admin.
  if (deps.cloudHome) {
    json(res, 403, { ...userError("serverError.cloud.personal"), code: "cloud_personal" });
    return true;
  }
  // Security: the token comes back in the body, so a web page may not spend a person's code here. A browser sends Origin
  // on every POST; only the phone app comes without one, and a client outside a browser already gets the cookie from verify.
  const origin = req.headers.origin;
  if (app && origin !== undefined && !deps.extensionOrigins().has(String(origin))) {
    json(res, 403, { error: "only MausBot may use the app sign-in", code: "email_app_not_extension" });
    return true;
  }
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    json(res, 415, { error: "send the sign-in request as JSON (content-type: application/json)", ...(app ? { code: "email_app_bad_request" } : {}) });
    return true;
  }
  const { emailSignIn, sessions } = deps;
  if (!emailSignIn.enabled()) {
    json(res, 404, withCode(userError("serverError.email.notSetUp")));
    return true;
  }
  const source = requestSource(req);
  const allowed = sessions.attemptAllowed(source);
  if (!allowed.ok) {
    json(res, 429, withCode(userError("serverError.signIn.tooMany", { seconds: Math.ceil(allowed.retryAfterMs / 1000) })));
    return true;
  }
  const body = await readBody(req);
  const email = typeof body?.email === "string" ? body.email : "";
  if (path === EMAIL_START_PATH) {
    const started = await emailSignIn.start(email, deps.target(req));
    if (!started.ok) {
      if (started.status === 403) sessions.noteFailure(source);
      json(res, started.status, withCode(refusalBody(started)));
      return true;
    }
    json(res, 200, { ok: true });
    return true;
  }
  const installation = body?.installation;
  const phone = app && origin === undefined && (body?.platform === "ios" || body?.platform === "android");
  if (app && !phone && (origin === undefined || !isInstallation(installation) || body?.platform !== "chrome")) {
    json(res, 400, { error: "the app sign-in needs this copy's installation ID and its platform", code: "email_app_bad_request" });
    return true;
  }
  const code = typeof body?.code === "string" ? body.code : "";
  const label = typeof body?.label === "string" ? body.label : "";
  const verified = await emailSignIn.verify(email, code);
  if (!verified.ok) {
    if (verified.status === 401 || verified.status === 403) sessions.noteFailure(source);
    console.warn(`email sign-in refused from ${source}: ${verified.error}`);
    json(res, verified.status, withCode(refusalBody(verified)));
    return true;
  }
  sessions.clearFailures(source);
  const issued = sessions.issue({
    label: label.trim() || labelFromUserAgent(req.headers["user-agent"]), scopes: verified.scopes, userId: verified.userId, email: verified.email,
    ...(app && !phone ? { installation: installation as string } : {}),
  });
  if (app) {
    json(res, 200, { token: issued.token, session: issued.session, environment: deps.environment(), role: verified.scopes.includes("admin") ? "admin" : "member" });
    return true;
  }
  const secure = requestOrigin(req)?.startsWith("https://") === true;
  res.setHeader("set-cookie", serializeSessionCookie(deps.cookieName, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }));
  json(res, 200, { session: issued.session, environment: deps.environment() });
  return true;
}
