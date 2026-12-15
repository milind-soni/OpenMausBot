import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import type { SessionRecord } from "../sessions.ts";
import { linkSessionUser } from "./bot-link.ts";
import { PAIR_EXTENSION_PATH, pairExtensionRoute } from "./pair-extension.ts";

const EXTENSION_ID = "a".repeat(32);
const HOST = "omb.example.test";
const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
const body = new URLSearchParams({ challenge, id: EXTENSION_ID, installation: `mbx_${"A".repeat(22)}`, answer: "connect" }).toString();

const owner: SessionRecord = { id: "s1", tokenHash: "0".repeat(64), label: "Chrome", scopes: ["admin", "client"], createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000 };

async function post(session: SessionRecord) {
  const openPairing = vi.fn(() => ({ id: "p1", code: "123456", credential: "cred", expiresAt: Date.now() + 60_000 }));
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    method: "POST",
    headers: { host: HOST, "x-forwarded-proto": "https", origin: `https://${HOST}`, cookie: "omb=t", "content-type": "application/x-www-form-urlencoded" },
  }) as unknown as IncomingMessage;
  const reply = { status: 0, body: "" };
  const res = { writeHead: (status: number) => { reply.status = status; }, end: (text: string) => { reply.body = text; } } as unknown as ServerResponse;
  await pairExtensionRoute({
    sessions: { authenticate: () => session, openPairing } as never, cookieName: "omb", extensionOrigins: () => new Set([`chrome-extension://${EXTENSION_ID}`]),
    refusal: () => null, serverName: () => "Home",
  }, req, res, new URL(`https://${HOST}${PAIR_EXTENSION_PATH}`));
  return { ...reply, openPairing };
}

describe("the one-click page for MausBot", () => {
  it("asks someone not signed in to sign in, without naming the server's host", async () => {
    const query = new URLSearchParams({ challenge, id: EXTENSION_ID, installation: `mbx_${"A".repeat(22)}` });
    const req = { method: "GET", headers: { host: HOST } } as unknown as IncomingMessage;
    const reply = { status: 0, body: "" };
    const res = { writeHead: (status: number) => { reply.status = status; }, end: (text: string) => { reply.body = text; } } as unknown as ServerResponse;
    await pairExtensionRoute({
      sessions: { authenticate: () => null, openPairing: vi.fn() } as never, cookieName: "omb", extensionOrigins: () => new Set([`chrome-extension://${EXTENSION_ID}`]),
      refusal: () => null, serverName: () => "build-box-7", publicName: () => "this server",
    }, req, res, new URL(`https://${HOST}${PAIR_EXTENSION_PATH}?${query}`));
    expect(reply.status).toBe(401);
    expect(reply.body).toContain("Sign in to this server in this browser");
    expect(reply.body).not.toContain("build-box-7");
  });

  it("makes a code for a person signed in in this browser", async () => {
    const sent = await post(owner);
    expect(sent.status).toBe(200);
    expect(sent.body).toContain("#code=cred");
    expect(sent.openPairing).toHaveBeenCalledWith(expect.objectContaining({ scopes: ["admin", "client"], challenge }));
  });

  it("makes no code for a computer's link sign-in, which reaches only the link's routes", async () => {
    const sent = await post({ ...owner, userId: linkSessionUser("computer-1") });
    expect(sent.status).toBe(403);
    expect(sent.openPairing).not.toHaveBeenCalled();
  });

  it("makes no code for a script's token, which never renews", async () => {
    const sent = await post({ ...owner, token: true });
    expect(sent.status).toBe(403);
    expect(sent.openPairing).not.toHaveBeenCalled();
  });

  it("makes no code for a copy of MausBot's own session, which would sign another copy in", async () => {
    const sent = await post({ ...owner, installation: `mbx_${"B".repeat(22)}` });
    expect(sent.status).toBe(403);
    expect(sent.openPairing).not.toHaveBeenCalled();
  });

  it("keeps a guest's code a guest's", async () => {
    const sent = await post({ ...owner, scopes: ["client"], audience: "guest" });
    expect(sent.status).toBe(200);
    expect(sent.openPairing).toHaveBeenCalledWith(expect.objectContaining({ scopes: ["client"], audience: "guest" }));
  });
});
