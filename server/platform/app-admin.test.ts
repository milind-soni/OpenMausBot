import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { SessionRegistry, type Scope } from "../sessions.ts";
import { adminLinkBase, appChangeRefusal, cookieKeptFromOtherPorts, mayMakeKeys, ownAddressMatcher, platformAdminReachable } from "./app-admin.ts";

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
/** What `openmausbot serve` holds in memory, which opens the pairing route for it alone. */
const SERVE_SECRET = "serve-secret-serve-secret-serve-secret-0001";
const PUBLIC = "https://maus.example.test";
const ADMIN = "https://admin.example.test";
const PORT = 8799;
const EDGE = { host: "maus.example.test", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
/** A page of this server open at `origin`: through the edge, or straight to the server's port for a loopback one. */
const pageAt = (origin: string) => ({
  ...(origin.startsWith("http://127.") ? {} : { "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": new URL(origin).protocol.slice(0, -1) }),
  host: new URL(origin).host, origin, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty",
});

describe("changing tenants from the app", () => {
  let dir: string;
  let sessions: SessionRegistry;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-app-admin-")); sessions = new SessionRegistry({ file: join(dir, "sessions.json") }); });
  afterEach(() => { sessions.close(); rmSync(dir, { recursive: true, force: true }); });

  const request = (headers: Record<string, string>, method = "POST") =>
    // SAFETY: the auth gate and the rule read only these
    ({ headers, method, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
  const gate = (req: IncomingMessage, options: { trust?: "owner" | "service"; desktop?: string; path?: string } = {}) => resolveRequestAuth(req, {
    sessions, cookieName: COOKIE, streamPath: "/api/events", url: new URL("http://localhost" + (options.path ?? "/api/customers")),
    loopbackTrust: options.trust ?? "owner", cliOwnerToken: SERVE_SECRET, ...(options.desktop ? { loopbackMutationToken: options.desktop } : {}),
  }).auth;
  /** What the rule says to a request as the gate lets it in; `gate` when the gate already refused it. */
  function answer(headers: Record<string, string>, options: { adminOrigin?: string; trust?: "owner" | "service"; desktop?: string } = {}) {
    const req = request(headers);
    const auth = gate(req, options);
    const ownAddress = ownAddressMatcher(() => [PUBLIC, null], PORT, () => options.adminOrigin);
    return auth ? appChangeRefusal(req, auth, { ownAddress, ...(options.adminOrigin ? { adminOrigin: options.adminOrigin } : {}) }) : "gate";
  }
  type Asked = { headers: Record<string, string>; auth: RequestAuth };
  /** Signs in at `at` with a code `asked` for, and gives the secret the session ended up with. */
  function signIn(asked: Asked, input: { at?: string; adminOrigin?: string; intoCookie?: boolean; scopes?: Scope[]; tokenTtlMs?: number; audience?: "guest" } = {}) {
    const { at = PUBLIC, adminOrigin, intoCookie = true, scopes = ["admin", "client"], ...rest } = input;
    const { code } = sessions.openPairing({ scopes, ...rest, madeOnServer: mayMakeKeys(request(asked.headers), asked.auth, adminOrigin) });
    const result = sessions.exchange({ code, label: "Chrome", source: "203.0.113.9", cookie: intoCookie && cookieKeptFromOtherPorts(at) ? "guarded" : intoCookie });
    if (!result.ok) throw new Error(result.error);
    return result.token;
  }
  const asking = (headers: Record<string, string>, options: Parameters<typeof gate>[1] = {}): Asked => ({ headers, auth: gate(request(headers), { path: "/api/auth/pairing", ...options })! });
  const onServer = () => asking({ host: "127.0.0.1:8799" });
  const cookie = (token: string, at = PUBLIC) => ({ ...pageAt(at), cookie: `${COOKIE}=${token}` });

  it("takes them from a browser signed in with a link made on the server, on this server's own page", () => {
    const token = signIn(onServer());
    expect(answer(cookie(token))).toBeNull();
    const tunnel = "http://127.0.0.1:8799";
    expect(answer(cookie(signIn(onServer(), { at: tunnel }), tunnel)), "through an SSH tunnel").toBeNull();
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
    expect(answer(cookie(signIn(onServer(), { at: "http://127.0.0.1:9000" }), "http://127.0.0.1:9000")), "a tunnel at a port the bots are not kept off").toBe("own_page_required");
  });

  it("refuses plain http, where a bot's program on another port is sent the cookie, before it asks for another sign-in", () => {
    for (const at of ["http://maus.example.test", "http://192.168.1.20:8799", "http://maus.tail1234.ts.net:8799"]) {
      const token = signIn(onServer(), { at });
      expect(answer(cookie(token, at)), at).toBe("https_required");
      // What a bot's shell collected there and sends as if from the tunnel, or from the https page.
      expect(answer(cookie(token, "http://127.0.0.1:8799")), at).toBe("confirm_on_server");
      expect(answer(cookie(token)), at).toBe("confirm_on_server");
      expect(answer(cookie(signIn(onServer()), at)), at).toBe("https_required");
    }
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

  it("keeps to the admin origin where the operator named one, on a host of its own too", () => {
    const token = signIn(onServer());
    expect(answer(cookie(token), { adminOrigin: PUBLIC })).toBeNull();
    for (const adminOrigin of [ADMIN, "http://127.0.0.1:8798"]) {
      const edge = { ...pageAt(adminOrigin), "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": new URL(adminOrigin).protocol.slice(0, -1) };
      const there = (secret: string) => ({ ...edge, cookie: `${COOKIE}=${secret}` });
      const marked = signIn(onServer(), { at: adminOrigin });
      expect(answer(there(marked), { adminOrigin }), adminOrigin).toBeNull();
      expect(answer(cookie(marked), { adminOrigin }), "the public address").toBe("admin_origin_required");
      const unmarked = signIn(asking(cookie(token)), { at: adminOrigin });
      expect(answer(there(unmarked), { adminOrigin })).toBe("confirm_on_server");
      expect(answer(cookie(unmarked), { adminOrigin }), "no link first, only to be sent to the admin origin").toBe("admin_origin_required");
      // An admin there makes marked links as well: the installation route answers them there.
      expect(answer(there(signIn(asking(there(unmarked)), { at: adminOrigin, adminOrigin })), { adminOrigin })).toBeNull();
    }
  });

  it("where the server takes no commands from its own machine, marks the code serve asks for with its secret, or an admin's token", () => {
    const service = { trust: "service" as const };
    const serve = { host: "127.0.0.1:8799", "x-openmausbot-cli-owner": SERVE_SECRET };
    expect(answer(cookie(signIn(asking(serve, service))), service)).toBeNull();
    const admin = signIn(asking(serve, service), { intoCookie: false, tokenTtlMs: 3_600_000 });
    expect(answer(cookie(signIn(asking({ host: "127.0.0.1:8799", authorization: `Bearer ${admin}` }, service))), service)).toBeNull();
    expect(asking({ host: "127.0.0.1:8799" }, service).auth, "a bot's shell asks for none").toBeNull();
  });

  it("never lets a consumed code answer again with the secret in the open", () => {
    const { code } = sessions.openPairing({ madeOnServer: true });
    const ask = (cookie: boolean | "guarded") => sessions.exchange({ code, label: "", source: "203.0.113.9", attemptId: "attempt-0001", cookie });
    expect(ask("guarded").ok).toBe(true);
    expect(ask("guarded").ok).toBe(true);
    expect(ask(true).ok, "nor into a cookie other ports are sent").toBe(false);
    expect(ask(false).ok).toBe(false);
  });
});

describe("the addresses that are this server's own", () => {
  const own = (url: string, adminOrigin?: string) => ownAddressMatcher(() => [PUBLIC, null], PORT, () => adminOrigin)(url);

  it("are the hosts it is known by, the admin origin's, and private addresses at its own port or the admin origin's", () => {
    for (const url of ["https://maus.example.test/x", "https://MAUS.example.test.:8443/", "http://127.0.0.1:8799/", "http://localhost:8799/", "http://[::1]:8799/", "http://192.168.1.20:8799/?settings=customers"]) expect(own(url), url).toBe(true);
    for (const url of ["https://example.com/", "https://example.com:8799/", "http://127.0.0.1:3000/", "http://192.168.1.20/", "https://admin.example.test/", "about:blank", "", "chrome://settings"]) expect(own(url), url).toBe(false);
    expect(own("https://admin.example.test/", ADMIN)).toBe(true);
    expect(own("http://localhost:8798/", "http://127.0.0.1:8798")).toBe(true);
    expect(own("http://localhost:3000/", "http://127.0.0.1:8798")).toBe(false);
  });

  it("gives a link to the admin origin only where a browser's cookie is safe", () => {
    expect(adminLinkBase(ADMIN + "/")).toBe(ADMIN);
    expect(adminLinkBase(" http://127.0.0.1:8798 ")).toBe("http://127.0.0.1:8798");
    for (const origin of [undefined, "", "not an origin", "http://admin.internal:8798", "http://192.168.1.20:8798"]) expect(adminLinkBase(origin), origin).toBeNull();
  });
});
