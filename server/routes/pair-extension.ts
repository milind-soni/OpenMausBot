// The one-click page for your own server: MausBot opens GET /pair/extension with chrome.identity.launchWebAuthFlow, a
// person signed in here in this browser clicks Connect, and the page sends them to MausBot's own chromiumapp.org address
// with a code MausBot trades by its PKCE verifier at POST /api/auth/pair.
// Security: the code carries at most the signed-in session's scopes (a member's code stays that member's), is bound to the
// challenge and the installation, and lives a minute. Only an extension ID in EXTENSION_ORIGINS is ever a redirect target.
// The POST is same-origin only, and the page can't be framed.
import type { IncomingMessage, ServerResponse } from "node:http";

import { MAUSBOT_LABEL } from "../../shared/extension-login.ts";
import { isInstallation } from "../../shared/session-end.ts";
import { readSignedBody } from "../cloud-home.ts";
import { json } from "../harness/http.ts";
import { parseCookies, requestOrigin } from "../request-auth.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { linkSessionRefusal } from "./bot-link.ts";

export const PAIR_EXTENSION_PATH = "/pair/extension";
export const PAIR_EXTENSION_CODE_TTL_MS = 60_000;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const EXTENSION_ID = /^[a-p]{32}$/;
const NOT_FROM_MAUSBOT = "<h1>Connect MausBot</h1><p>This link isn't one MausBot made. Start again from MausBot.</p>";

export interface PairExtensionDeps {
  sessions: Pick<SessionRegistry, "authenticate" | "openPairing">;
  cookieName: string;
  extensionOrigins(): ReadonlySet<string>;
  /** Why this server makes no codes for MausBot here (a hosted workspace), or null. */
  refusal(): string | null;
  serverName(): string;
  /** What the page calls this server to someone not signed in: never its host name. Unset: serverName. */
  publicName?(): string;
}

interface Ask { challenge: string; id: string; installation: string }

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const chromiumApp = (id: string) => `https://${id}.chromiumapp.org/`;

function ask(input: { get(name: string): string | null }, origins: ReadonlySet<string>): Ask | null {
  const challenge = input.get("challenge") ?? "", id = input.get("id") ?? "", installation = input.get("installation") ?? "";
  if (!CHALLENGE.test(challenge) || !EXTENSION_ID.test(id) || !origins.has(`chrome-extension://${id}`) || !isInstallation(installation)) return null;
  return { challenge, id, installation };
}

function page(res: ServerResponse, status: number, body: string, id?: string): void {
  res.writeHead(status, {
    // same-origin, not no-referrer: under no-referrer the page's own form POST carries `Origin: null`, which the POST refuses.
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin", "x-frame-options": "DENY",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${id ? ` ${chromiumApp(id)}` : ""}; frame-ancestors 'none'; base-uri 'none'`,
  });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect MausBot</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#1f1f1f;background:#fff}@media(prefers-color-scheme:dark){body{color:#ececec;background:#1a1a1a}}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem;border-radius:.5rem;border:1px solid #8886;background:transparent;color:inherit;cursor:pointer}button[value=connect]{background:#1f1f1f;color:#fff}@media(prefers-color-scheme:dark){button[value=connect]{background:#ececec;color:#1a1a1a}}</style>
${body}`);
}

const signedIn = (deps: PairExtensionDeps, req: IncomingMessage): SessionRecord | null => deps.sessions.authenticate(parseCookies(req.headers.cookie).get(deps.cookieName)) ?? null;

/** True when the request was the one-click page's and has been answered. Runs before the session gate. */
export async function pairExtensionRoute(deps: PairExtensionDeps, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== PAIR_EXTENSION_PATH || (req.method !== "GET" && req.method !== "POST")) return false;
  const name = escape(deps.serverName());
  const refusal = deps.refusal();
  if (refusal) { page(res, 403, `<h1>Connect MausBot</h1><p>${escape(refusal)}</p>`); return true; }
  if (req.method === "GET") {
    const wanted = ask(url.searchParams, deps.extensionOrigins());
    if (!wanted) { page(res, 400, NOT_FROM_MAUSBOT); return true; }
    const session = signedIn(deps, req);
    if (!session) { const outsider = escape(deps.publicName?.() ?? deps.serverName()); page(res, 401, `<h1>Sign in first</h1><p>Sign in to ${outsider} in this browser, then connect MausBot again.</p><p><a href="/">Open ${outsider}</a></p>`); return true; }
    if (session.role && session.role !== "admin") { page(res, 403, "<h1>Connect MausBot</h1><p>Role-scoped sessions cannot pair a browser extension.</p>"); return true; }
    const hidden = (field: keyof Ask) => `<input type="hidden" name="${field}" value="${escape(wanted[field])}">`;
    page(res, 200, `<h1>Connect MausBot?</h1><p>MausBot in Chrome will sign in to ${name} as you${session.scopes.includes("admin") ? "" : ", with your access"}. You can remove it in Settings &gt; Devices.</p>
<form method="post" action="${PAIR_EXTENSION_PATH}">${hidden("challenge")}${hidden("id")}${hidden("installation")}<button name="answer" value="connect">Connect</button><button name="answer" value="cancel">Cancel</button></form>`, wanted.id);
    return true;
  }
  // Security: a cross-site form can't make a code for MausBot with this browser's cookie.
  if (req.headers.origin !== requestOrigin(req) || !/^application\/x-www-form-urlencoded\b/i.test(String(req.headers["content-type"] ?? ""))) {
    page(res, 403, "<h1>Connect MausBot</h1><p>Start again from MausBot.</p>");
    return true;
  }
  const form = new URLSearchParams((await readSignedBody(req, 4_096).catch(() => Buffer.alloc(0))).toString("utf8"));
  const wanted = ask(form, deps.extensionOrigins());
  if (!wanted) { page(res, 400, NOT_FROM_MAUSBOT); return true; }
  // A page that moves on to MausBot's address rather than a redirect: Chrome's sign-in window doesn't end its flow on a
  // POST's redirect there (Chrome for Testing 156), and does on a page's own navigation.
  const back = (fragment: string) => {
    const to = escape(`${chromiumApp(wanted.id)}#${fragment}`);
    page(res, 200, `<meta http-equiv="refresh" content="0;url=${to}"><h1>Connect MausBot</h1><p><a href="${to}">Back to MausBot</a></p>`, wanted.id);
  };
  if (form.get("answer") !== "connect") { back("error=denied"); return true; }
  const session = signedIn(deps, req);
  if (!session) { page(res, 401, `<h1>Sign in first</h1><p>Sign in to ${escape(deps.publicName?.() ?? deps.serverName())} in this browser, then connect MausBot again.</p>`); return true; }
  if (session.membershipAuthority !== undefined) { page(res, 403, "<h1>Connect MausBot</h1><p>Sign MausBot in through your MausBot account for this place.</p>"); return true; }
  // Security: this page runs before the session gate, so it refuses what the gate would: a computer's link sign-in reaches
  // only the link's routes, and a script's token never renews, so neither may open a MausBot session that does.
  // Security: a copy of MausBot's own session never signs another copy in (that would outlive removing it).
  if (session.installation) { page(res, 403, "<h1>Connect MausBot</h1><p>MausBot can't connect another copy of itself. Sign in to this place in this browser, then connect again.</p>"); return true; }
  if (linkSessionRefusal(session, "POST", PAIR_EXTENSION_PATH) !== null || session.token) { page(res, 403, `<h1>Connect MausBot</h1><p>Sign in to ${name} in this browser, then connect MausBot again.</p>`); return true; }
  if (session.role && session.role !== "admin") {
    json(res, 403, { error: "Role-scoped sessions cannot pair a browser extension." });
    return true;
  }
  let opened: ReturnType<SessionRegistry["openPairing"]>;
  try {
    opened = deps.sessions.openPairing({
      // The person clicked Connect on this place's own page: a fresh sign-in, so it lifts this copy's removal for them.
      scopes: [...session.scopes], label: MAUSBOT_LABEL, ttlMs: PAIR_EXTENSION_CODE_TTL_MS, installation: wanted.installation, challenge: wanted.challenge, restore: true,
      ...(session.audience ? { audience: session.audience } : {}),
      ...(session.email ? { account: { email: session.email, ...(session.userId ? { userId: session.userId } : {}) } } : {}),
      ...(session.role ? { role: session.role } : {}),
    });
  } catch {
    page(res, 403, "<h1>Connect MausBot</h1><p>This server makes no codes for that sign-in.</p>");
    return true;
  }
  back(`code=${encodeURIComponent(opened.credential)}`);
  return true;
}
