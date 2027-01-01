import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { brokerHarness } from "./test-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const callTool = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) };

async function fixture() {
  const h = brokerHarness();
  vi.stubGlobal("fetch", h.composio.fetchImpl);
  vi.spyOn(console, "log").mockImplementation(() => {});
  return { h, me: await h.install() };
}

describe("how long a busy connected-apps service asks an app to wait", () => {
  it("is what Composio asks for, and nothing when it asks for nothing", async () => {
    const { h, me } = await fixture();
    h.composio.fail(429, (call) => call.path.endsWith("/mcp"), "Rate limit exceeded", { "retry-after": "17", "x-ratelimit-scope": "org" });
    const busy = await h.call(me, "/v1/mcp", callTool);
    expect([busy.status, busy.headers.get("retry-after"), busy.headers.get("x-ratelimit-scope")]).toEqual([429, "17", null]);
    const served = await h.call(me, "/v1/mcp", callTool);
    expect([served.status, served.headers.has("retry-after")]).toEqual([200, false]);
  });

  it.each([
    ["/v1/mcp", callTool],
    ["/v1/connectors/connected", {}],
    ["/v1/connectors/gmail/authorize", { method: "POST" }],
    ["/v1/triggers", {}],
    ["/v1/installation/share", { method: "POST", body: JSON.stringify({ for: "00000000-0000-4000-8000-000000000000" }) }],
    ["/v1/installation/adopt", { method: "POST", body: JSON.stringify({ code: "0".repeat(64) }) }],
  ])("is the limiter's own period when one installation asks %s too often", async (path, init) => {
    const { h, me } = await fixture();
    h.limits.session = false;
    const response = await h.call(me, path, init);
    const period = /"SESSION_LIMITER".*"period": (\d+)/.exec(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"))![1];
    expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([429, period, { error: "too many connected-app requests" }]);
  });
});
