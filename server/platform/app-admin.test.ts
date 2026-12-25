import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { SessionRegistry, type Scope } from "../sessions.ts";
import { appChangeRefusal, mayMakeKeys, ownAddressMatcher, platformAdminReachable } from "./app-admin.ts";

describe("the embedded platform's admin route", () => {
  type Probe = Parameters<typeof platformAdminReachable>[0];
  const request = (headers: Record<string, string>, socket: { remoteAddress?: string } = { remoteAddress: "127.0.0.1" }) => ({ headers, socket }) as unknown as Probe;

  it("answers this machine directly and refuses a proxied, socket or network request unless it arrives on the named admin origin", () => {
    expect(platformAdminReachable(request({ host: "127.0.0.1:8787" }), undefined)).toBe(true);
    const edge = request({ host: "maus.example.test", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" });
    expect(platformAdminReachable(edge, undefined)).toBe(false);
    expect(platformAdminReachable(edge, "https://admin.example.test")).toBe(false);
    expect(platformAdminReachable(edge, "https://maus.example.test")).toBe(true);
    expect(platformAdminReachable(edge, "not an origin")).toBe(false);
    expect(platformAdminReachable(request({ host: "127.0.0.1:8787" }, { remoteAddress: "192.0.2.4" }), undefined)).toBe(false);
    expect(platformAdminReachable(request({ host: "localhost" }, {}), undefined)).toBe(false);
  });
});

const COOKIE = "omb_session";
const PUBLIC = "https://maus.example.test";
const EDGE = { host: "maus.example.test", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
const PAGE = { ...EDGE, origin: PUBLIC, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };

describe("changing tenants from the app", () => {
  let dir: string;
  let sessions: SessionRegistry;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-app-admin-")); sessions = new SessionRegistry({ file: join(dir, "sessions.json") }); });
  afterEach(() => { sessions.close(); rmSync(dir, { recursive: true, force: true }); });

  const request = (headers: Record<string, string>, method = "POST") =>
    // SAFETY: the auth gate and the rule read only these
    ({ headers, method, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
  const gate = (req: IncomingMessage, options: { trust?: "owner" | "service"; desktop?: string } = {}) => resolveRequestAuth(req, {
    sessions, cookieName: COOKIE, streamPath: "/api/events", url: new URL("http://localhost/api/customers"),
    loopbackTrust: options.trust ?? "owner", ...(options.desktop ? { loopbackMutationToken: options.desktop } : {}),
  }).auth;
  const ownAddress = ownAddressMatcher(() => [PUBLIC, null]);
  /** What the rule says to a request as the gate lets it in; `gate` when the gate already refused it. */
  function answer(headers: Record<string, string>, options: { adminOrigin?: string; trust?: "owner" | "service"; desktop?: string } = {}) {
    const req = request(headers);
    const auth = gate(req, options);
    return auth ? appChangeRefusal(req, auth, { ownAddress, ...(options.adminOrigin ? { adminOrigin: options.adminOrigin } : {}) }) : "gate";
  }
  /** Signs in with a code `asked` for, and gives the secret the session ended up with. */
  function signIn(asked: { headers: Record<string, string>; auth: RequestAuth }, input: { intoCookie?: boolean; scopes?: Scope[]; tokenTtlMs?: number; audience?: "guest" } = {}) {
    const { intoCookie = true, scopes = ["admin", "client"], ...rest } = input;
    const { code } = sessions.openPairing({ scopes, ...rest, madeOnServer: mayMakeKeys(request(asked.headers), asked.auth, undefined) });
    const result = sessions.exchange({ code, label: "Chrome", source: "203.0.113.9", cookie: intoCookie });
    if (!result.ok) throw new Error(result.error);
    return result.token;
  }
  const onServer = () => { const headers = { host: "127.0.0.1:8799" }; return { headers, auth: gate(request(headers))! }; };
  const cookie = (token: string) => ({ ...PAGE, cookie: `${COOKIE}=${token}` });

  it("takes them from a browser signed in with a link made on the server, on this server's own page", () => {
    const token = signIn(onServer());
    expect(answer(cookie(token))).toBeNull();
    expect(answer({ host: "127.0.0.1:8799", origin: "http://127.0.0.1:8799", cookie: `${COOKIE}=${token}` }), "through an SSH tunnel").toBeNull();
    sessions.close();
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    expect(answer(cookie(token)), "after a restart").toBeNull();
  });

  it("refuses an admin whose code was made anywhere else, a member, a guest and a sign-in whose secret was handed out", () => {
    const first = signIn(onServer());
    const elsewhere = { headers: cookie(first), auth: gate(request(cookie(first)))! };
    expect(mayMakeKeys(request(elsewhere.headers), elsewhere.auth, undefined)).toBe(false);
    expect(answer(cookie(signIn(elsewhere)))).toBe("confirm_on_server");
    expect(answer(cookie(signIn(onServer(), { intoCookie: false }))), "a phone's or a script's secret sent as a cookie").toBe("confirm_on_server");
    expect(answer(cookie(signIn(onServer(), { tokenTtlMs: 3_600_000 })))).toBe("confirm_on_server");
    expect(answer(cookie(signIn(onServer(), { audience: "guest" })))).toBe("confirm_on_server");
    expect(answer(cookie(signIn(onServer(), { scopes: ["client"] })))).toBe("gate");
  });

  it("refuses the same secret as a bearer token, and a token's own codes", () => {
    const token = signIn(onServer());
    expect(answer({ ...EDGE, authorization: `Bearer ${token}` })).toBe("confirm_on_server");
    const script = signIn(onServer(), { intoCookie: false, tokenTtlMs: 3_600_000 });
    const asked = { headers: { ...EDGE, authorization: `Bearer ${script}` }, auth: gate(request({ ...EDGE, authorization: `Bearer ${script}` }))! };
    expect(asked.auth.scopes).toContain("admin");
    expect(answer(cookie(signIn(asked)))).toBe("confirm_on_server");
  });

  it("refuses another site, a request that proves no page, and an address this server does not know as its own", () => {
    const token = signIn(onServer());
    expect(answer({ ...cookie(token), origin: "https://evil.example" })).toBe("gate");
    expect(answer({ ...EDGE, cookie: `${COOKIE}=${token}` })).toBe("own_page_required");
    expect(answer({ ...cookie(token), host: "other.example", origin: "https://other.example" })).toBe("own_page_required");
  });

  it("refuses a bot's shell and tools, which are local callers without the browser's cookie", () => {
    const shell = { host: "127.0.0.1:8799" };
    expect(answer(shell)).toBe("confirm_on_server");
    expect(answer({ ...shell, origin: "http://127.0.0.1:8799", "sec-fetch-mode": "cors" })).toBe("confirm_on_server");
    expect(answer({ ...shell, origin: "http://127.0.0.1:8799", "sec-fetch-site": "same-origin" })).toBe("gate");
    expect(answer(shell, { trust: "service" })).toBe("gate");
    expect(answer(shell, { desktop: "desktop-secret" })).toBe("gate");
    const service = request(shell);
    expect(mayMakeKeys(service, { kind: "loopback", scopes: ["client"], trust: "service" }, undefined)).toBe(false);
    expect(mayMakeKeys(service, { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone" }, undefined)).toBe(false);
  });

  it("keeps to the admin origin where the operator named one", () => {
    const token = signIn(onServer());
    expect(answer(cookie(token), { adminOrigin: "https://admin.example.test" })).toBe("admin_origin_required");
    expect(answer(cookie(token), { adminOrigin: PUBLIC })).toBeNull();
  });

  it("never lets a consumed code answer again with the secret in the open", () => {
    const { code } = sessions.openPairing({ madeOnServer: true });
    const ask = (intoCookie: boolean) => sessions.exchange({ code, label: "", source: "203.0.113.9", attemptId: "attempt-0001", cookie: intoCookie });
    expect(ask(true).ok).toBe(true);
    expect(ask(true).ok).toBe(true);
    expect(ask(false).ok).toBe(false);
  });
});
