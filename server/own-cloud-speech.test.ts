import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createOwnCloudSpeech } from "./own-cloud-speech.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRecord } from "./sessions.ts";

const here = { personalCloud: true, hostedWorkspace: false, desktopManaged: false };
const owner: SessionRecord = { id: "owner", tokenHash: "a".repeat(64), label: "OpenMausBot app", scopes: ["admin", "client"], createdAt: 1, lastSeenAt: 1, expiresAt: 2 };
const page = { headers: { host: "cloud.example", "x-forwarded-proto": "https", origin: "https://cloud.example" } } as unknown as IncomingMessage;

function asked(place: Partial<typeof here> = {}, session: Partial<SessionRecord> = {}, auth: object = {}, req = page) {
  const record: SessionRecord = { ...owner, ...session };
  const sessions = new Map([[record.id, record]]);
  const speech = createOwnCloudSpeech({ ...here, ...place, record: (id) => sessions.get(id) ?? null });
  const caller = { kind: "session", via: "cookie", session: record, scopes: record.scopes, ...auth } as RequestAuth;
  return { owns: speech.owns(caller), admitted: speech.admit(caller, req), sessions };
}

describe("speaking on a personal My Cloud with no emailed approval", () => {
  it("is for its owner's own full session, in the Mac app or a browser, one from before sessions were marked included", () => {
    for (const session of [{}, { cookieOnly: true as const, owner: "ada@example.test" }, { audience: "own" as const }, { deviceKind: "laptop" as const }]) {
      const { owns, admitted } = asked({}, session);
      expect([owns, admitted?.()]).toEqual([true, true]);
    }
  });

  it.each([
    ["a self-hosted server or Team Cloud", { personalCloud: false }],
    ["a hosted workspace", { personalCloud: true, hostedWorkspace: true }],
    ["this computer", { personalCloud: true, desktopManaged: true }],
  ])("is never for %s", (_name, place) => {
    const { owns, admitted } = asked(place);
    expect([owns, admitted]).toEqual([false, undefined]);
  });

  it.each<[string, Partial<SessionRecord>]>([
    ["a guest", { audience: "guest" }],
    ["a chat-only session", { scopes: ["client"] }],
    ["a session without chat", { scopes: ["admin"] }],
    ["a terminal or operator whose token arrives as a cookie", { bearer: true }],
    ["a script's token", { token: true }],
    ["a sign-in for a few minutes", { fixedTerm: true }],
    ["a copy of MausBot", { installation: "copy" }],
    ["a bot moving in", { moveIn: "bot" }],
    ["a teammate", { teamRole: "member" }],
    ["a team's owner", { teamRole: "owner", membershipAuthority: "team" }],
    ["a portal member", { membershipAuthority: "portal" }],
    ["someone who signed in by email", { email: "pat@example.test" }],
    ["an account of its own", { userId: "someone" }],
  ])("is never for %s", (_name, session) => {
    const { owns, admitted } = asked({}, session);
    expect([owns, admitted]).toEqual([false, undefined]);
  });

  it.each<[string, object]>([
    ["a bearer", { via: "bearer" }],
    ["a ticket", { via: "ticket" }],
    ["a browser link", { installation: "copy" }],
    ["a paired phone", { speechDevice: "phone" }],
    ["this computer's own request", { kind: "loopback" }],
  ])("is never for %s", (_name, auth) => {
    const { owns, admitted } = asked({}, {}, auth);
    expect([owns, admitted]).toEqual([false, undefined]);
  });

  it("takes a line only from this server's own page", () => {
    for (const headers of [{ ...page.headers, origin: "https://elsewhere.example" }, { host: "cloud.example", "sec-fetch-site": "cross-site" }, { host: "cloud.example" }]) {
      expect(asked({}, {}, {}, { headers } as unknown as IncomingMessage).admitted).toBeUndefined();
    }
  });

  it("stops at once when the session ends, even for a line already on its way", () => {
    const { admitted, sessions } = asked();
    expect(admitted?.()).toBe(true);
    sessions.delete("owner");
    expect(admitted?.()).toBe(false);
    const { admitted: gone } = asked({}, { id: "other" }, { session: owner });
    expect(gone).toBeUndefined();
  });
});
