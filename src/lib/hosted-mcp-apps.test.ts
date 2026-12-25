import { describe, expect, it } from "vitest";
import { RESERVED_MCP_NAMES } from "../../shared/mcp-name";
import { GOOGLE_SERVICES } from "../../shared/google-mcp";
import en from "@/locales/en.json";
import { HOSTED_MCP_APPS, hostedActiveEntries, hostedConnections, hostedEntry, hostedMcpApp, hostedServerName, ownMcpServer, type HostedApp } from "./hosted-mcp-apps";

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

  it("lists every entry that counts as connected, so Disconnect clears all of them", () => {
    const app = HOSTED_MCP_APPS.find(app => app.id === "kling-ai")!;
    const disabled = { type: "http", url: app.url, enabled: false };
    const signedIn = { ...disabled, name: "one", enabled: true, auth: "signed-in" as const };
    const headerOnly = { ...disabled, name: "two", enabled: true, headerKeys: ["Authorization"] };
    const other = { type: "http", url: "https://example.test/mcp", name: "other", enabled: true, auth: "signed-in" as const };
    expect(hostedActiveEntries(app, [disabled, signedIn, headerOnly, other])).toEqual([signedIn, headerOnly]);
    expect(hostedActiveEntries(app, [disabled])).toEqual([]);
  });

  type Extra = { enabled: boolean; auth?: "signed-in" | "needs-sign-in"; headerKeys?: string[] };
  const connectedWith = (app: HostedApp, extra: Extra) => hostedConnections([{ type: "http", url: app.url, ...extra }])[app.id];

  it.each(HOSTED_MCP_APPS.filter((app) => !("key" in app)))("$label is connected only while its server is on and signed in, or holds a saved header with no sign-in pending", (app) => {
    expect(connectedWith(app, { enabled: true, auth: "signed-in" })).toBe(true);
    expect(connectedWith(app, { enabled: true })).toBe(false);
    expect(connectedWith(app, { enabled: true, auth: "needs-sign-in" })).toBe(false);
    expect(connectedWith(app, { enabled: false, auth: "signed-in" })).toBe(false);
    expect(connectedWith(app, { enabled: true, headerKeys: ["Authorization"] })).toBe(true);
    expect(connectedWith(app, { enabled: true, headerKeys: ["authorization"] })).toBe(true);
    expect(connectedWith(app, { enabled: true, headerKeys: ["X-Api-Key"] })).toBe(false);
    expect(connectedWith(app, { enabled: true, auth: "needs-sign-in", headerKeys: ["Authorization"] })).toBe(false);
    expect(connectedWith(app, { enabled: false, headerKeys: ["Authorization"] })).toBe(false);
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

  it("offers direct browser sign-in cards for Notion, Lovable and Zernio", () => {
    const expected = [
      { id: "notion", label: "Notion", url: "https://mcp.notion.com/mcp" },
      { id: "lovable", label: "Lovable", url: "https://mcp.lovable.dev" },
      { id: "zernio", label: "Zernio", url: "https://mcp.zernio.com/v2/mcp", category: "social" },
    ] as const;
    for (const wanted of expected) {
      const app = HOSTED_MCP_APPS.find((candidate) => candidate.id === wanted.id)!;
      expect(app).toMatchObject(wanted);
      expect("key" in app).toBe(false);
      expect(en[app.description]).toBeTruthy();
      expect(en[app.notice]).toBeTruthy();
    }
    expect(hostedMcpApp({ type: "http", url: "https://mcp.zernio.com/mcp" })).toBeUndefined();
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

describe("Hindsight, reached through its API only", () => {
  it("has no Apps card, and an entry saved from the old card stays as the person's own server", () => {
    expect(HOSTED_MCP_APPS.map((app) => app.id)).not.toContain("hindsight");
    const saved = { name: "hindsight", type: "http", url: "https://api.hindsight.ai/mcp", enabled: true, auth: "signed-in" as const };
    expect(hostedMcpApp(saved)).toBeUndefined();
    expect(ownMcpServer(saved)).toBe(true);
    expect(Object.values(hostedConnections([saved])).some(Boolean)).toBe(false);
  });
});
