import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushAdminActivity } from "./admin-activity.ts";
import { main } from "./cli.ts";
import { launchEntraServerFixture, type EntraServerFixture } from "./testing/entra-server-fixture.ts";
import { TEST_ADMIN_OID, TEST_ISSUER, TEST_TENANT } from "./testing/entra-test-fixtures.ts";

let fixture: EntraServerFixture | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  if (fixture) await fixture.close();
  fixture = null;
  delete process.env.OMB_ENTRA_OIDC_ISSUER;
  delete process.env.OMB_ENTRA_OIDC_TENANT_ID;
  delete process.env.OMB_PUBLIC_URL;
});

describe("owner recovery through the real server/index pair route", () => {
  it("counts each wrong code once, audits bearer and durable replays, and redeems once", async () => {
    fixture = await launchEntraServerFixture();
    const current = fixture;
    process.env.OMB_ENTRA_OIDC_ISSUER = TEST_ISSUER;
    process.env.OMB_ENTRA_OIDC_TENANT_ID = TEST_TENANT;
    process.env.OMB_PUBLIC_URL = "https://app.example.com";
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation(line => { lines.push(String(line)); });
    expect(await main(["recovery", "owner", "--data-dir", current.dataDir, "--object-id", TEST_ADMIN_OID, "--email", "owner@example.com"])).toBe(0);
    const url = lines.join("\n").match(/https:\/\/app\.example\.com\/pair#code=[A-Z0-9-]+/)?.[0];
    expect(url).toBeDefined();
    const code = new URL(url!).hash.slice("#code=".length);
    await current.start();
    const pair = async (presented: string, browser = true, source = "192.0.2.1") => fetch(`${current.url}/api/auth/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": source },
      body: JSON.stringify({ code: presented, browser, cookie: browser, label: "Recovery browser" }),
    });
    expect((await pair(code, false, "192.0.2.2")).status).toBe(401);
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await pair("AAAA-AAAA-AAAA")).status).toBe(401);
    expect((await pair(code)).status).toBe(429);
    await flushAdminActivity(current.dataDir);
    const month = new Date().toISOString().slice(0, 7);
    const auditFile = join(current.dataDir, "admin-activity", `${month}.ndjson`);
    const auditRows = () => readFileSync(auditFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    await expect.poll(() => auditRows().filter(row => row.after?.outcome === "wrong_code").length).toBe(5);
    const wrongAudit = auditRows();
    expect(wrongAudit.filter(row => row.after?.outcome === "non_browser")).toHaveLength(1);

    await current.restart();
    const redeemed = await pair(code);
    expect(redeemed.status).toBe(200);
    expect(redeemed.headers.get("set-cookie")).toMatch(/Max-Age=28(799|800)/);
    expect(await redeemed.json()).toMatchObject({ session: { email: "owner@example.com", scopes: ["admin", "client"] } });
    expect(existsSync(join(current.dataDir, "owner-recovery.json"))).toBe(false);
    expect(readFileSync(join(current.dataDir, "owner-recovery-history.json"), "utf8")).not.toContain(code);

    await current.restart();
    expect((await pair(code)).status).toBe(401);
    expect((await pair(code, false)).status).toBe(401);
    await flushAdminActivity(current.dataDir);
    await expect.poll(() => auditRows().filter(row => row.after?.outcome === "replay").length).toBeGreaterThanOrEqual(1);
    await expect.poll(() => auditRows().filter(row => row.after?.outcome === "non_browser_replay").length).toBe(1);
    const audit = auditRows();
    expect(audit.filter(row => row.after?.outcome === "success")).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(code);
  }, 120_000);
});
