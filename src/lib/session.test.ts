import { afterEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import itPack from "@/locales/it.json";
import { BROWSER_SIGN_IN } from "../../server/request-auth.ts";
import {
  BROWSER_SIGN_IN_FAILED, cloudOwnerOf, defaultDeviceLabel, isConnected, isOwnerOrAdmin, newAttemptId, previewBrowserSignIn, profileForSession, readSessionState, reasonWorthShowing, SERVICE_TRUST_REASON, signInWithBrowserGrant,
  takeBrowserSignInFromLocation, takeInvitedEmailFromLocation, takePairingCodeFromLocation,
  type SessionState,
} from "./session";

afterEach(() => {
  setLocale("en");
});

describe("pairing attempt ids", () => {
  it("uses getRandomValues where randomUUID is unavailable (plain-http IP origins), never Math.random", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => { arr.fill(7); return arr; },
    });
    try {
      const id = newAttemptId();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(id.startsWith("07070707-0707-4707-8707-070707070707")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("what the pair page says about why it was shown", () => {
  it("stays quiet for the ordinary no-session case and repeats anything else", () => {
    expect(reasonWorthShowing("forbidden: this request came through a proxy (pair this device to use the server remotely)")).toBeNull();
    expect(reasonWorthShowing("forbidden: loopback host required (pair this device to use the server remotely)")).toBeNull();
    expect(reasonWorthShowing("403")).toBeNull();
    expect(reasonWorthShowing(undefined)).toBeNull();
    expect(reasonWorthShowing("unauthorized: this session has expired or was revoked; pair this device again")).toMatch(/expired or was revoked/);
  });
});

describe("the invited address on a pair link", () => {
  it("prefills a valid address, drops it from the address bar, and ignores junk", () => {
    const replaceState = vi.fn();
    vi.stubGlobal("location", { search: "?email=Ada%40Example.test&x=1", pathname: "/pair", hash: "#code=ABCD" });
    vi.stubGlobal("history", { replaceState });
    expect(takeInvitedEmailFromLocation()).toBe("ada@example.test");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/pair?x=1#code=ABCD");
    vi.stubGlobal("location", { search: "?email=not-an-address", pathname: "/pair", hash: "" });
    expect(takeInvitedEmailFromLocation()).toBeNull();
    vi.stubGlobal("location", { search: "", pathname: "/pair", hash: "" });
    expect(takeInvitedEmailFromLocation()).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe("the OMB Cloud page's \"Use in your browser\" link", () => {
  const credential = `omb_pair_${"b".repeat(43)}`;
  it("is taken off the address bar and out of history before anything renders, whatever it carries", () => {
    const replaceState = vi.fn();
    vi.stubGlobal("history", { replaceState });
    vi.stubGlobal("location", { pathname: "/pair", search: "", hash: `#signin=${credential}` });
    expect(takeBrowserSignInFromLocation()).toBe(credential);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/pair");
    replaceState.mockClear();
    vi.stubGlobal("location", { pathname: "/pair", search: "", hash: "#signin=ABCD-EFGH-JKLM" });
    expect(takeBrowserSignInFromLocation()).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, "", "/pair");
    replaceState.mockClear();
    vi.stubGlobal("location", { pathname: "/pair", search: "", hash: "#code=ABCD-EFGH-JKLM" });
    expect(takeBrowserSignInFromLocation()).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
    expect(takePairingCodeFromLocation()).toBe("ABCD-EFGH-JKLM");
    vi.unstubAllGlobals();
  });

  it("shows whose Cloud it is first, asking only to look, and treats anything else as spent", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const server = (status: number, body: unknown) => (async (path: string, init?: RequestInit) => {
      requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    expect(await previewBrowserSignIn(credential, server(200, { owner: "ada@example.test", expiresAt: 1 }))).toEqual({ owner: "ada@example.test" });
    expect(requests).toEqual([{ path: "/api/auth/pair", body: { code: credential, browser: true, preview: true } }]);
    expect(await previewBrowserSignIn(credential, server(401, { error: "expired" }))).toBeNull();
    expect(await previewBrowserSignIn(credential, server(200, { owner: "" }))).toBeNull();
    expect(await previewBrowserSignIn(credential, server(200, { owner: 7 }))).toBeNull();
    expect(await previewBrowserSignIn(credential, (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBeNull();
  });

  it("on Continue is always redeemed into this browser's cookie, connected or not, with the page's one attempt id", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const server = (async (path: string, init?: RequestInit) => {
      requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/api/auth/session") return new Response(JSON.stringify({ kind: "session", id: "s", label: "Chrome on Mac", scopes: ["client"], expiresAt: 1 }), { status: 200 });
      return new Response(JSON.stringify({ session: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await signInWithBrowserGrant(credential, "attempt-page-0001", server)).toEqual({ ok: true });
    expect(await signInWithBrowserGrant(credential, "attempt-page-0001", server)).toEqual({ ok: true });
    expect(requests.map((r) => r.path)).toEqual(["/api/auth/pair", "/api/auth/pair"]);
    for (const request of requests) expect(request.body).toMatchObject({ code: credential, cookie: true, browser: true, attemptId: "attempt-page-0001" });
    const spent = (async () => new Response(JSON.stringify({ error: "pairing code is wrong or has expired" }), { status: 401 })) as unknown as typeof fetch;
    expect(await signInWithBrowserGrant(credential, "attempt-page-0002", spent)).toEqual({ ok: false, error: "pairing code is wrong or has expired" });
    expect(reasonWorthShowing(BROWSER_SIGN_IN_FAILED)).toBe(BROWSER_SIGN_IN_FAILED);
  });

  it("names the Cloud's owner afterwards only for a browser sign-in's session on a Cloud home", () => {
    expect(cloudOwnerOf({ kind: "session", cloudHome: true, owner: "ada@example.test" })).toBe("ada@example.test");
    for (const session of [{ kind: "session", owner: "ada@example.test" }, { kind: "session", cloudHome: true }, { kind: "loopback" },
      { cloudHome: true, owner: 7 }, { cloudHome: "yes", owner: "ada@example.test" }, null, undefined]) expect(cloudOwnerOf(session)).toBeNull();
  });
});

describe("who the served UI is on its own machine", () => {
  const answer = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  it("keeps the key a shared workspace gives this session's reactions, and nothing else in its place", async () => {
    const shared = { kind: "session", id: "s", label: "Ada's laptop", scopes: ["client"], expiresAt: 1 };
    expect(await readSessionState(answer({ ...shared, reactor: "p_ada" }))).toEqual({ ...shared, reactor: "p_ada" });
    expect(await readSessionState(answer({ ...shared, reactor: 7 }))).toEqual(shared);
    expect(await readSessionState(answer(shared))).toEqual(shared);
  });
  it("is the owner on loopback unless the server says local requests are only a service", async () => {
    const owner = await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"] }));
    expect(owner).toEqual({ kind: "loopback" });
    expect(isOwnerOrAdmin(owner)).toBe(true);
    const service = await readSessionState(answer({ kind: "loopback", scopes: ["client"], trust: "service" }));
    expect(service).toEqual({ kind: "loopback", trust: "service" });
    expect(isOwnerOrAdmin(service)).toBe(false);
    expect(isOwnerOrAdmin({ kind: "session", id: "s", label: "l", scopes: ["client"], expiresAt: 1 })).toBe(false);
    expect(isOwnerOrAdmin({ kind: "session", id: "s", label: "l", scopes: ["admin", "client"], expiresAt: 1 })).toBe(true);
    expect(isOwnerOrAdmin(null)).toBe(false);
  });
  it("keeps the speaker id a shared server gives the person at this computer, and never one it did not send", async () => {
    expect(await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"], speaker: "loopback" })))
      .toEqual({ kind: "loopback", speaker: "loopback" });
    expect(await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"], speaker: 7 })))
      .toEqual({ kind: "loopback" });
    // The person at this computer always reacts as "user": a reaction key sent for them is ignored.
    expect(await readSessionState(answer({ kind: "loopback", scopes: ["admin", "client"], reactor: "loopback" })))
      .toEqual({ kind: "loopback" });
    // A service caller is a bot's shell, never a person: an id sent with it is ignored.
    expect(await readSessionState(answer({ kind: "loopback", scopes: ["client"], trust: "service", speaker: "loopback" })))
      .toEqual({ kind: "loopback", trust: "service" });
  });
});

describe("the profile shown for a signed-in session", () => {
  const owner = { name: "Owner", email: "owner@example.test", avatarUrl: "/owner.png" };
  const ada: Extract<SessionState, { kind: "session" }> = { kind: "session", id: "s", label: "Ada's iPad", email: "ada@example.test", scopes: ["client"], expiresAt: 1 };

  it("preserves the verified email, device label, and team membership", async () => {
    const answer: typeof fetch = async () => new Response(JSON.stringify({
      kind: "session", id: "s", label: "Ada's iPad", email: "ada@example.test", scopes: ["client"], expiresAt: 1,
      team: { id: "team-1", name: "Shared Team", role: "member" },
    }), { status: 200 });
    expect(await readSessionState(answer)).toMatchObject({
      kind: "session", id: "s", label: "Ada's iPad", email: "ada@example.test", scopes: ["client"], expiresAt: 1,
      team: { id: "team-1", name: "Shared Team", role: "member" },
    });
  });

  it("shows only the signed-in email when it differs from the configured owner", () => {
    expect(profileForSession(owner, ada)).toEqual({ email: "ada@example.test" });
    expect(profileForSession({ name: "Owner", avatarUrl: "/owner.png" }, ada)).toEqual({ email: "ada@example.test" });
    expect(profileForSession(undefined, ada)).toEqual({ email: "ada@example.test" });
  });

  it("keeps the configured profile when its email matches after trimming and case folding", () => {
    const matchingOwner = { ...owner, email: "  OWNER@EXAMPLE.TEST  " };
    const ownerSession = { ...ada, email: "owner@example.test" };
    expect(profileForSession(matchingOwner, ownerSession)).toBe(matchingOwner);
  });

  it("does not show the configured owner while the session is still loading", () => {
    expect(profileForSession(owner, null)).toBeUndefined();
  });

  it("does not show the configured owner when the session cannot be verified", () => {
    const sessions: SessionState[] = [
      { kind: "unauthenticated", error: "pair" },
      { kind: "unreachable", error: "offline" },
    ];
    for (const session of sessions) {
      expect(profileForSession(owner, session)).toBeUndefined();
    }
  });

  it("keeps the configured profile for loopback sessions", () => {
    expect(profileForSession(owner, { kind: "loopback" })).toBe(owner);
  });

  it("keeps the configured profile for an admin session, with or without an email, and on a Team Cloud", () => {
    expect(profileForSession(owner, { kind: "session", id: "s", label: "Owner's browser", scopes: ["admin", "client"], expiresAt: 1 })).toBe(owner);
    expect(profileForSession(owner, { ...ada, scopes: ["admin", "client"] })).toBe(owner);
    const member = { name: "Ada", email: "ada@example.test" };
    expect(profileForSession(member, { ...ada, team: { id: "team-1", name: "Shared Team", role: "member" } })).toBe(member);
  });

  it("does not show the configured owner for email-less paired sessions", () => {
    const sessions: SessionState[] = [
      { kind: "session", id: "s", label: "Ada's iPad", scopes: ["client"], expiresAt: 1 },
      { kind: "session", id: "s", label: "Ada's iPad", email: "  ", scopes: ["client"], expiresAt: 1 },
    ];
    for (const session of sessions) {
      expect(profileForSession(owner, session)).toBeUndefined();
    }
  });
});

describe("the default device label on the pair form", () => {
  it("uses the active language pack for browser and OS", () => {
    setLocale("it");
    const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    expect(defaultDeviceLabel(ua)).toBe(itPack["pair.deviceOnOs"].replace("{browser}", itPack["pair.deviceBrowser.chrome"]).replace("{os}", itPack["pair.deviceOs.windows"]));
  });

  it("recognizes Edge's mobile user-agent tokens", () => {
    const android = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 EdgA/120.0.0.0";
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/120.0 Mobile/15E148 Safari/605.1.15";
    expect(defaultDeviceLabel(android)).toBe("Edge on Android");
    expect(defaultDeviceLabel(iphone)).toBe("Edge on iPhone");
  });
});

describe("a session read that the server refuses with a language key", () => {
  it("shows the active pack while the English error stays on the wire", async () => {
    setLocale("it");
    const server = (async () => new Response(JSON.stringify({
      error: BROWSER_SIGN_IN,
      errorKey: "serverError.auth.browserNotSignedIn",
    }), { status: 401 })) as unknown as typeof fetch;
    expect(await readSessionState(server)).toEqual({
      kind: "unauthenticated",
      error: itPack["serverError.auth.browserNotSignedIn"],
      errorKey: "serverError.auth.browserNotSignedIn",
    });
  });

  it("keeps proxy pairing advice off the reason line by key", () => {
    expect(reasonWorthShowing("vietato: proxy", "serverError.auth.proxyPair")).toBeNull();
    expect(reasonWorthShowing("vietato: proxy")).toBe("vietato: proxy");
    expect(reasonWorthShowing(BROWSER_SIGN_IN, "serverError.auth.browserNotSignedIn")).toBeNull();
  });
});

describe("an SSH tunnel to a server that treats local requests as a service", () => {
  it("is not connected, so the app sends it to sign in, and says why", () => {
    expect(isConnected({ kind: "loopback" })).toBe(true);
    expect(isConnected({ kind: "loopback", trust: "service" })).toBe(false);
    expect(isConnected({ kind: "session", id: "s", label: "l", scopes: ["client"], expiresAt: 1 })).toBe(true);
    expect(isConnected({ kind: "unauthenticated", error: "pair" })).toBe(false);
    expect(isConnected(null)).toBe(false);
    expect(reasonWorthShowing(SERVICE_TRUST_REASON)).toBe(SERVICE_TRUST_REASON);
  });
});

describe("the name a new device gets on the pair page", () => {
  const WINDOWS_APP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) MausBot/0.1.187 Chrome/148.0.7778.97 Electron/43.8.13 Safari/537.36";
  const MAC_APP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) MausBot/0.1.187 Chrome/148.0.7778.97 Electron/43.8.13 Safari/537.36";

  it("names the desktop app after the app, not the Chrome inside it", () => {
    expect(defaultDeviceLabel(WINDOWS_APP, true)).toBe("MausBot on Windows");
    expect(defaultDeviceLabel(MAC_APP, true)).toBe("MausBot on Mac");
  });

  it("still names a browser after the browser", () => {
    expect(defaultDeviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36", false)).toBe("Chrome on Windows");
    expect(defaultDeviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", false)).toBe("Safari on iPhone");
  });

  it("knows it is in the desktop app from the app's own window bridge", () => {
    vi.stubGlobal("window", { ogb: { workspaces: {} } });
    try {
      expect(defaultDeviceLabel(WINDOWS_APP)).toBe("MausBot on Windows");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a pair link whose code is not percent-encoded text", () => {
  it("drops the code and keeps the app starting instead of throwing", () => {
    const replaceState = vi.fn();
    vi.stubGlobal("location", { pathname: "/pair", search: "", hash: "#code=%" });
    vi.stubGlobal("history", { replaceState });
    try {
      expect(takePairingCodeFromLocation()).toBeNull();
      // The unusable code still leaves the address bar and history before anything renders.
      expect(replaceState).toHaveBeenCalledWith(null, "", "/pair");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
