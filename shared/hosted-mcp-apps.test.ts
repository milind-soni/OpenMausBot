import { readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import en from "../src/locales/en.json";
import { RESERVED_MCP_NAMES } from "./mcp-name";
import { GOOGLE_SERVICES } from "./google-mcp";
import { HOSTED_MCP_APPS, hostedConnections, hostedEntry, hostedMcpApp, hostedServerName, ownMcpServer, type HostedApp } from "./hosted-mcp-apps";

describe("hosted MCP apps", () => {
  it("has unique ids that are valid server names and unique https endpoints", () => {
    const ids = HOSTED_MCP_APPS.map((app) => app.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
    const urls = HOSTED_MCP_APPS.map((app) => app.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const url of urls) expect(url).toMatch(/^https:\/\//);
  });

  describe.each(HOSTED_MCP_APPS.map((app) => [app.id, app] as const))("%s", (_id, app) => {
    const { host } = new URL(app.url);
    it("is recognized at its official endpoint, with or without a trailing slash, under any local name", () => {
      expect(hostedMcpApp({ type: "http", url: app.url })).toBe(app);
      expect(hostedMcpApp({ type: "http", url: `${app.url}/` })).toBe(app);
    });
    it("does not brand other servers, transports or modified URLs", () => {
      const bare = host.split(".").slice(-2).join(".");
      for (const url of [app.url.replace("https:", "http:"), `https://${host}.evil.test/mcp`, `https://${bare}/mcp`, `${app.url}?key=secret`, `${app.url}#hash`, `https://key@${host}${new URL(app.url).pathname}`, `https://${host}/docs`, "invalid"]) {
        expect(hostedMcpApp({ type: "http", url }), url).toBeUndefined();
      }
      expect(hostedMcpApp({ type: "sse", url: app.url })).toBeUndefined();
      expect(hostedMcpApp({})).toBeUndefined();
    });
    it("is named after itself and never takes an existing server's name", () => {
      expect(hostedServerName(app, [])).toBe(app.id);
      expect(hostedServerName(app, [{ name: app.id }])).toBe(`${app.id}-2`);
      expect(hostedServerName(app, [{ name: app.id }, { name: `${app.id}-2` }])).toBe(`${app.id}-3`);
      expect(hostedServerName(app, [{ name: `${app.id}-2` }])).toBe(app.id);
    });
  });

  it("targets the connected entry when the first matching endpoint is disabled", () => {
    const app = HOSTED_MCP_APPS.find(app => app.id === "kling-ai")!;
    const disabled = { type: "http", url: app.url, enabled: false };
    const active = { ...disabled, enabled: true, auth: "signed-in" as const, headerKeys: ["Authorization"] };
    expect(hostedEntry(app, [disabled, active])).toBe(active);
    expect(hostedEntry(app, [disabled])).toBe(disabled);
    const pending = { ...disabled, name: "pending" };
    expect(hostedEntry(app, [active, pending], "pending")).toBe(pending);
    expect(hostedEntry(app, [active, pending], "unrelated")).toBe(active);
  });

  type Extra = { enabled: boolean; auth?: "signed-in" | "needs-sign-in"; headerKeys?: string[] };
  const connectedWith = (app: HostedApp, extra: Extra) => hostedConnections([{ type: "http", url: app.url, ...extra }])[app.id];

  it.each(HOSTED_MCP_APPS.filter((app) => !("key" in app)))("$label is connected only while its server is on and signed in", (app) => {
    expect(connectedWith(app, { enabled: true, auth: "signed-in" })).toBe(true);
    expect(connectedWith(app, { enabled: true })).toBe(false);
    expect(connectedWith(app, { enabled: true, auth: "needs-sign-in" })).toBe(false);
    expect(connectedWith(app, { enabled: false, auth: "signed-in" })).toBe(false);
    expect(connectedWith(app, { enabled: true, headerKeys: ["Authorization"] })).toBe(false);
  });

  it.each(HOSTED_MCP_APPS.filter((app) => "key" in app))("$label is connected only while its server is on and holds its key", (app) => {
    expect(connectedWith(app, { enabled: true, headerKeys: ["Authorization"] })).toBe(true);
    expect(connectedWith(app, { enabled: true, headerKeys: ["authorization"] })).toBe(true);
    expect(connectedWith(app, { enabled: true, headerKeys: [] })).toBe(false);
    expect(connectedWith(app, { enabled: true, headerKeys: ["X-Api-Key"] })).toBe(false);
    expect(connectedWith(app, { enabled: false, headerKeys: ["Authorization"] })).toBe(false);
    expect(connectedWith(app, { enabled: true, auth: "signed-in" })).toBe(false);
  });

  it("takes a pasted key exactly for the services with no browser sign-in, each with an https page to make one", () => {
    expect(HOSTED_MCP_APPS.filter((app) => "key" in app).map((app) => app.id)).toEqual(["vapi", "telnyx"]);
    for (const app of HOSTED_MCP_APPS) if ("key" in app) expect(app.key.url).toMatch(/^https:\/\//);
  });

  it("offers the person's own Composio account as one MCP server, apart from the built-in bridge", () => {
    const app = HOSTED_MCP_APPS.find((candidate) => candidate.id === "composio-connect")!;
    expect(app).toMatchObject({ label: "Composio Connect", url: "https://connect.composio.dev/mcp" });
    expect("key" in app).toBe(false);
    expect(RESERVED_MCP_NAMES.has("composio")).toBe(true);
    expect(RESERVED_MCP_NAMES.has(app.id)).toBe(false);
  });

  it.each(HOSTED_MCP_APPS.map((app) => [app.id, app] as const))("%s names a small PNG logo it ships, English words and an https sign-up", (_id, app) => {
    if ("logo" in app.icon) {
      const file = new URL(`../src/assets/${app.icon.logo}/logo.png`, import.meta.url);
      // Phones get each logo inline with the list (server/hosted-app-offers.ts), so a big one slows every phone's Apps.
      expect(statSync(file).size).toBeLessThanOrEqual(32 * 1024);
      expect(readFileSync(file).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    expect(Object.hasOwn(en, app.description) && Object.hasOwn(en, app.notice)).toBe(true);
    if ("signUp" in app) expect(app.signUp).toMatch(/^https:\/\//);
  });

  it("counts each app on its own server", () => {
    const [first] = HOSTED_MCP_APPS;
    const connections = hostedConnections([
      { type: "http", url: first.url, enabled: true, auth: "signed-in" },
      { type: "http", url: "https://unrelated.example/mcp", enabled: true, auth: "signed-in" },
    ]);
    expect(Object.entries(connections).filter(([, on]) => on).map(([id]) => id)).toEqual([first.id]);
  });
});

describe("a server under a name kept for Google", () => {
  it("is the Google card's only at Google's own address, and the person's own anywhere else", () => {
    const gmail = GOOGLE_SERVICES[0]!;
    expect(ownMcpServer({ name: gmail.name, url: gmail.url })).toBe(false);
    expect(ownMcpServer({ name: gmail.name, url: "https://mail.example.com/mcp" })).toBe(true);
  });
});
