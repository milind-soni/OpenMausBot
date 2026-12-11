import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli.ts";
import { readEntraRoster } from "./entra-oidc-config.ts";
import { redeemOwnerRecovery } from "./owner-recovery.ts";
import { SessionRegistry } from "./sessions.ts";
import { rosterFixture, TEST_ADMIN_OID } from "./testing/entra-test-fixtures.ts";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("owner recovery CLI and existing browser pair redemption", () => {
  it("prints the URL only to the CLI and redeems it once through POST /api/auth/pair", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-recovery-e2e-")); dirs.push(dataDir);
    const usersFile = rosterFixture(dataDir);
    process.env.OMB_ENTRA_OIDC_USERS_FILE = usersFile;
    process.env.OMB_PUBLIC_URL = "https://app.example.com";
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation(line => { lines.push(String(line)); });
    expect(await main(["recovery", "owner", "--data-dir", dataDir, "--object-id", TEST_ADMIN_OID])).toBe(0);
    const url = lines.join("\n").match(/https:\/\/app\.example\.com\/pair#code=[A-Z0-9-]+/)?.[0];
    expect(url).toBeDefined();
    expect(readFileSync(join(dataDir, "owner-recovery.json"), "utf8")).not.toContain(url!.slice("#code=".length));
    const code = new URL(url!).hash.slice("#code=".length);
    const sessions = new SessionRegistry({ file: join(dataDir, "sessions.json"), entraRoster: identity => readEntraRoster(usersFile).byIdentity(identity.issuer, identity.tenantId, identity.objectId) });
    const server = createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/api/auth/pair") { res.statusCode = 404; res.end(); return; }
      let raw = ""; for await (const chunk of req) raw += chunk;
      const input = JSON.parse(raw);
      try {
        const issued = redeemOwnerRecovery({ dataDir, code: input.code, browser: input.browser === true, cookie: input.cookie === true, label: "Browser", source: "127.0.0.1", requestId: "e2e-request", sessions, roster: identity => readEntraRoster(usersFile).byIdentity(identity.issuer, identity.tenantId, identity.objectId) });
        if (!issued) { res.statusCode = 401; res.end(JSON.stringify({ error: "invalid or expired code" })); return; }
        res.setHeader("set-cookie", `session=${issued.token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800`);
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ session: issued.session }));
      } catch { res.statusCode = 429; res.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const redeem = () => fetch(`http://127.0.0.1:${port}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, browser: true, cookie: true }) });
      const first = await redeem();
      expect(first.status).toBe(200);
      expect(first.headers.get("set-cookie")).toContain("Max-Age=28800");
      expect(await first.json()).toMatchObject({ session: { scopes: ["admin", "client"] } });
      expect((await redeem()).status).toBe(401);
      expect(sessions.list()[0]).toMatchObject({ email: "owner@example.com" });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      sessions.close();
      delete process.env.OMB_ENTRA_OIDC_USERS_FILE;
      delete process.env.OMB_PUBLIC_URL;
    }
  });
});
