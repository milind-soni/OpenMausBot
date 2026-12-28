import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createTeamPeople } from "../team-people.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createDirectRoutes } from "./direct-messages.ts";

it("rejects an upload if its session was revoked while the body arrived, even after rejoining", async () => {
  const dir = mkdtempSync(join(tmpdir(), "direct-rejoin-"));
  try {
    const people = createTeamPeople(dir);
    const email = "ada@acme.test", peer = "ben@acme.test";
    people.seen(email, "member");
    people.seen(peer, "member");
    const changed = vi.fn();
    let active = "first";
    const route = createDirectRoutes(dir, people, changed, id => id === active);
    const path = "/api/team/direct";
    const statuses: number[] = [];
    await route({
      req: {} as IncomingMessage, res: { setHeader: vi.fn() } as unknown as ServerResponse,
      url: new URL("http://localhost" + path), path, method: "POST",
      auth: { kind: "session", via: "bearer", scopes: ["client"], session: {
        id: active, tokenHash: "0".repeat(64), label: "Phone", scopes: ["client"], createdAt: 1, lastSeenAt: 1, expiresAt: 9_000,
        email, teamRole: "member", membershipAuthority: "team",
      } },
      json: (_res, status) => { statuses.push(status); },
      readBody: async () => {
        people.left(email);
        active = "second";
        people.seen(email, "member");
        return { peer, text: "", nonce: randomUUID(), attachment: { name: "plan.pdf", base64: "YQ==" } };
      },
    });
    expect(statuses).toEqual([403]);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    await removeTempDir(dir);
  }
});
