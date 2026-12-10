import type { IncomingMessage } from "node:http";

import { cloudHomeConfigured } from "./cloud-home.ts";
import { fromPairedDevice, isProxied, type RequestAuth } from "./request-auth.ts";

/** How this viewer signs a Claude account in: `terminal` in this computer's own terminal, for a person sitting at it;
 * `in-app` through the page's two steps, for everyone else. */
export type ClaudeSignInWay = "terminal" | "in-app";

const cloudRole = (env: NodeJS.ProcessEnv) => env.OMB_CLOUD_ROLE === "home" || env.OMB_CLOUD_ROLE === "team";

/** `terminal` only for the desktop app (or a development server's own browser) at a computer that is neither a Cloud
 * home nor a Team Cloud: anywhere else nobody who sees the page can reach the server's terminal.
 * OMB_CLAUDE_SIGN_IN=in-app shows everyone the two steps, to try them at this computer; it never offers the terminal. */
export function claudeSignInFor(auth: RequestAuth, env: NodeJS.ProcessEnv, teamHomes: boolean): ClaudeSignInWay {
  if (cloudRole(env) || cloudHomeConfigured(env) || teamHomes || env.OMB_CLAUDE_SIGN_IN === "in-app") return "in-app";
  return auth.kind === "loopback" && auth.desktopViewer === true && auth.companionDevice === undefined && auth.trust !== "service" ? "terminal" : "in-app";
}

/** {@link claudeSignInFor}, with what the request itself shows: a phone's or a proxied request is never at this computer. */
export function claudeSignInForRequest(req: IncomingMessage, auth: RequestAuth, env: NodeJS.ProcessEnv, teamHomes: boolean): ClaudeSignInWay {
  return isProxied(req) || fromPairedDevice(req, auth) ? "in-app" : claudeSignInFor(auth, env, teamHomes);
}
