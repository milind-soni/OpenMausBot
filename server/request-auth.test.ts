import type { IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  mausbotMayReach,
  acceptLegacyOrigins,
  BROWSER_SIGN_IN,
  clearSessionCookie,
  fromBrowser,
  hasAuthenticatedRequest,
  adminOnlyBotSetting,
  botProfileSettings,
  clientBotPatchViolation,
  clientGroupPatchViolation,
  ipcPeer,
  pairedDeviceBotPatchViolation,
  pairedDeviceGroupPatchViolation,
  isAllowedOrigin,
  isLoopbackHost,
  isProxied,
  isSameOrigin,
  provesSameOrigin,
  parseCookies,
  requestOrigin,
  requestSource,
  requiredScope,
  resolveLoopbackTrust,
  resolveRequestAuth,
  sanitizeSource,
  serializeSessionCookie,
  sessionCookieName,
} from "./request-auth.ts";
import { desktopMainMover } from "./move-back.ts";
import { SESSION_TTL_MS, SessionRegistry } from "./sessions.ts";
import { webSessionHeaders } from "../companion/src/session-route.ts";

function request(headers: Record<string, string>, method = "GET"): IncomingMessage {
  // SAFETY: the resolver reads only headers and method; a bare object is the whole contract here
  return { headers, method } as unknown as IncomingMessage;
}

describe("loopback rules (moved from the server entry, behaviour unchanged)", () => {
  it("accepts localhost, 127.x and ::1 with or without a port", () => {
    for (const host of ["localhost", "localhost:8799", "127.0.0.1", "127.9.9.9:80", "[::1]", "[::1]:8799", "LOCALHOST"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ["", "example.com", "127.0.0.1:x", "[::1]x", "100.64.0.1:8799", "localhost.evil.com", "[fe80::1]"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
  it("allows absent origins and loopback origins only", () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:8799")).toBe(true);
    expect(isAllowedOrigin("https://localhost")).toBe(true);
    expect(isAllowedOrigin("https://evil.example")).toBe(false);
    expect(isAllowedOrigin("ftp://localhost")).toBe(false);
    expect(isAllowedOrigin("not a url")).toBe(false);
  });
});

describe("origin and cookies", () => {
  it("derives the request origin from Host and the proxy's scheme", () => {
    expect(requestOrigin(request({ host: "bots.example.com" }))).toBe("http://bots.example.com");
    expect(requestOrigin(request({ host: "Bots.Example.com", "x-forwarded-proto": "https" }))).toBe("https://bots.example.com");
    expect(requestOrigin(request({ host: "a:8799", "x-forwarded-proto": "https, http" }))).toBe("https://a:8799");
    expect(requestOrigin(request({}))).toBeNull();
  });
  it("treats absent or matching Origin as same-origin, anything else as foreign", () => {
    expect(isSameOrigin(request({ host: "a.example" }))).toBe(true);
    expect(isSameOrigin(request({ host: "a.example", origin: "http://a.example" }))).toBe(true);
    expect(isSameOrigin(request({ host: "a.example", "x-forwarded-proto": "https", origin: "https://a.example" }))).toBe(true);
    expect(isSameOrigin(request({ host: "a.example", origin: "https://evil.example" }))).toBe(false);
  });
  it("parses cookies and names the session cookie per port and environment", () => {
    expect(parseCookies("a=1; omb_session_8799_abc=tok; b = 2")).toEqual(new Map([["a", "1"], ["omb_session_8799_abc", "tok"], ["b", "2"]]));
    expect(parseCookies(undefined).size).toBe(0);
    expect(sessionCookieName(8799, "3f2a-uuid-like-id")).toBe("omb_session_8799_3f2auuidlike");
    expect(serializeSessionCookie("c", "t", { secure: true, maxAgeSeconds: 60 })).toBe("c=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure");
    expect(serializeSessionCookie("c", "t", { secure: false, maxAgeSeconds: 60 })).not.toContain("Secure");
    expect(clearSessionCookie("c")).toBe("c=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  });
  it("gives a cookie named for this host alone Secure in every header, since a browser ignores one without it", () => {
    const name = sessionCookieName(8799, "3f2a-uuid-like-id", true);
    expect(name).toBe("__Host-omb_session_8799_3f2auuidlike");
    expect(serializeSessionCookie(name, "t", { secure: false, maxAgeSeconds: 60 })).toBe(`${name}=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure`);
    expect(clearSessionCookie(name)).toBe(`${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`);
  });
  it("tells a cookie any subdomain may set from its own: to a browser, a no-break space is part of the name", () => {
    expect(parseCookies("__Host-c=mine; \u00a0__Host-c=theirs").get("__Host-c")).toBe("mine");
  });
});

describe("request source for the lockout", () => {
  const withPeer = (peer: string, headers: Record<string, string>) =>
    // SAFETY: only headers and the socket peer are read
    ({ headers, method: "POST", socket: { remoteAddress: peer } }) as unknown as IncomingMessage;
  it("takes the LAST forwarded hop, only from a proxy on this machine, and sanitises it", () => {
    expect(requestSource(withPeer("127.0.0.1", { "x-forwarded-for": "1.2.3.4, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(requestSource(withPeer("::ffff:127.0.0.1", { "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(requestSource(withPeer("127.0.0.1", {}))).toBe("127.0.0.1");
    expect(requestSource(withPeer("100.64.0.7", { "x-forwarded-for": "1.1.1.1" }))).toBe("100.64.0.7");
    expect(requestSource(withPeer("127.0.0.1", { "x-forwarded-for": "evil\n\u0007 <script>" + "x".repeat(200) }))).toMatch(/^[\w.:%[\]-]{1,64}$/);
    expect(sanitizeSource("")).toBe("unknown");
  });
});

describe("scopes", () => {
  it("only opens room preview reads to signed-in clients", () => {
    const list = "/api/groups/launch/browser-previews";
    for (const path of [list, list + "/topic/bot"]) {
      expect(requiredScope("GET", path)).toBe("client");
      expect(requiredScope("POST", path)).toBe("admin");
    }
    expect(requiredScope("GET", list + "/topic/bot/action")).toBe("admin");
  });

  it("lets signed-in clients fork bot and room conversations without opening other task actions", () => {
    for (const path of ["/api/bots/bot-1/tasks/thread-1/forks", "/api/groups/room-1/tasks/thread-1/forks"]) {
      expect(requiredScope("POST", path), path).toBe("client");
      for (const method of ["GET", "PATCH", "DELETE"]) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
      expect(requiredScope("POST", `${path}/extra`)).toBe("admin");
    }
  });

  it("keys a Skill Burger's scope on its real name, so an encoded separator cannot open a sub-path to a client", () => {
    for (const method of ["GET", "PATCH", "DELETE"] as const) expect(requiredScope(method, "/api/skill-burgers/deploy-prod"), method).toBe("client");
    expect(requiredScope("POST", "/api/skill-burgers/deploy-prod/paths")).toBe("client");
    for (const [method, path] of [
      ["POST", "/api/skill-burgers/deploy-prod%2Fpaths"],
      ["GET", "/api/skill-burgers/deploy-prod%2Fruns"],
      ["GET", "/api/skill-burgers/deploy-prod%2Ffix"],
      ["GET", "/api/skill-burgers/deploy%2Dprod%2Fruns"],
      ["GET", "/api/skill-burgers/deploy-prod/runs"],
      ["GET", "/api/skill-burgers/Deploy-Prod"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("lets a member reach a connection card's authorize, whose handler decides who may sign in, and nothing past it", () => {
    for (const [method, path] of [
      ["POST", "/api/bots/bot-1/connector-cards/card-1/authorize"],
      ["GET", "/api/bots/bot-1/connector-cards/card-1/status"],
      ["POST", "/api/bots/bot-1/connector-cards/card-1/dismiss"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("client");
    for (const [method, path] of [
      ["GET", "/api/bots/bot-1/connector-cards/card-1/authorize"],
      ["POST", "/api/bots/bot-1/connector-cards/card-1/authorize/extra"],
      ["POST", "/api/connectors/gmail/authorize"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("lets a client read a bot's Data and nothing that runs, changes or exports it", () => {
    for (const [method, path] of [
      ["GET", "/api/bots/bot-1/data"],
      ["POST", "/api/bots/bot-1/data/page"],
      ["GET", "/api/bots/bot-1/data/cards/c_12/image"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("client");
    for (const [method, path] of [
      ["POST", "/api/bots/bot-1/data/run"],
      ["POST", "/api/bots/bot-1/data/cancel"],
      ["POST", "/api/bots/bot-1/data/export"],
      ["PATCH", "/api/bots/bot-1/data/cards/c_12"],
      ["DELETE", "/api/bots/bot-1/data/cards/c_12"],
      ["GET", "/api/bots/bot-1/data/tables/orders/stats"],
      ["GET", "/api/bots/bot-1/data/tables/orders/histogram"],
      ["POST", "/api/bots/bot-1/data"],
      ["GET", "/api/bots/bot-1/data/page"],
      ["POST", "/api/bots/bot-1/data/cards/c_12/image"],
      ["GET", "/api/bots/bot-1/data/cards/x/image"],
      ["GET", "/api/bots/bot-1/data/cards/c_12/image/extra"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("keeps a card's \"Use a saved one\" an admin's, since picking one lets a bot use a Vault item", () => {
    for (const [method, path] of [
      ["GET", "/api/bots/bot-1/secret-cards/card-1/saved"],
      ["POST", "/api/bots/bot-1/secret-cards/card-1/use"],
      ["GET", "/api/bots/bot-1/sign-in-cards/card-1/saved-logins"],
      ["POST", "/api/bots/bot-1/sign-in-cards/card-1/use-login"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("keeps the attachments clear to the owner: a client may read one file, never empty the store", () => {
    for (const method of ["GET", "POST"]) expect(requiredScope(method, "/api/attachment-storage"), method).toBe("admin");
    expect(requiredScope("GET", "/api/attachments/a1b2.png")).toBe("client");
  });

  it("allows clients to list and read notifications with exactly the feed's methods and paths", () => {
    for (const [method, path] of [
      ["GET", "/api/notifications"],
      ["POST", "/api/notifications/read-all"],
      ["POST", "/api/notifications/n-1/read"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("client");
    for (const [method, path] of [
      ["POST", "/api/notifications"], ["DELETE", "/api/notifications"],
      ["GET", "/api/notifications/read-all"], ["PUT", "/api/notifications/read-all"],
      ["GET", "/api/notifications/n-1/read"], ["DELETE", "/api/notifications/n-1/read"],
      ["POST", "/api/notifications/n-1/read/extra"], ["GET", "/api/notifications/extra"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("keeps full backups, credentials and replacement behind admin scope", () => {
    for (const path of ["status", "export", "upload", "preview", "restore", "client-state", "download/123"]) {
      for (const method of ["GET", "POST", "DELETE"]) expect(requiredScope(method, `/api/workspace-backup/${path}`)).toBe("admin");
    }
  });
  it("is default deny: chat, approvals, rooms, attachments, routines and own session are client; everything else admin", () => {
    for (const [method, path] of [
      ["POST", "/api/bots/x/messages"], ["POST", "/api/bots/x/respond"], ["POST", "/api/threads/t/respond"],
      ["POST", "/api/threads/t/undo"], ["POST", "/api/bots/x/compact"], ["POST", "/api/bots/x/tasks/t/title"],
      ["POST", "/api/bots/b/speech"], ["GET", "/api/groups/g/speech"], ["POST", "/api/groups/g/speech"],
      ["PATCH", "/api/bots/x/cards/m"], ["POST", "/api/groups/g/messages"], ["PATCH", "/api/groups/g"],
      ["PATCH", "/api/bots/x"], ["PATCH", "/api/bots/x/profile"], ["POST", "/api/attachments"], ["PUT", "/api/bots/order"],
      ["GET", "/api/attachments/a.png"], ["POST", "/api/routines"], ["POST", "/api/routines/r/run"],
      ["POST", "/api/routine-runs/seen-all"], ["POST", "/api/inbox/read-all"],
      ["GET", "/api/bots"], ["GET", "/api/bots/x/threads/t"], ["GET", "/api/threads/t/messages"], ["GET", "/api/threads/t/goals"], ["GET", "/api/search"], ["GET", "/api/events"],
      ["GET", "/api/config"], ["GET", "/api/webhooks"], ["POST", "/api/tts/speak"],
      ["GET", "/api/auth/session"], ["POST", "/api/auth/stream-ticket"], ["POST", "/api/auth/logout"],
      ["GET", "/api/bots/x/slack-management"], ["GET", "/api/bots/x/library"],
      ["POST", "/api/bots/x/sign-in-cards/m/done"], ["POST", "/api/bots/x/sign-in-cards/m/cancel"], ["POST", "/api/bots/x/sign-in-cards/m/save-login"],
      ["GET", "/api/bots/x/sign-in-cards/m/save-login"],
      ["GET", "/api/bots/x/browser/live"], ["POST", "/api/bots/x/browser/action"],
      ["GET", "/api/threads/t/messages/m/app"], ["GET", "/api/threads/t/messages/m/app/download"], ["POST", "/api/bots/x/apps/m/rpc"], ["POST", "/api/bots/x/apps/m/context"],
      ["POST", "/api/bots/x/queue/q/steer"], ["POST", "/api/groups/g/queue/q/steer"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("client");
    for (const [method, path] of [
      ["POST", "/api/cli-test"], ["GET", "/api/cli-candidates"], ["PATCH", "/api/instances/claude"],
      ["POST", "/api/bots/x/computer/exec"], ["POST", "/api/bots/x/computer/join"], ["POST", "/api/local-computer/run"],
      ["POST", "/api/bots/x/local-computer/join"], ["POST", "/api/bots/x/local-computer/screenshot"],
      ["GET", "/api/computers/boxes"], ["POST", "/api/computers/boxes/bx_23456789/delete"],
      ["POST", "/api/webhooks"], ["POST", "/api/webhooks/w/rotate"], ["POST", "/api/bots/x/skills"], ["PATCH", "/api/bots/x/skills/s"],
      ["PATCH", "/api/bots/x/model"], ["PATCH", "/api/groups/g/setup"], ["POST", "/api/teams/import"], ["POST", "/api/share/import"], ["POST", "/api/share/export"],
      ["POST", "/api/team-library/github"], ["GET", "/api/setup-import/grok"],
      ["GET", "/api/bots/x/memory"], ["PUT", "/api/bots/x/memory"], ["PUT", "/api/sidebar-sections/coordination"], ["PUT", "/api/groups/order"], ["GET", "/api/threads/t/events"],
      ["GET", "/api/mcp/servers"], ["POST", "/api/mcp/servers"], ["GET", "/api/bots/x/mcp-servers"], ["POST", "/api/connectors/slack/authorize"],
      ["POST", "/api/bots/x/slack-management"], ["GET", "/api/bots/x/slack-management/extra"], ["POST", "/api/bots/x/library"], ["GET", "/api/bots/x/library/extra"],
      ["PUT", "/api/config"], ["POST", "/api/auth/pairing"], ["GET", "/api/auth/sessions"], ["DELETE", "/api/auth/sessions/abc"],
      ["POST", "/api/live/session"], ["POST", "/api/live/call/end"], ["GET", "/api/live/call"], ["PATCH", "/api/live/settings"],
      ["POST", "/api/live/device-revoked"],
      ["POST", "/api/auth/pair"],
      ["GET", "/api/something-new"], ["GET", "/api/bots/x/threads"], ["GET", "/api/bots/x/threads/unread"], ["GET", "/api/bots/x/threads/t/more"], ["DELETE", "/api/bots/x/threads/t"],
      ["POST", "/api/bots/x/sign-in-cards/m/provide"], ["POST", "/api/browser-engine/install"],
      ["GET", "/api/logins"], ["POST", "/api/logins"], ["PATCH", "/api/logins/l1"], ["DELETE", "/api/logins/l1"],
      ["POST", "/api/logins/1password"], ["POST", "/api/logins/1password/refresh"], ["DELETE", "/api/logins/1password"],
      ["POST", "/api/vault/secrets"], ["PATCH", "/api/vault/secrets/s1"], ["GET", "/api/vault/secrets/s1"], ["DELETE", "/api/vault/secrets"],
      ["POST", "/api/threads/t/messages/m/app"], ["GET", "/api/bots/x/apps/m/rpc"], ["POST", "/api/bots/x/apps/m/delete"],
      ["POST", "/api/bots/x/apps/m/rpc/extra"], ["DELETE", "/api/bots/x/apps/m/context"],
      ["PATCH", "/api/logins/1password/vaults/v1"], ["GET", "/api/bots/x/sign-in-cards/m/done"],
      ["GET", "/api/bots/x/queue/q/steer"], ["POST", "/api/bots/x/queue/q/steer/more"], ["POST", "/api/groups/g/queue/q/steer/more"],
      ["GET", "/api/bots/b/speech"], ["DELETE", "/api/groups/g/speech"], ["POST", "/api/groups/g/speech/extra"],
      ["POST", "/api/tts/voices/add"], ["GET", "/api/inbox/read-all"], ["PUT", "/api/inbox/read-all"], ["POST", "/api/inbox/read-all/extra"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("lets any signed-in client read instance capabilities (queueing) so bots can be steered", () => {
    expect(requiredScope("GET", "/api/instances")).toBe("client");
  });

  it("lets a Team Cloud member reach only their own connections; who connects what stays an admin's", () => {
    for (const [method, path] of [
      ["GET", "/api/team/my-connections"], ["POST", "/api/team/my-connections/apps/gmail/connect"], ["DELETE", "/api/team/my-connections/apps/gmail"],
      ["POST", "/api/team/my-connections/mcp/mail/sign-in"], ["PUT", "/api/team/my-connections/mcp/mail/key"], ["PUT", "/api/team/my-connections/mcp/mail/bound-key"], ["DELETE", "/api/team/my-connections/mcp/mail"],
      ["GET", "/api/vault"], ["DELETE", "/api/vault/secrets/s1"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("client");
    for (const [method, path] of [
      ["PUT", "/api/team/connection-scopes"], ["GET", "/api/team/my-connections/mcp/mail/key"], ["POST", "/api/team/my-connections/apps/gmail"],
      ["POST", "/api/connectors/gmail/authorize"], ["POST", "/api/mcp/servers/mail/sign-in"],
    ] as const) expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
  });

  it("lets a desktop's own lending connector reach its device link only while lending is on, like its poll", () => {
    for (const path of ["/api/shared-computers/c1/poll", "/api/shared-computers/c1/link"]) {
      const method = path.endsWith("link") ? "GET" : "POST";
      expect(requiredScope(method, path, { sharedComputers: true }), path).toBe("client");
      expect(requiredScope(method, path, { sharedComputers: false }), path).toBe("admin");
    }
    expect(requiredScope("POST", "/api/shared-computers/c1/link", { sharedComputers: true })).toBe("admin");
  });

  it("lets a signed-in member reach only per-bot Local VM routes when perBotLocalVm is enabled, never chat-only pairings or shared/pool/VPS targets", () => {
    const botHash = "a".repeat(64);
    const allowed: ReadonlyArray<readonly [string, string]> = [
      ["GET", "/api/bots/x/local-computer"],
      ["POST", "/api/bots/x/local-computer/start"],
      ["POST", "/api/bots/x/local-computer/screenshot"],
      ["POST", "/api/bots/x/local-computer/join"],
      ["GET", "/api/bots/x/computer/control"],
      ["POST", "/api/bots/x/computer/control"],
      ["POST", "/api/bots/x/computer/viewer-close"],
      ["GET", `/api/desktop-viewer/local/bot-${botHash}`],
      ["GET", `/api/desktop-viewer/local/bot-${botHash}/websockify`],
    ];
    for (const [method, path] of allowed) {
      expect(requiredScope(method, path, { perBotLocalVm: true }, true), `${method} ${path} (member)`).toBe("client");
      expect(requiredScope(method, path, { perBotLocalVm: true }, false), `${method} ${path} (chat-only)`).toBe("admin");
      expect(requiredScope(method, path, { perBotLocalVm: false }, true), `${method} ${path} (not per-bot)`).toBe("admin");
    }
    for (const [method, path] of [
      ["GET", "/api/local-computer"],
      ["POST", "/api/local-computer/start"],
      ["POST", "/api/bots/x/local-computer/run"],
      ["POST", "/api/bots/x/local-computer/stop"],
      ["POST", "/api/bots/x/local-computer/remove"],
      ["POST", "/api/bots/x/computer/exec"],
      ["POST", "/api/bots/x/computer/join"],
      ["GET", "/api/desktop-viewer/local/shared"],
      ["GET", "/api/desktop-viewer/local/shared/websockify"],
      ["GET", "/api/desktop-viewer/local/pool-0"],
      ["GET", "/api/desktop-viewer/vps/x"],
    ] as const) {
      expect(requiredScope(method, path, { perBotLocalVm: true }, true), `${method} ${path} stays admin`).toBe("admin");
    }
  });

  it("limits a client's bot and room edits to display fields, naming the field it refused", () => {
    expect(clientBotPatchViolation({ unread: true })).toBeNull();
    expect(clientBotPatchViolation({ pinned: true, color: "green" })).toBeNull();
    expect(clientBotPatchViolation({ avatarCrop: "mascot", avatarZoom: 1, avatarFocusX: 0.5, avatarFocusY: 0.5, avatarUrl: null })).toBeNull();
    expect(clientBotPatchViolation({ avatarCrop: "square", name: "Renamed" })).toBe("name");
    expect(clientBotPatchViolation({ unread: true, autoApprove: true })).toBe("autoApprove");
    expect(clientBotPatchViolation({ cwd: "/" })).toBe("cwd");
    // X research counts against the Cloud plan's X calls: a paired phone may not switch it on.
    expect(clientBotPatchViolation({ xResearch: true })).toBe("xResearch");
    expect(clientBotPatchViolation({ recordBrowserSteps: true })).toBe("recordBrowserSteps");
    expect(clientBotPatchViolation([])).toBe("body");
    // A Team Cloud member changes no team bot's look, which everyone sees; their own MausBot's they do.
    expect(clientBotPatchViolation({ color: "blue" }, false, true)).toBe("color");
    expect(clientBotPatchViolation({ avatarUrl: null }, false, true)).toBe("avatarUrl");
    expect(clientBotPatchViolation({ mascotBody: "cursor" }, false, true)).toBe("mascotBody");
    expect(clientBotPatchViolation({ unread: false, pinned: true }, false, true)).toBeNull();
    expect(clientBotPatchViolation({ color: "blue", name: "Mine" }, true, true)).toBeNull();
    expect(clientGroupPatchViolation({ name: "Ops", unread: false, turnTimeoutMinutes: 30 })).toBeNull();
    expect(clientGroupPatchViolation({ cwd: "/tmp" })).toBe("cwd");
    expect(clientGroupPatchViolation({ memberIds: [] })).toBe("memberIds");
  });

  it("lets the owner's paired phone set a room's members, responder, turns and folder, never widen its audience", () => {
    expect(pairedDeviceGroupPatchViolation({ name: "Ops", unread: false, memberIds: ["ada"] })).toBeNull();
    expect(pairedDeviceGroupPatchViolation({ name: "Ops", cwd: "/", defaultResponder: { kind: "everyone" }, turnsPerMember: 2 })).toBeNull();
    expect(pairedDeviceGroupPatchViolation({ resetAudience: true })).toBe("resetAudience");
    expect(pairedDeviceGroupPatchViolation({ audienceFloor: "everyone" })).toBe("audienceFloor");
    expect(pairedDeviceGroupPatchViolation([])).toBe("body");
  });

  it("lets the owner's paired phone change a bot's access and settings, its tools and where it reaches, never This computer or its chain of command", () => {
    expect(pairedDeviceBotPatchViolation({
      cwd: "/tmp", browser: true, recordBrowserSteps: true, xResearch: true, composio: true, connectorScopes: null,
      computer: "cloud", cloudBackend: "box", visibility: "admins", checkWork: null, memoryModel: null, cacheKeepWarm: null, maxThreads: 2,
    })).toBeNull();
    // Set as main conversation: the bot route takes only one of this bot's open conversations, or null for the oldest.
    expect(pairedDeviceBotPatchViolation({ mainThreadChoice: "th_1" })).toBeNull();
    expect(pairedDeviceBotPatchViolation({ mainThreadChoice: null })).toBeNull();
    expect(pairedDeviceBotPatchViolation({ computer: null })).toBe("computer");
    expect(pairedDeviceBotPatchViolation({ cloudBackend: ["vps"] })).toBe("cloudBackend");
    expect(pairedDeviceBotPatchViolation({ computer: "local" })).toBe("computer");
    expect(pairedDeviceBotPatchViolation({ browser: true, toolsOff: ["browser"], vpsAlias: "gamma", outbound: { policy: "ask" }, chiefOfStaff: false })).toBeNull();
    expect(pairedDeviceBotPatchViolation({ chiefOfStaff: "yes" })).toBe("chiefOfStaff");
    expect(pairedDeviceBotPatchViolation({ reportsTo: "bot_other" })).toBe("reportsTo");
    expect(pairedDeviceBotPatchViolation([])).toBe("body");
  });

  it("refuses a session without the admin scope a bot's move into or out of a department", () => {
    expect(clientBotPatchViolation({ section: "Work" }, false, true)).toBe("section");
    expect(clientBotPatchViolation({ section: "" }, false, true)).toBe("section");
    for (const method of ["POST", "PUT"]) expect(requiredScope(method, "/api/sidebar-sections"), method).toBe("admin");
  });

  it("lets a bot's maker without the admin scope say who it is and how it looks, never what it may do or whom it directs", () => {
    const profile = { name: "Scout", title: "Trips", soul: "Plans trips.", color: "teal", avatarCrop: "square", voice: "alloy", modelSelection: { instanceId: "claude", model: "m" } };
    expect(adminOnlyBotSetting(profile)).toBeNull();
    for (const field of ["approvalMode", "autoApprove", "alwaysAllow", "chiefOfStaff", "managedSections", "computer", "cwd",
      "mcpServers", "browserProfile", "toolScope", "composio", "browser", "section", "visibility", "reportsTo", "preset", "defaultBot", "installedPackage"]) {
      expect(adminOnlyBotSetting({ ...profile, [field]: true }), field).toBe(field);
      expect(botProfileSettings({ ...profile, [field]: true }), field).toEqual(profile);
    }
  });
});

describe("resolveRequestAuth", () => {
  let dir: string;
  let sessions: SessionRegistry;
  const cookieName = "omb_session_8799_env";
  const resolve = (headers: Record<string, string>, path = "/api/bots", method = "GET") =>
    resolveRequestAuth(request(headers, method), { sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x") });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-auth-"));
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps an owner-only page to the owner's own admin session: an anonymous or client-only request is refused", () => {
    const path = `/api/published-pages/${"a".repeat(32)}/`;
    expect(requiredScope("GET", path)).toBe("admin");
    expect(resolve({ host: "bots.example.com" }, path)).toMatchObject({ auth: null, status: 403 });
    const client = sessions.issue({ label: "phone", scopes: ["client"] });
    expect(resolve({ host: "bots.example.com", authorization: `Bearer ${client.token}` }, path)).toMatchObject({ auth: null, status: 403 });
    const owner = sessions.issue({ label: "owner", scopes: ["admin", "client"] });
    expect(resolve({ host: "bots.example.com", authorization: `Bearer ${owner.token}` }, path).auth).toMatchObject({ kind: "session", scopes: ["admin", "client"] });
  });

  it("treats a request the companion carries for a web session as remote: only its own session counts", () => {
    // The companion's real headers (companion/src/session-route.ts), however the device dressed the request.
    const carried = (headers: Record<string, string>) =>
      webSessionHeaders(request({ host: "127.0.0.1:8799", ...headers }), "web-1") as Record<string, string>;
    const forged = { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1", cookie: `${cookieName}=stolen`, origin: "http://127.0.0.1:8799" };
    expect(resolve(carried(forged)).auth).toBeNull();
    expect(resolve(carried({ ...forged, authorization: "Bearer omb_sess_wrong" })).auth).toBeNull();
    const { token } = sessions.issue({ label: "web", scopes: ["admin", "client"] });
    expect(resolve(carried({ ...forged, authorization: `Bearer ${token}` })).auth?.kind).toBe("session");
    // From the companion on this machine, the lockout counts this device, never every device as one.
    expect(requestSource({ headers: carried(forged), socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage)).toBe("relay-web-1");
  });

  it.each(["speech", "point-destination"])("binds relayed %s to the device without replacing the web session", route => {
    const { token, session } = sessions.issue({ label: "paired", scopes: ["client"] });
    const check = (device: string, proof: string) => {
      const headers = webSessionHeaders(request({ authorization: `Bearer ${token}` }), device) as Record<string, string>;
      return resolveRequestAuth(request({ ...headers, "x-openmausbot-companion-device": device,
        "x-openmausbot-companion-auth": proof }, "POST"), {
        sessions, cookieName, streamPath: "/api/events", url: new URL("https://companion-relay.invalid/api/bots/b/" + route),
        companionMutationToken: "test-relay",
      }).auth;
    };
    expect(check("mac-one", "test-relay")).toMatchObject({ kind: "session", speechDevice: "mac-one", session: { id: session.id }, scopes: ["client"] });
    expect(check("mac-one", "wrong")).toBeNull();
    expect(check("", "test-relay")).toBeNull();
  });

  it.each(["begin", "finish", "status", "challenge", "confirm"])("requires an email session and trusted device identity for %s", step => {
    sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => ["client"] });
    const { token } = sessions.issue({ label: "paired", email: "person@example.test", scopes: ["client"] });
    const host = "desktop:" + "ab".repeat(16);
    const check = (identity: string, proof = "test-relay", bearer = token) => resolveRequestAuth(request({
      host: "companion-relay.invalid", authorization: "Bearer " + bearer, "x-openmausbot-companion-device": "mac-one",
      "x-openmausbot-companion-auth": proof, "x-openmausbot-speech-host": identity,
    }, "POST"), { sessions, cookieName, streamPath: "/api/events",
      url: new URL("https://companion-relay.invalid/api/speech/devices/" + step), companionMutationToken: "test-relay" }).auth;
    expect(check(host)).toMatchObject({ kind: "session", speechDevice: "mac-one", speechHost: host });
    expect(check(host, "wrong")).toBeNull();
    expect(check("http://server.ts.net")).toBeNull();
    expect(check(host, "test-relay", sessions.issue({ label: "paired", scopes: ["client"] }).token)).toBeNull();
  });

  it("accepts authenticated relay mutations without exposing the desktop owner capability", () => {
    const headers = {
      host: "127.0.0.1:8799",
      "x-openmausbot-companion": "1",
      "x-openmausbot-companion-device": "phone-1",
      "x-openmausbot-companion-auth": "relay-secret",
    };
    const check = (method: string, path: string, overrides: Record<string, string> = {}, relay = "relay-secret") =>
      resolveRequestAuth(request({ ...headers, ...overrides }, method), {
        sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://localhost"),
        loopbackMutationToken: "desktop-secret", companionMutationToken: relay,
      });
    for (const [method, path] of [
      ["POST", "/api/bots"], ["POST", "/api/bots/b/messages"],
      ["GET", "/api/groups/r/speech"], ["POST", "/api/groups/r/speech"], ["POST", "/api/bots/b/speech"],
      ["POST", "/api/bots/b/read"], ["POST", "/api/bots/b/respond"],
      ["POST", "/api/bots/b/secret-cards/card/provide"],
      ["GET", "/api/events"], ["PATCH", "/api/bots/b/profile"],
      ["GET", "/api/bots/b/browser/live"], ["POST", "/api/bots/b/browser/action"],
      ["GET", "/api/groups/g/threads/summary"],
    ]) expect(check(method, path).auth?.kind, path).toBe("loopback");
    expect(check("GET", "/api/phones/self/jobs").auth).toEqual({ kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" });
    expect(check("POST", "/api/local-apps").auth).toBeNull();
    expect(check("GET", "/api/bots/b/skills").auth?.kind).toBe("loopback");
    expect(check("POST", "/api/bots/b/skills").auth?.kind).toBe("loopback");
    expect(check("GET", "/api/bots/b/skills/research").auth).toBeNull();
    expect(check("DELETE", "/api/attachments/abc-1.jpg").auth).toEqual({ kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" });
    expect(check("DELETE", "/api/attachments/..%2Fconfig.json").auth).toBeNull();
    const plain = resolveRequestAuth(request({ host: "127.0.0.1:8799", "x-openmausbot-companion": "1", "x-openmausbot-companion-device": "phone-1" }, "GET"), {
      sessions, cookieName, streamPath: "/api/events", url: new URL("/api/phones/self/jobs", "http://localhost"),
      loopbackMutationToken: "desktop-secret", companionMutationToken: "relay-secret",
    });
    expect(plain.auth).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    for (const [method, path] of [
      ["POST", "/api/bots/b/browser/live"], ["GET", "/api/bots/b/browser/action"],
      ["POST", "/api/bots/b/browser/restart"],
    ]) expect(check(method, path).auth?.kind, path).not.toBe("loopback");
    const forged: Record<string, string>[] = [
      { "x-openmausbot-companion-auth": "" },
      { "x-openmausbot-companion-auth": "desktop-secret" },
      { "x-openmausbot-companion-device": "" },
      { "x-openmausbot-companion": "0" },
      { origin: "https://evil.example" },
      { "x-forwarded-for": "203.0.113.1" },
      { host: "remote.example" },
    ];
    for (const overrides of forged) expect(check("POST", "/api/bots/b/read", overrides).auth).toBeNull();
    expect(check("POST", "/api/bots/b/read", {}, "").auth).toBeNull();
    for (const [method, path] of [
      ["PATCH", "/api/config"], ["POST", "/api/auth/pairing"],
      ["POST", "/api/internal/anything"], ["GET", "/api/auth/sessions"],
      ["POST", "/api/not-yet-supported"],
    ]) expect(check(method, path).auth, path).toBeNull();
    expect(check("POST", "/api/live/device-revoked").auth?.kind).toBe("loopback");
    for (const overrides of forged) expect(check("POST", "/api/live/device-revoked", overrides).auth).toBeNull();
    expect(check("GET", "/api/live/device-revoked").auth).toBeNull();
  });

  function pairedToken(scopes: Array<"admin" | "client"> = ["admin", "client"]): string {
    const { code } = sessions.openPairing({ scopes });
    const result = sessions.exchange({ code, label: "test", source: "1.2.3.4" });
    if (!result.ok) throw new Error(result.error);
    return result.token;
  }

  it("keeps the loopback owner path exactly as before", () => {
    expect(resolve({ host: "127.0.0.1:8799" }).auth).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    expect(resolve({ host: "127.0.0.1:8799", origin: "http://localhost:8799" }).auth?.kind).toBe("loopback");
    const foreignHost = resolve({ host: "100.64.0.9:8799" });
    expect(foreignHost.auth).toBeNull();
    expect(foreignHost.status).toBe(403);
    expect(foreignHost.error).toMatch(/loopback host required.*pair this device/);
    const foreignOrigin = resolve({ host: "127.0.0.1:8799", origin: "https://evil.example" });
    expect(foreignOrigin.status).toBe(403);
    expect(foreignOrigin.error).toBe("forbidden: cross-origin request");
  });

  it("rejects revoked email cookies, bearers and tickets without falling back to loopback ownership", () => {
    let allowed: Array<"admin" | "client"> = ["admin", "client"];
    sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => allowed });
    const paired = pairedToken();
    const email = sessions.issue({ label: "browser", email: "person@example.test", scopes: ["admin", "client"] });
    const { ticket } = sessions.issueStreamTicket(email.session.id);
    expect(resolve({ host: "localhost", cookie: `${cookieName}=${email.token}` }).auth?.kind).toBe("session");
    allowed = ["client"];
    for (const host of ["bots.example.com", "localhost"]) {
      expect(resolve({ host, cookie: `${cookieName}=${email.token}` })).toMatchObject({ auth: null, status: 401 });
      expect(resolve({ host, authorization: `Bearer ${email.token}` })).toMatchObject({ auth: null, status: 401 });
      expect(resolve({ host }, `/api/events?ticket=${ticket}`)).toMatchObject({ auth: null, status: 401 });
    }
    expect(resolve({ host: "localhost", authorization: `Bearer ${paired}` }).auth?.kind).toBe("session");
    expect(resolve({ host: "localhost" }).auth?.kind).toBe("loopback");
  });

  it("renews a session only for a request that passed the origin and scope checks", () => {
    let clock = 1_700_000_000_000;
    sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
    const { code } = sessions.openPairing({ scopes: ["client"] });
    const result = sessions.exchange({ code, label: "phone", source: "10.0.0.2" });
    if (!result.ok) throw new Error(result.error);
    const { token, session } = result;
    clock += SESSION_TTL_MS / 2 + 1;
    const csrf = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "https://evil.example" }, "/api/bots", "POST");
    expect(csrf.error).toBe("forbidden: cross-origin request");
    expect(sessions.list()[0]?.expiresAt).toBe(session.expiresAt);
    const overScope = resolve({ authorization: `Bearer ${token}` }, "/api/webhooks", "POST");
    expect(overScope.status).toBe(403);
    expect(sessions.list()[0]?.expiresAt).toBe(session.expiresAt);
    const { ticket } = sessions.issueStreamTicket(session.id);
    const stream = resolve({ host: "bots.example.com" }, `/api/events?ticket=${ticket}`);
    expect(stream.auth?.kind === "session" && stream.auth.via).toBe("ticket");
    expect(sessions.list()[0]?.expiresAt).toBe(session.expiresAt);
    const ok = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "http://bots.example.com" });
    expect(ok.auth?.kind).toBe("session");
    expect(sessions.list()[0]?.expiresAt).toBe(clock + SESSION_TTL_MS);
    clock += SESSION_TTL_MS + 1;
    const expired = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "http://bots.example.com" });
    expect(expired.status).toBe(401);
    expect(sessions.list()).toEqual([]);
  });

  it("requires the packaged desktop capability for public loopback mutations", () => {
    const options = (path: string) => ({
      sessions,
      cookieName,
      streamPath: "/api/events",
      url: new URL(path, "http://x"),
      loopbackMutationToken: "owner-token-123",
    });
    const denied = resolveRequestAuth(
      request({ host: "127.0.0.1:8799" }, "PATCH"),
      options("/api/bots/bot-1"),
    );
    expect(denied.auth).toBeNull();
    expect(denied.status).toBe(403);
    expect(denied.error).toMatch(/desktop app or a paired device/);

    const desktop = resolveRequestAuth(
      request({
        host: "127.0.0.1:8799",
        "x-openmausbot-desktop-owner": "owner-token-123",
      }, "POST"),
      options("/api/routines"),
    );
    expect(desktop.auth?.kind).toBe("loopback");

    expect(resolveRequestAuth(
      request({ host: "127.0.0.1:8799" }, "GET"),
      options("/api/bots"),
    ).auth?.kind).toBe("loopback");
    const connectorRefresh = resolveRequestAuth(
      request({ host: "127.0.0.1:8799" }, "GET"),
      options("/api/bots/bot-1/connector-cards/card-1/status?threadId=thread-1"),
    );
    expect(connectorRefresh.auth).toBeNull();
    expect(connectorRefresh.status).toBe(403);
    for (const path of ["/api/desktop-viewer/vps/bot-1", "/api/desktop-viewer/local/shared/websockify", "/api/webhooks/hook-1/address", "/api/telegram", "/api/setup-import/grok",
      "/api/local-computer", "/api/bots/bot-1/local-computer", "/api/usb-phones/PHONE1/stream", "/api/usb-phones/emulator-5554/stream", "/api/usb-phones/SM.G991B/stream",
      "/api/bots/bot-1/browser/stream", "/api/bots/bot-1/browser/desktop", "/api/mcp/servers"]) {
      expect(resolveRequestAuth(request({ host: "127.0.0.1:8799" }, "GET"), options(path)).status, path).toBe(403);
      expect(resolveRequestAuth(request({ host: "127.0.0.1:8799", "x-openmausbot-desktop-owner": "owner-token-123" }, "GET"), options(path)).auth?.kind, path)
        .toBe("loopback");
    }
    for (const path of ["/api/webhooks", "/api/local-computer/instances", "/api/bots/bot-1/local-computer/screenshot", "/api/usb-phones",
      "/api/bots/bot-1/mcp-servers", "/api/mcp/servers/linear/sign-in/00000000-0000-0000-0000-000000000000"]) {
      expect(resolveRequestAuth(request({ host: "127.0.0.1:8799" }, "GET"), options(path)).auth?.kind, path).toBe("loopback");
    }
    expect(resolveRequestAuth(
      request({ host: "127.0.0.1:8799" }, "POST"),
      options("/api/internal/coordinate-bots"),
    ).auth?.kind).toBe("loopback");
  });

  it.each(["/api/updates/engines", "/api/updates/clis"])("lets only the desktop's own page or main process read or press %s over loopback", (path) => {
    const options = { sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x"), loopbackMutationToken: "owner-token-123" };
    const owner = { "x-openmausbot-desktop-owner": "owner-token-123" };
    for (const method of ["GET", "POST"]) {
      const program = resolveRequestAuth(request({ host: "127.0.0.1:8799" }, method), options);
      expect(program.auth, `${method} from a local program`).toBeNull();
      expect(program.status).toBe(403);
      const crossSite = resolveRequestAuth(request({ host: "127.0.0.1:8799", origin: "http://127.0.0.1:9000", "sec-fetch-site": "cross-site", ...owner }, method), options);
      expect(crossSite.auth, `${method} from another page`).toBeNull();
      expect(resolveRequestAuth(request({ host: "127.0.0.1:8799", ...owner }, method), options).auth?.kind, `${method} from the desktop`).toBe("loopback");
    }
  });

  it("lets only the desktop's own page or main process take or let go of the restart hold over loopback", () => {
    const options = { sessions, cookieName, streamPath: "/api/events", url: new URL("/api/updates/hold", "http://x"), loopbackMutationToken: "owner-token-123" };
    const owner = { "x-openmausbot-desktop-owner": "owner-token-123" };
    for (const method of ["POST", "DELETE"]) {
      const program = resolveRequestAuth(request({ host: "127.0.0.1:8799" }, method), options);
      expect(program.auth, `${method} from a local program`).toBeNull();
      expect(program.status).toBe(403);
      expect(resolveRequestAuth(request({ host: "127.0.0.1:8799", ...owner }, method), options).auth?.kind, `${method} from the desktop`).toBe("loopback");
    }
  });

  it("never grants loopback trust to a request that came through a proxy, whatever Host it carries", () => {
    expect(isProxied(request({ host: "localhost", "x-forwarded-for": "203.0.113.9" }))).toBe(true);
    expect(isProxied(request({ host: "localhost", "x-forwarded-proto": "https" }))).toBe(true);
    for (const name of ["x-real-ip", "cf-connecting-ip", "true-client-ip", "x-client-ip"]) {
      expect(isProxied(request({ host: "localhost", [name]: "203.0.113.9" }))).toBe(true);
      expect(resolve({ host: "localhost", [name]: "203.0.113.9" }).auth).toBeNull();
    }
    expect(isProxied(request({ host: "localhost" }))).toBe(false);
    const viaProxy = resolve({ host: "localhost", "x-forwarded-for": "203.0.113.9" });
    expect(viaProxy.auth).toBeNull();
    expect(viaProxy.status).toBe(403);
    expect(viaProxy.error).toMatch(/came through a proxy.*pair this device/);
    const rewritten = resolve({ host: "127.0.0.1:8799", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" });
    expect(rewritten.auth).toBeNull();
    const token = pairedToken();
    expect(resolve({ host: "localhost", "x-forwarded-for": "203.0.113.9", authorization: `Bearer ${token}` }).auth?.kind).toBe("session");
  });

  it("admits a bearer session from any host and reports how it authenticated", () => {
    const token = pairedToken();
    const r = resolve({ host: "100.64.0.9:8799", authorization: `Bearer ${token}` });
    expect(r.auth?.kind).toBe("session");
    expect(r.auth?.kind === "session" && r.auth.via).toBe("bearer");
  });

  it("admits the cookie only same-origin, so a foreign page cannot ride it", () => {
    const token = pairedToken();
    const ok = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "http://bots.example.com" });
    expect(ok.auth?.kind).toBe("session");
    const csrf = resolve({ host: "bots.example.com", cookie: `${cookieName}=${token}`, origin: "https://evil.example" }, "/api/bots", "POST");
    expect(csrf.auth).toBeNull();
    expect(csrf.status).toBe(403);
    expect(csrf.error).toBe("forbidden: cross-origin request");
  });

  it("takes a moved Cloud home's configured former address as its own, and no other, whatever X-Forwarded-Host says", () => {
    const token = pairedToken();
    const { credential } = sessions.openPairing({ browser: true, owner: "ada@example.test" });
    const browser = sessions.exchange({ code: credential, label: "Chrome on Mac", source: "1.2.3.4", browser: true });
    if (!browser.ok) throw new Error(browser.error);
    // What the old address's forwarder sends: Host rewritten to this home's name, the page's own Origin kept.
    const forwarded = (origin: string, cookie = token, extra: Record<string, string> = {}) => ({
      host: "omb-u-1.homes.example", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9", "x-forwarded-host": "omb-u-1.fly.dev",
      cookie: `${cookieName}=${cookie}`, origin, ...extra,
    });
    const page = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };
    try {
      acceptLegacyOrigins(["https://omb-u-1.fly.dev"]);
      expect(resolve(forwarded("https://omb-u-1.fly.dev"), "/api/bots", "POST").auth?.kind).toBe("session");
      expect(resolve(forwarded("https://OMB-U-1.fly.dev "), "/api/bots", "POST").auth?.kind).toBe("session");
      expect(resolve(forwarded("https://omb-u-1.fly.dev", browser.token, page), "/api/bots", "POST").auth?.kind).toBe("session");
      expect(resolve(forwarded("https://omb-u-1.fly.dev"), "/api/events").auth?.kind).toBe("session");
      expect(isSameOrigin(request({ host: "omb-u-1.homes.example", "x-forwarded-proto": "https", origin: "https://omb-u-1.fly.dev", upgrade: "websocket" }))).toBe(true);
      expect(provesSameOrigin(request({ host: "omb-u-1.homes.example", "x-forwarded-proto": "https", origin: "https://omb-u-1.fly.dev" }))).toBe(true);
      // Only the exact origin: not another app on the same provider, its http twin, a port, or a name X-Forwarded-Host gives.
      for (const origin of ["https://omb-u-2.fly.dev", "http://omb-u-1.fly.dev", "https://omb-u-1.fly.dev:8443", "https://evil.example"]) {
        const refused = resolve(forwarded(origin), "/api/bots", "POST");
        expect(refused, origin).toMatchObject({ auth: null, status: 403, error: "forbidden: cross-origin request" });
      }
      expect(isSameOrigin(request({ host: "omb-u-1.homes.example", "x-forwarded-proto": "https", "x-forwarded-host": "evil.example", origin: "https://evil.example" }))).toBe(false);
      // Never loopback trust: the former address is a remote page's, so a request with no session is still refused.
      expect(resolve({ host: "127.0.0.1:8799", origin: "https://omb-u-1.fly.dev" }).auth).toBeNull();
    } finally {
      acceptLegacyOrigins([]);
    }
    const unconfigured = resolve(forwarded("https://omb-u-1.fly.dev"), "/api/bots", "POST");
    expect(unconfigured).toMatchObject({ auth: null, status: 403, error: "forbidden: cross-origin request" });
    expect(isSameOrigin(request({ host: "omb-u-1.homes.example", "x-forwarded-proto": "https", "x-forwarded-host": "omb-u-1.fly.dev", origin: "https://omb-u-1.fly.dev" }))).toBe(false);
  });

  it("lets a browser sign-in's session make changes only when the browser says the request is its own page's", () => {
    const { credential } = sessions.openPairing({ browser: true, owner: "ada@example.test" });
    const signedIn = sessions.exchange({ code: credential, label: "Chrome on Mac", source: "1.2.3.4", browser: true });
    if (!signedIn.ok) throw new Error(signedIn.error);
    const cookie = `${cookieName}=${signedIn.token}`;
    const cloud = { host: "omb-u-0123456789ab.fly.dev", "x-forwarded-proto": "https", cookie };
    expect(resolve(cloud).auth?.kind).toBe("session");
    expect(resolve({ ...cloud, origin: "https://omb-u-0123456789ab.fly.dev" }, "/api/bots", "POST").auth?.kind).toBe("session");
    expect(resolve({ ...cloud, "sec-fetch-site": "same-origin" }, "/api/bots", "DELETE").auth?.kind).toBe("session");
    for (const [headers, method] of [[{}, "POST"], [{}, "PUT"], [{}, "PATCH"], [{}, "DELETE"], [{ "sec-fetch-site": "none" }, "POST"], [{ "sec-fetch-site": "cross-site" }, "POST"],
      [{ "sec-fetch-site": "same-site" }, "POST"], [{ origin: "https://evil.example", "sec-fetch-site": "same-origin" }, "POST"]] as const) {
      const refused = resolve({ ...cloud, ...headers }, "/api/bots", method);
      expect(refused.auth, `${method} ${JSON.stringify(headers)}`).toBeNull();
      expect(refused.status).toBe(403);
    }
    expect(resolve(cloud, "/api/bots", "POST").error).toBe("forbidden: this browser's session makes changes only from its own page");
    const connectorRefresh = "/api/bots/bot-1/connector-cards/card-1/status";
    const notItsPage: Record<string, string>[] = [{}, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }];
    for (const headers of notItsPage) {
      expect(resolve({ ...cloud, ...headers }, connectorRefresh, "GET").auth, JSON.stringify(headers)).toBeNull();
    }
    expect(resolve({ ...cloud, "sec-fetch-site": "same-origin" }, connectorRefresh, "GET").auth?.kind).toBe("session");
    expect(resolve({ ...cloud, "sec-fetch-site": "same-site" }, "/api/bots", "GET").auth?.kind).toBe("session");
    const paired = pairedToken();
    expect(resolve({ host: "omb-u-0123456789ab.fly.dev", "x-forwarded-proto": "https", cookie: `${cookieName}=${paired}` }, "/api/bots", "POST").auth?.kind).toBe("session");
    expect(provesSameOrigin(request({ host: "a.example", origin: "http://a.example" }))).toBe(true);
    expect(provesSameOrigin(request({ host: "a.example" }))).toBe(false);
    expect(provesSameOrigin(request({ host: "a.example", origin: "https://evil.example", "sec-fetch-site": "same-origin" }))).toBe(false);
  });

  it("accepts a stream ticket on the event stream only, once", () => {
    const token = pairedToken();
    const session = sessions.authenticate(token);
    if (!session) throw new Error("no session");
    const { ticket } = sessions.issueStreamTicket(session.id);
    expect(resolve({ host: "bots.example.com" }, `/api/events?ticket=${ticket}`).auth?.kind).toBe("session");
    expect(resolve({ host: "bots.example.com" }, `/api/events?ticket=${ticket}`).status).toBe(401);
    const { ticket: other } = sessions.issueStreamTicket(session.id);
    expect(resolve({ host: "bots.example.com" }, `/api/bots?ticket=${other}`).auth).toBeNull();
  });

  it("enforces scope: a client-only session cannot manage pairing or write config", () => {
    const token = pairedToken(["client"]);
    const denied = resolve({ host: "bots.example.com", authorization: `Bearer ${token}` }, "/api/auth/pairing", "POST");
    expect(denied.status).toBe(403);
    expect(denied.error).toContain("lacks the admin scope");
    const mcpDenied = resolve(
      { host: "bots.example.com", authorization: `Bearer ${token}` },
      "/api/mcp/servers/github/test",
      "POST",
    );
    expect(mcpDenied.status).toBe(403);
    expect(mcpDenied.error).toContain("lacks the admin scope");
    expect(resolve({ host: "bots.example.com", authorization: `Bearer ${token}` }, "/api/bots").auth?.kind).toBe("session");
  });

  it.each([
    ["GET", "/api/settings/custom-domain"],
    ["POST", "/api/settings/custom-domain"],
    ["DELETE", "/api/settings/custom-domain"],
    ["GET", "/api/instances/codex/auth/status?flowId=private-device-flow"],
    ["POST", "/api/instances/codex/auth/start"],
    ["POST", "/api/instances/codex/auth/cancel"],
    ["POST", "/api/instances/codex/auth/sign-out"],
    ["POST", "/api/instances/claude-work/auth/sign-out"],
    ["GET", "/api/usage?from=2026-09-01&to=2026-09-30"],
    ["GET", "/api/usage.csv?from=2026-09-01&to=2026-09-30"],
    ["GET", "/api/usage/insights?from=2026-09-01&to=2026-09-30"],
    ["POST", "/api/keys/test"],
    ["GET", "/api/fleet"],
    ["POST", "/api/fleet/workspaces"],
    ["DELETE", "/api/fleet/workspaces/acme"],
    ["POST", "/api/fleet/upgrade"],
    ["POST", "/api/instances/antigravity/auth/complete"],
    ["GET", "/api/computers/usage"],
  ])("requires admin for server Settings: %s %s", (method, path) => {
    expect(requiredScope(method, path.split("?")[0]!)).toBe("admin");
    const client = pairedToken(["client"]);
    const admin = pairedToken(["admin"]);
    const headers = { host: "bots.example.com", "x-forwarded-proto": "https", origin: "https://bots.example.com" };
    const clientCredentials: Record<string, string>[] = [{ authorization: `Bearer ${client}` }, { cookie: `${cookieName}=${client}` }];
    for (const credential of clientCredentials) {
      const denied = resolve({ ...headers, ...credential }, path, method);
      expect(denied.auth).toBeNull();
      expect(denied.status).toBe(403);
      expect(denied.error).toContain("lacks the admin scope");
    }
    expect(resolve({ ...headers, authorization: `Bearer ${admin}` }, path, method).auth?.kind).toBe("session");
    expect(resolve(headers, path, method).auth).toBeNull();
  });

  it("explains a dead credential instead of silently falling back, even on loopback", () => {
    const token = pairedToken();
    const session = sessions.authenticate(token);
    if (!session) throw new Error("no session");
    sessions.revoke(session.id);
    const remote = resolve({ host: "bots.example.com", authorization: `Bearer ${token}` });
    expect(remote).toMatchObject({ status: 401, code: "session_revoked", errorKey: "serverError.auth.sessionExpired" });
    expect(resolve({ host: "127.0.0.1:8799", cookie: `${cookieName}=${token}` })).toMatchObject({ auth: null, status: 401, code: "session_revoked" });
    const never = resolve({ host: "bots.example.com", authorization: `Bearer omb_sess_${"x".repeat(43)}` });
    expect(never).toMatchObject({ status: 401, code: "session_unknown", errorKey: "serverError.auth.sessionExpired" });
    expect(never.error).toMatch(/pair this device again/);
  });

  it("says a removed copy of MausBot was removed, and gives a stream ticket no code", () => {
    const installation = "mbx_" + "Q".repeat(22);
    const { code } = sessions.openPairing({ installation });
    const paired = sessions.exchange({ code, label: "MausBot (Chrome)", source: "a", installation });
    if (!paired.ok) throw new Error(paired.error);
    sessions.revokeInstallation(installation);
    expect(resolve({ host: "bots.example.com", authorization: `Bearer ${paired.token}` }))
      .toMatchObject({ auth: null, status: 401, code: "installation_removed", errorKey: "serverError.auth.installationRemoved" });
    expect(resolve({ host: "bots.example.com" }, "/api/events?ticket=omb_tkt_gone").code).toBeUndefined();
  });

  it("never lets MausBot's own session act as admin, whatever role it records: a chat device's routes and its own only", () => {
    const installation = "mbx_" + "Q".repeat(22);
    const { code } = sessions.openPairing({ installation, scopes: ["admin", "client"] });
    const paired = sessions.exchange({ code, label: "MausBot (Chrome)", source: "a", installation });
    if (!paired.ok) throw new Error(paired.error);
    const as = (path: string, method = "GET") => resolve({ host: "bots.example.com", authorization: `Bearer ${paired.token}` }, path, method);
    const chat = as("/api/bots/b1/messages", "POST");
    expect(chat.auth, "it chats").not.toBeNull();
    expect(chat.auth?.scopes, "and handlers see a chat device's scope").toEqual(["client"]);
    expect(as("/api/auth/extension-login/renew", "POST").auth, "its own renewal").not.toBeNull();
    expect(as("/api/browser/extension-link/ticket", "POST").auth, "its browser link, whose handler decides").not.toBeNull();
    for (const [path, method] of [["/api/auth/pairing", "POST"], ["/api/config", "PUT"], ["/api/auth/sessions", "GET"], ["/api/team/phone-pairing", "POST"], ["/api/shared-computers/connect", "POST"], ["/api/phones/self", "PUT"],
      ["/api/bots/b1/projects", "POST"], ["/api/bots/b1/projects/p", "PATCH"], ["/api/bots/b1/projects/p", "DELETE"],
      ["/api/bots/b1/bot-api", "POST"], ["/api/bots/b1/bot-api", "GET"], ["/api/bots/b1/bot-api/new-key", "POST"], ["/api/team-move-in", "POST"]] as const) {
      expect(as(path, method), `${method} ${path}`).toMatchObject({ auth: null, status: 403 });
    }
    expect(mausbotMayReach("POST", "/api/auth/pairing"), "no admin code, ever").toBe(false);
    const phone = sessions.openPairing({ scopes: ["admin", "client"] });
    const device = sessions.exchange({ code: phone.code, label: "Phone", source: "a" });
    if (!device.ok) throw new Error(device.error);
    expect(resolve({ host: "bots.example.com", authorization: `Bearer ${device.token}` }, "/api/auth/pairing", "POST").auth?.scopes, "an ordinary device keeps its role").toEqual(["admin", "client"]);
  });

  it("hands MausBot's handlers a chat device's scope on a personal Cloud too, while its record stays the owner's", () => {
    sessions.requireAdmin({ error: "Only the owner signs in here." } as never);
    const installation = "mbx_" + "Q".repeat(22);
    const { code } = sessions.openPairing({ installation, scopes: ["admin", "client"] });
    const paired = sessions.exchange({ code, label: "MausBot (Chrome)", source: "a", installation });
    if (!paired.ok) throw new Error(paired.error);
    const as = (path: string, method = "GET") => resolve({ host: "bots.example.com", authorization: `Bearer ${paired.token}` }, path, method);
    const sent = as("/api/bots/b1/messages", "POST").auth;
    expect(sent?.scopes, "it can't delete or reconfigure bots as admin").toEqual(["client"]);
    expect(sent?.kind === "session" && sent.session.scopes, "whose it is: the owner's").toEqual(["admin", "client"]);
    expect(as("/api/auth/pairing", "POST"), "still never an admin route").toMatchObject({ auth: null, status: 403 });
  });
});

describe("a listener on the local network (openmausbot serve --lan)", () => {
  // SAFETY: only headers, method and the socket peer are read
  const fromPeer = (remoteAddress: string, headers: Record<string, string>) => ({ headers, method: "GET", socket: { remoteAddress } }) as unknown as IncomingMessage;
  const gate = (dir: string) => ({ sessions: new SessionRegistry({ file: join(dir, "sessions.json") }), cookieName: "omb_session_test", streamPath: "/api/events", url: new URL("/api/bots", "http://x") });

  it("never makes another machine the owner, whatever Host it writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-auth-lan-"));
    try {
      for (const peer of ["192.168.1.50", "::ffff:192.168.1.50", "100.101.102.103", "fd12::5"]) {
        const spoofed = resolveRequestAuth(fromPeer(peer, { host: "127.0.0.1:8799" }), gate(dir));
        expect([peer, spoofed.auth]).toEqual([peer, null]);
        expect(isProxied(fromPeer(peer, { host: "localhost" }))).toBe(true);
      }
      for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
        expect(resolveRequestAuth(fromPeer(peer, { host: "127.0.0.1:8799" }), gate(dir)).auth?.kind, peer).toBe("loopback");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("an IPC listener (openmausbot serve --tunnel) is remote by construction", () => {
  // SAFETY: only headers, method and the socket peer are read; a unix-socket peer has no address
  const overSocket = (headers: Record<string, string>) => ({ headers, method: "GET", socket: {} }) as unknown as IncomingMessage;

  it("counts as proxied whatever the headers say; a bare mock without a socket does not", () => {
    expect(ipcPeer(overSocket({ host: "127.0.0.1:8799" }))).toBe(true);
    expect(isProxied(overSocket({ host: "localhost" }))).toBe(true);
    expect(ipcPeer(request({ host: "127.0.0.1:8799" }))).toBe(false);
    expect(isProxied(request({ host: "127.0.0.1:8799" }))).toBe(false);
  });

  it("attributes pairing attempts to the address the tunnel forwarded", () => {
    expect(requestSource(overSocket({ "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(requestSource(overSocket({}))).toBe("unknown");
  });

  it("never grants loopback trust over the socket, even with a loopback Host and no forwarded headers; a session works", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-auth-ipc-"));
    try {
      const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
      const gate = { sessions, cookieName: "omb_session_test", streamPath: "/api/events", url: new URL("/api/bots", "http://x") };
      const denied = resolveRequestAuth(overSocket({ host: "127.0.0.1:8799" }), gate);
      expect(denied.auth).toBeNull();
      expect(denied.status).toBe(403);
      expect(denied.error).toMatch(/through a proxy/);
      const { code } = sessions.openPairing({ scopes: ["admin", "client"] });
      const paired = sessions.exchange({ code, label: "phone", source: "203.0.113.9" });
      if (!paired.ok) throw new Error(paired.error);
      const admitted = resolveRequestAuth(overSocket({ host: "c-1.openmausbot.com", authorization: `Bearer ${paired.token}` }), gate);
      expect(admitted.auth?.kind).toBe("session");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("loopback trust: owner on one person's machine, service on a shared workspace", () => {
  let dir: string;
  let sessions: SessionRegistry;
  const cookieName = "omb_session_8799_env";
  const local = { host: "127.0.0.1:8799" };
  const check = (method: string, path: string, options: { trust?: "owner" | "service"; headers?: Record<string, string>; desktopToken?: string; relayToken?: string; relayHeader?: string } = {}) => {
    const headers: Record<string, string> = { ...local, ...options.headers };
    if (options.relayHeader !== undefined) headers["x-openmausbot-relay-token"] = options.relayHeader;
    return resolveRequestAuth(request(headers, method), {
      sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x"),
      ...(options.trust ? { loopbackTrust: options.trust } : {}),
      ...(options.desktopToken !== undefined ? { loopbackMutationToken: options.desktopToken } : {}),
      ...(options.relayToken !== undefined ? { slackRelayToken: options.relayToken } : {}),
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-auth-trust-"));
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Every call the deployed cloud Slack worker makes (openmaus-cloud server/slack-worker.ts, every released version): none may break.
  const SERVICE_CALLS: Array<[string, string]> = [
    ["GET", "/api/health"],
    ["GET", "/api/bots?messages=0"],
    ["GET", "/api/threads/thread-1/messages?limit=0"],
    ["GET", "/api/threads/thread-1/messages?limit=200&before=m-1"],
    ["GET", "/api/attachments/0b3c9f2e-1a2b-4c5d-8e9f-0a1b2c3d4e5f.png"],
    ["POST", "/api/bots/bot-1/tasks"],
    ["POST", "/api/bots/bot-1/messages/guarded"],
    ["GET", "/api/bots/bot-1/requests/job_0123456789abcdef?threadId=thread-1"],
    ["POST", "/api/bots/bot-1/requests/job_0123456789abcdef/interrupt"],
    ["DELETE", "/api/bots/bot-1/queue/queue-1"],
    ["POST", "/api/threads/thread-1/respond"],
    ["GET", "/api/auth/session"],
    ["POST", "/api/internal/coordinate-bots"],
    ["GET", "/api/internal/agents"],
    ["POST", "/api/internal/hook"],
    ["POST", "/api/testing/internal-capability"],
  ];
  const ADMIN_CALLS: Array<[string, string]> = [
    ["PUT", "/api/config"], ["PATCH", "/api/config"], ["GET", "/api/config"],
    ["POST", "/api/webhooks"], ["GET", "/api/webhooks"],
    ["GET", "/api/auth/sessions"], ["DELETE", "/api/auth/sessions/sess-admin"], ["POST", "/api/auth/pairing"],
    ["POST", "/api/bots"], ["PATCH", "/api/bots/bot-1"], ["DELETE", "/api/bots/bot-1"],
    ["POST", "/api/instances"], ["GET", "/api/instances"], ["POST", "/api/mcp-servers"],
    ["POST", "/api/keys/test"], ["GET", "/api/usage"], ["GET", "/api/decisions"], ["GET", "/api/decisions.csv"],
    ["POST", "/api/fleet/workspaces"], ["POST", "/api/settings/custom-domain"], ["POST", "/api/workspace-backup/export"],
    ["POST", "/api/bots/bot-1/messages"], ["POST", "/api/bots/bot-1/respond"], ["POST", "/api/bots/bot-1/always-allow"],
    ["POST", "/api/threads/thread-1/undo"], ["POST", "/api/groups/room-1/messages"], ["POST", "/api/routines"], ["GET", "/api/events"],
  ];

  it("keeps the owner exactly as before when no trust is given or trust is owner", () => {
    for (const trust of [undefined, "owner"] as const) {
      for (const [method, path] of [...SERVICE_CALLS, ...ADMIN_CALLS]) {
        expect(check(method, path, { trust }).auth, `${method} ${path}`).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
      }
    }
  });

  it("lets a service reach only its routes, as a client without admin", () => {
    for (const [method, path] of SERVICE_CALLS) {
      expect(check(method, path, { trust: "service" }).auth, `${method} ${path}`).toEqual({ kind: "loopback", scopes: ["client"], trust: "service" });
    }
    for (const [method, path] of ADMIN_CALLS) {
      const denied = check(method, path, { trust: "service" });
      expect(denied.auth, `${method} ${path}`).toBeNull();
      expect(denied.status).toBe(403);
      expect(denied.error).toMatch(/shared server.*sign in/);
    }
  });

  it("lets a local check count the engines that can start a bot, as update.sh does, but no caller through a proxy", () => {
    expect(check("GET", "/api/health/engines", { trust: "service" }).auth).toEqual({ kind: "loopback", scopes: ["client"], trust: "service" });
    expect(check("POST", "/api/health/engines", { trust: "service" }).auth).toBeNull();
    expect(check("GET", "/api/health/engines", { trust: "service", headers: { "x-forwarded-for": "203.0.113.9" } }).auth).toBeNull();
  });

  it("passes the MausBot connector's licence-state read on a service-trust server to its route, which checks the digest, and nothing else", () => {
    const proof = "ab".repeat(32);
    const headers = { "x-openmausbot-licence-proof": proof };
    expect(check("GET", "/api/license", { trust: "service", headers }).auth).toEqual({ kind: "loopback", scopes: ["client"], trust: "service" });
    expect(check("GET", "/api/license", { trust: "service" }).auth).toBeNull();
    expect(check("GET", "/api/license", { trust: "service", headers: { "x-openmausbot-licence-proof": "omb1.the.licence" } }).auth).toBeNull();
    expect(check("POST", "/api/license", { trust: "service", headers }).auth).toBeNull();
    expect(check("PUT", "/api/config", { trust: "service", headers }).auth).toBeNull();
    expect(check("GET", "/api/license", { trust: "service", headers: { ...headers, "x-forwarded-for": "203.0.113.9" } }).auth).toBeNull();
    for (const path of ["/api/config", "/api/license/x", "/api/licensex", "/api/license/", "/api/auth/pairing"]) {
      expect(check("GET", path, { trust: "service", headers }).auth, path).toBeNull();
    }
  });

  it("still admits a real session with its own scopes on a service-trust server", () => {
    const admin = sessions.issue({ label: "Laptop", scopes: ["admin", "client"] });
    const member = sessions.issue({ label: "Phone", scopes: ["client"] });
    expect(check("PUT", "/api/config", { trust: "service", headers: { authorization: `Bearer ${admin.token}` } }).auth?.kind).toBe("session");
    expect(check("POST", "/api/bots/bot-1/messages", { trust: "service", headers: { authorization: `Bearer ${member.token}` } }).auth?.kind).toBe("session");
    expect(check("PUT", "/api/config", { trust: "service", headers: { authorization: `Bearer ${member.token}` } }).status).toBe(403);
    // PATCH too: a member cannot flip owner switches such as "Open sites on this server" (browserEngine.egress).
    expect(check("PATCH", "/api/config", { trust: "service", headers: { authorization: `Bearer ${member.token}` } }).status).toBe(403);
    expect(check("PATCH", "/api/config", { trust: "service", headers: { authorization: `Bearer ${admin.token}` } }).auth?.kind).toBe("session");
  });

  it("ignores service trust while the desktop capability is in force", () => {
    expect(check("PUT", "/api/config", { trust: "service", desktopToken: "owner-token", headers: { "x-openmausbot-desktop-owner": "owner-token" } }).auth)
      .toEqual({ kind: "loopback", scopes: ["admin", "client"], desktopMain: true, desktopViewer: true });
  });

  it("marks the desktop app's own main process apart from its pages, a paired phone and any other program here", () => {
    const desktop = { desktopToken: "owner-token" };
    const main = check("PUT", "/api/cloud-send/kind", { ...desktop, headers: { "x-openmausbot-desktop-owner": "owner-token", "sec-fetch-mode": "cors" } }).auth;
    expect(main).toEqual({ kind: "loopback", scopes: ["admin", "client"], desktopMain: true, desktopViewer: true });
    const page = check("PUT", "/api/cloud-send/kind", { ...desktop, headers: { "x-openmausbot-desktop-owner": "owner-token", origin: "http://127.0.0.1:8799", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" } }).auth;
    expect(page).toEqual({ kind: "loopback", scopes: ["admin", "client"], desktopViewer: true });
    expect(check("GET", "/api/cloud-send", desktop).auth, "a program here without the capability").toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    expect(check("PUT", "/api/cloud-send/kind", desktop).auth, "and it may not write").toBeNull();
    expect(check("GET", "/api/cloud-send", { headers: { "x-openmausbot-desktop-owner": "owner-token" } }).auth, "no desktop on this server").toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    const place = { desktopManaged: true, managed: false };
    expect(desktopMainMover(main!, place)).toBe(true);
    expect([desktopMainMover(page!, place), desktopMainMover(main!, { desktopManaged: false, managed: false }), desktopMainMover(main!, { desktopManaged: true, managed: true })]).toEqual([false, false, false]);
    expect(desktopMainMover({ ...main!, companionDevice: "phone-1" } as never, place), "a paired phone never is").toBe(false);
    expect(desktopMainMover({ kind: "loopback", scopes: ["client"], trust: "service", desktopMain: true } as never, place), "nor a shared workspace's program").toBe(false);
  });

  it("defaults to service on a hosted workspace, owner elsewhere, and lets the operator choose", () => {
    const pick = (env: NodeJS.ProcessEnv, flags: { desktopManaged?: boolean; hostedWorkspace?: boolean } = {}) =>
      resolveLoopbackTrust({ env, desktopManaged: false, hostedWorkspace: false, ...flags });
    expect(pick({})).toEqual({ trust: "owner", reason: "self-hosted default", localBrowsers: false });
    expect(pick({}, { hostedWorkspace: true })).toEqual({ trust: "service", reason: "hosted workspace", localBrowsers: false });
    expect(pick({ OMB_LOOPBACK_TRUST: "service" })).toEqual({ trust: "service", reason: "OMB_LOOPBACK_TRUST", localBrowsers: false });
    expect(pick({ OMB_LOOPBACK_TRUST: " Service " }).trust).toBe("service");
    const forced = pick({ OMB_LOOPBACK_TRUST: "owner" }, { hostedWorkspace: true });
    expect(forced.trust).toBe("owner");
    expect(forced.warning).toMatch(/shared workspace/);
    const typo = pick({ OMB_LOOPBACK_TRUST: "own3r\n" });
    expect(typo.trust).toBe("service");
    expect(typo.warning).toMatch(/not owner or service/);
    expect(typo.warning).not.toContain("\n");
    expect(pick({ OMB_LOOPBACK_TRUST: "" }).trust).toBe("owner");
    const desktop = pick({ OMB_LOOPBACK_TRUST: "service" }, { desktopManaged: true, hostedWorkspace: true });
    expect(desktop.trust).toBe("owner");
    expect(desktop.warning).toMatch(/ignored in the desktop app/);
  });

  it("is always service on an OMB Cloud home, where a local request is only ever a process on the machine", () => {
    const pick = (env: NodeJS.ProcessEnv) => resolveLoopbackTrust({ env, desktopManaged: false, hostedWorkspace: false, cloudHome: true });
    expect(pick({})).toEqual({ trust: "service", reason: "MausBot Cloud home", localBrowsers: false });
    expect(pick({ OMB_LOOPBACK_TRUST: "service" })).toEqual({ trust: "service", reason: "MausBot Cloud home", localBrowsers: false });
    const forced = pick({ OMB_LOOPBACK_TRUST: "owner" });
    expect(forced.trust).toBe("service");
    expect(forced.warning).toMatch(/ignored on a MausBot Cloud home/);
  });

  it("lets only the CLI that started the server, holding its secret, mint a pairing code under service trust", () => {
    const secret = "c".repeat(43);
    const as = (method: string, path: string, header?: string, token: string | null = secret) =>
      resolveRequestAuth(request({ ...local, ...(header ? { "x-openmausbot-cli-owner": header } : {}) }, method), {
        sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x"), loopbackTrust: "service", cliOwnerToken: token ?? undefined,
      });
    expect(as("POST", "/api/auth/pairing", secret).auth).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
    expect(as("GET", "/api/auth/pairing", secret).auth?.kind).toBe("loopback");
    for (const [method, path] of [["PUT", "/api/config"], ["GET", "/api/auth/sessions"], ["DELETE", "/api/auth/pairing"], ["POST", "/api/bots"]] as const) {
      expect(as(method, path, secret).auth, `${method} ${path}`).toBeNull();
    }
    expect(as("POST", "/api/auth/pairing").auth).toBeNull();
    expect(as("POST", "/api/auth/pairing", "d".repeat(43)).auth).toBeNull();
    expect(as("POST", "/api/auth/pairing", "", null).auth).toBeNull();
    expect(as("POST", "/api/auth/pairing", secret, null).auth).toBeNull();
  });

  // The five Slack worker mutation routes a relay token protects under service trust.
  const RELAY_ROUTES: Array<[string, string]> = [
    ["POST", "/api/bots/bot-1/tasks"],
    ["POST", "/api/bots/bot-1/messages/guarded"],
    ["POST", "/api/bots/bot-1/requests/job_0123456789abcdef/interrupt"],
    ["DELETE", "/api/bots/bot-1/queue/queue-1"],
    ["POST", "/api/threads/thread-1/respond"],
  ];
  const relaySecret = "r".repeat(43);

  it("with a relay token configured under service trust, a matching header admits the worker on each relay route", () => {
    for (const [method, path] of RELAY_ROUTES) {
      expect(check(method, path, { trust: "service", relayToken: relaySecret, relayHeader: relaySecret }).auth, `${method} ${path}`)
        .toEqual({ kind: "loopback", scopes: ["client"], trust: "service" });
    }
  });

  it("with a relay token configured under service trust, a missing or wrong header is refused on each relay route", () => {
    for (const [method, path] of RELAY_ROUTES) {
      const missing = check(method, path, { trust: "service", relayToken: relaySecret });
      expect(missing.auth, `${method} ${path} missing`).toBeNull();
      expect(missing.status, `${method} ${path} missing`).toBe(403);
      const sameLength = "s".repeat(43);
      const wrong = check(method, path, { trust: "service", relayToken: relaySecret, relayHeader: sameLength });
      expect(wrong.auth, `${method} ${path} wrong`).toBeNull();
      expect(wrong.status, `${method} ${path} wrong`).toBe(403);
      const short = check(method, path, { trust: "service", relayToken: relaySecret, relayHeader: "short" });
      expect(short.auth, `${method} ${path} short`).toBeNull();
      expect(short.status, `${method} ${path} short`).toBe(403);
      expect(short.errorKey, `${method} ${path} short`).toBe("serverError.auth.slackRelayTokenRequired");
    }
  });

  it("with no relay token configured, service trust keeps admitting the worker's routes exactly as before", () => {
    for (const [method, path] of RELAY_ROUTES) {
      expect(check(method, path, { trust: "service" }).auth, `${method} ${path}`).toEqual({ kind: "loopback", scopes: ["client"], trust: "service" });
    }
  });

  it("a relay token does not lock out the read-only service routes or the internal capability routes", () => {
    for (const [method, path] of [
      ["GET", "/api/health"],
      ["GET", "/api/bots"],
      ["GET", "/api/bots/bot-1/requests/job_0123456789abcdef"],
      ["GET", "/api/threads/thread-1/messages"],
      ["GET", "/api/attachments/0b3c9f2e-1a2b-4c5d-8e9f-0a1b2c3d4e5f.png"],
      ["POST", "/api/internal/coordinate-bots"],
      ["GET", "/api/internal/agents"],
      ["POST", "/api/testing/internal-capability"],
    ] as const) {
      expect(check(method, path, { trust: "service", relayToken: relaySecret }).auth, `${method} ${path} no header`)
        .toEqual({ kind: "loopback", scopes: ["client"], trust: "service" });
    }
  });

  it("owner trust is unaffected by a configured relay token", () => {
    for (const trust of [undefined, "owner"] as const) {
      for (const [method, path] of RELAY_ROUTES) {
        expect(check(method, path, { trust, relayToken: relaySecret }).auth, `${method} ${path}`).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
      }
    }
  });

  it("a paired session still reaches a relay route without the relay header", () => {
    const admin = sessions.issue({ label: "Laptop", scopes: ["admin", "client"] });
    for (const [method, path] of RELAY_ROUTES) {
      expect(check(method, path, { trust: "service", relayToken: relaySecret, headers: { authorization: `Bearer ${admin.token}` } }).auth?.kind, `${method} ${path}`)
        .toBe("session");
    }
  });
});

describe("a browser on this machine is not the owner", () => {
  let dir: string;
  let sessions: SessionRegistry;
  const cookieName = "omb_session_8799_env";
  // What Chrome sends: Sec-Fetch-* on every request to a loopback address, Origin on every WebSocket handshake.
  const page = { host: "127.0.0.1:8799", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" };
  const navigation = { host: "127.0.0.1:8799", "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1" };
  const socket = { host: "127.0.0.1:8799", origin: "http://localhost:3000", upgrade: "websocket", connection: "Upgrade" };
  const ownUi = { host: "127.0.0.1:8799", origin: "http://127.0.0.1:8799", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
  const check = (headers: Record<string, string>, path = "/api/bots", method = "GET", options: { desktopToken?: string; trust?: "owner" | "service"; localBrowsers?: boolean } = {}) =>
    resolveRequestAuth(request(headers, method), {
      sessions, cookieName, streamPath: "/api/events", url: new URL(path, "http://x"),
      ...(options.desktopToken !== undefined ? { loopbackMutationToken: options.desktopToken, companionMutationToken: "relay-secret" } : {}),
      ...(options.trust ? { loopbackTrust: options.trust } : {}),
      ...(options.localBrowsers ? { trustLocalBrowser: true } : {}),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-auth-browser-"));
    sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("tells a browser request from a command-line one", () => {
    for (const headers of [page, navigation, socket, ownUi, { host: "localhost", "sec-fetch-dest": "image" }]) expect(fromBrowser(request(headers)), JSON.stringify(headers)).toBe(true);
    const programs: Record<string, string>[] = [
      { host: "127.0.0.1:8799" }, { host: "127.0.0.1:8799", origin: "http://127.0.0.1:8799" }, { host: "127.0.0.1:8799", upgrade: "websocket" },
      { host: "127.0.0.1:8799", "x-openmausbot-cli": "1" },
      // Node's fetch.
      { host: "127.0.0.1:8799", "sec-fetch-mode": "cors", "accept-language": "*", "user-agent": "node" },
    ];
    for (const headers of programs) {
      expect(fromBrowser(request(headers)), JSON.stringify(headers)).toBe(false);
    }
  });

  it("refuses a self-hosted server's browser on loopback, reads included, and says how to sign in", () => {
    for (const headers of [page, navigation, socket, ownUi]) {
      for (const [method, path] of [["GET", "/api/bots"], ["GET", "/api/config"], ["GET", "/api/auth/session"], ["POST", "/api/auth/pairing"], ["GET", "/api/desktop-viewer/local/shared/websockify"]]) {
        const refused = check(headers, path, method);
        expect(refused.auth, `${method} ${path}`).toBeNull();
        expect(refused.status).toBe(401);
        expect(refused.error).toBe(BROWSER_SIGN_IN);
        expect(refused.errorKey).toBe("serverError.auth.browserNotSignedIn");
      }
    }
    expect(check({ host: "127.0.0.1:8799" }).auth).toEqual({ kind: "loopback", scopes: ["admin", "client"] });
  });

  it("refuses it under service trust too, where it would otherwise get the service routes", () => {
    expect(check(page, "/api/health", "GET", { trust: "service" }).auth).toBeNull();
    expect(check({ host: "127.0.0.1:8799" }, "/api/health", "GET", { trust: "service" }).auth?.kind).toBe("loopback");
  });

  it("lets the desktop app's own window in with its owner header, on http and WebSocket alike", () => {
    const desktop = { desktopToken: "owner-token-123" };
    const owner = { "x-openmausbot-desktop-owner": "owner-token-123" };
    expect(check({ ...ownUi, ...owner }, "/api/bots", "GET", desktop).auth?.kind).toBe("loopback");
    expect(check({ ...ownUi, ...owner }, "/api/bots/bot-1", "PATCH", desktop).auth?.kind).toBe("loopback");
    expect(check({ ...socket, origin: "http://127.0.0.1:8799", ...owner }, "/api/desktop-viewer/local/shared/websockify", "GET", desktop).auth?.kind).toBe("loopback");
    for (const headers of [ownUi, page, socket, { ...ownUi, "x-openmausbot-desktop-owner": "owner-token-999" }]) {
      expect(check(headers, "/api/bots", "GET", desktop).status, JSON.stringify(headers)).toBe(401);
    }
    // Before the desktop app has sent its capability, nothing a browser sends matches.
    expect(check({ ...ownUi, "x-openmausbot-desktop-owner": "" }, "/api/bots", "GET", { desktopToken: "" }).auth).toBeNull();
    // The app's main process and the companion send no Sec-Fetch-*.
    expect(check({ host: "127.0.0.1:8799" }, "/api/bots", "GET", desktop).auth?.kind).toBe("loopback");
    const relay = { host: "127.0.0.1:8799", "x-openmausbot-companion": "1", "x-openmausbot-companion-device": "phone-1", "x-openmausbot-companion-auth": "relay-secret" };
    expect(check(relay, "/api/bots/b/messages", "POST", desktop).auth?.kind).toBe("loopback");
  });

  it("does not lend the owner header to another page in the desktop window's session", () => {
    const desktop = { desktopToken: "owner-token-123" };
    const owner = { "x-openmausbot-desktop-owner": "owner-token-123" };
    const savedServer = { host: "127.0.0.1:8799", origin: "http://localhost:8080", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "empty" };
    const otherPort = { ...savedServer, origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-site" };
    const { origin: _origin, ...imageTag } = { ...savedServer, "sec-fetch-dest": "image" };
    for (const headers of [savedServer, otherPort, imageTag, { ...socket, ...owner }]) {
      for (const [method, path] of [["POST", "/api/routines"], ["PATCH", "/api/bots/bot-1"], ["PUT", "/api/config"], ["GET", "/api/bots"]]) {
        const refused = check({ ...headers, ...owner }, path, method, desktop);
        expect(refused.auth, `${method} ${path} ${JSON.stringify(headers)}`).toBeNull();
        expect(refused.status).toBe(401);
      }
    }
    expect(check({ ...navigation, ...owner }, "/api/bots", "GET", desktop).auth?.kind).toBe("loopback");
    expect(check({ ...ownUi, ...owner }, "/api/config", "PUT", desktop).auth?.kind).toBe("loopback");
  });

  it("still admits a browser that signed in", () => {
    const { code } = sessions.openPairing({ scopes: ["admin", "client"] });
    const paired = sessions.exchange({ code, label: "This browser", source: "127.0.0.1" });
    if (!paired.ok) throw new Error(paired.error);
    const signedIn = check({ ...ownUi, cookie: `${cookieName}=${paired.token}` });
    expect(signedIn.auth?.kind).toBe("session");
  });

  it("trusts local browsers only on a development server that asked for it", () => {
    expect(check(page, "/api/bots", "GET", { localBrowsers: true }).auth).toEqual({ kind: "loopback", scopes: ["admin", "client"], desktopViewer: true });
    // The desktop owner header is still required for desktop mutations.
    expect(check(page, "/api/bots/bot-1", "PATCH", { localBrowsers: true, desktopToken: "owner-token-123" }).status).toBe(403);
    const pick = (env: NodeJS.ProcessEnv, flags: { fromSource?: boolean; desktopManaged?: boolean; hostedWorkspace?: boolean } = {}) =>
      resolveLoopbackTrust({ env, desktopManaged: false, hostedWorkspace: false, ...flags });
    const dev = { OMB_DEV_TRUST_LOCAL_BROWSER: "1" };
    expect(pick(dev, { fromSource: true })).toMatchObject({ trust: "owner", localBrowsers: true, warning: expect.stringMatching(/development only/) });
    expect(pick(dev, { fromSource: false })).toMatchObject({ localBrowsers: false, warning: expect.stringMatching(/ignored/) });
    expect(pick(dev, { fromSource: true, desktopManaged: true })).toMatchObject({ localBrowsers: false, warning: expect.stringMatching(/ignored/) });
    expect(pick(dev, { fromSource: true, hostedWorkspace: true })).toMatchObject({ trust: "service", localBrowsers: false });
    expect(pick({ ...dev, OMB_LOOPBACK_TRUST: "service" }, { fromSource: true }).localBrowsers).toBe(false);
    expect(pick({ OMB_DEV_TRUST_LOCAL_BROWSER: "true" }, { fromSource: true })).toEqual({ trust: "owner", reason: "self-hosted default", localBrowsers: false });
    expect(resolveLoopbackTrust({ env: dev, desktopManaged: false, hostedWorkspace: false, cloudHome: true, fromSource: true }).localBrowsers).toBe(false);
  });

  it("counts as signed in, for the public descriptor, only what the gate lets in signed in", () => {
    const opts = (extra: object = {}) => ({ sessions, cookieName, loopbackMutationToken: "owner-token", companionMutationToken: "relay-secret", ...extra });
    const signedIn = (headers: Record<string, string>, extra?: object) => hasAuthenticatedRequest(request(headers), opts(extra));
    const remote = { host: "maus.example.test", "x-forwarded-for": "203.0.113.5" };
    const { code } = sessions.openPairing({ scopes: ["client"] });
    const paired = sessions.exchange({ code, label: "CLI check", source: "127.0.0.1" });
    if (!paired.ok) throw new Error(paired.error);

    expect(signedIn(remote)).toBe(false);
    expect(signedIn({ host: "localhost", authorization: "Bearer omp_installation" })).toBe(false);
    expect(signedIn({ host: "localhost", authorization: "Bearer oms_session" })).toBe(false);
    expect(signedIn({ ...remote, authorization: `Bearer ${paired.token}` })).toBe(true);
    expect(signedIn({ ...remote, authorization: "Bearer omb_sess_not-a-session" })).toBe(false);
    expect(signedIn({ host: "maus.example.test", cookie: `${cookieName}=${paired.token}` })).toBe(true);
    expect(signedIn({ host: "maus.example.test", origin: "https://evil.example", cookie: `${cookieName}=${paired.token}` })).toBe(false);
    // This machine: a program, the desktop app's own page, but no other browser page and no LAN or proxied caller.
    expect(signedIn({ host: "127.0.0.1:8799" })).toBe(true);
    expect(signedIn({ ...ownUi, "x-openmausbot-desktop-owner": "owner-token" })).toBe(true);
    expect(signedIn(page)).toBe(false);
    expect(signedIn(ownUi)).toBe(false);
    expect(signedIn({ host: "127.0.0.1:8799", "x-forwarded-for": "203.0.113.5" })).toBe(false);
    // Through the companion: a paired phone (its token) is in; one not paired (no token) is not.
    expect(signedIn({ host: "127.0.0.1:8799", "x-openmausbot-companion": "1" })).toBe(false);
    expect(signedIn({ host: "127.0.0.1:8799", "x-openmausbot-companion": "1", "x-openmausbot-companion-device": "phone-1", "x-openmausbot-companion-auth": "relay-secret" })).toBe(true);
    expect(signedIn({ host: "127.0.0.1:8799", "x-openmausbot-companion": "1", "x-openmausbot-companion-auth": "wrong" })).toBe(false);
  });
});
