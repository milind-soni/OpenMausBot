import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { parseSkillMd, scanSkillText } from "../shared/skill-md.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";

const SKILL_DIR = join(process.cwd(), "skills", "wrap-api");

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}
const { tryServer } = await import(pathToFileURL(join(SKILL_DIR, "try.mjs")).href) as {
  tryServer(server: string, tool?: string, args?: Record<string, unknown>, env?: NodeJS.ProcessEnv): Promise<{ tools?: Array<{ name: string; annotations?: unknown }> } & ToolResult>;
};

describe("wrap-api skill guide", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const skill = skills.find((entry) => entry.manifest.id === "wrap-api");
  const guide = skill?.instructions ?? "";
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((entry) => entry.manifest.id);

  it("is a valid skill that the scanner has nothing to say about, shipping its runtime, example and try script", () => {
    expect(skill?.manifest.defaultEnabled).toBe(true);
    expect(parseSkillMd(guide)).toMatchObject({ name: "wrap-api" });
    expect(readdirSync(SKILL_DIR).sort()).toEqual(["SKILL.md", "manifest.json", "mcp-stdio.mjs", "server.example.mjs", "try.mjs"]);
    for (const file of ["SKILL.md", "mcp-stdio.mjs", "server.example.mjs", "try.mjs"]) expect(scanSkillText(readFileSync(join(SKILL_DIR, file), "utf8")), file).toEqual([]);
    for (const file of ["mcp-stdio.mjs", "server.example.mjs", "try.mjs"]) expect(guide, file).toContain(file);
    expect(guide.split("\n").length).toBeLessThanOrEqual(110);
  });

  it("mounts when someone asks to wrap an API or make an MCP server for one, and stays out of other turns", () => {
    for (const text of [
      "Can you wrap the API at api.frankfurter.app so you can use it?",
      "turn the Pokémon API into a tool for yourself",
      "build an MCP server for the Hacker News API",
      "make an mcp for our internal billing service",
      "here's their OpenAPI spec, give yourself tools for it",
      "Wrap the Frankfurter currency API so you can convert money for me",
      "can you make the Stripe API into tools for yourself?",
      "wrap the Frankfurter API for me",
    ]) expect(ids(text), text).toContain("wrap-api");
    for (const text of [
      "let's wrap this up for today",
      "wrap the text in quotes",
      "wrap the fetch call in a try/catch",
      "turn these notes into a tool comparison table",
      "update the openapi spec in our repo",
      "fix the swagger docs",
      "the mcp server from yesterday keeps crashing",
      "why does the API return 500 on login?",
      "what's the weather in Paris?",
      "summarize this email",
    ]) expect(ids(text), text).not.toContain("wrap-api");
  });
});

describe("wrap-api server, end to end against a stand-in API on loopback", () => {
  let api: Server;
  let base = "";
  let folder = "";
  const seen: Array<{ url: string; authorization?: string }> = [];

  const record = (request: IncomingMessage) => seen.push({ url: request.url ?? "", authorization: request.headers.authorization });

  beforeAll(async () => {
    api = createServer((request, response) => {
      record(request);
      const url = new URL(request.url ?? "/", "http://stand-in");
      if (url.pathname === "/v1/items" && request.headers.authorization === "Bearer key-1") {
        response.setHeader("content-type", "application/json");
        return response.end(JSON.stringify({ items: [{ id: 7, name: `match for ${url.searchParams.get("q")}`, internal: "x".repeat(50) }] }));
      }
      if (url.pathname === "/v1/items") {
        response.statusCode = 401;
        return response.end("bad key");
      }
      if (url.pathname === "/v1/echo") {
        response.setHeader("content-type", "application/json");
        return response.end(JSON.stringify({ next: `${base}/echo?page=2&api_key=${url.searchParams.get("api_key")}` }));
      }
      if (url.pathname === "/v1/refuse") {
        response.statusCode = 401;
        return response.end(`invalid key ${url.searchParams.get("api_key")}`);
      }
      if (url.pathname === "/v1/big") {
        response.setHeader("content-type", "application/json");
        return response.end(JSON.stringify({ rows: Array.from({ length: 5_000 }, (_, at) => ({ at, text: "row" })) }));
      }
      response.statusCode = 404;
      response.end("no such thing");
    });
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1`;
    folder = mkdtempSync(join(tmpdir(), "wrap-api-"));
    copyFileSync(join(SKILL_DIR, "mcp-stdio.mjs"), join(folder, "mcp-stdio.mjs"));
    const server = (auth: string) => `import { serve } from "./mcp-stdio.mjs";
serve({
  name: "stand-in",
  baseUrl: ${JSON.stringify(base)},
  auth: ${auth},
  tools: [
    {
      name: "search_items",
      description: "Find items by words.",
      inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      annotations: { readOnlyHint: true },
      run: async ({ q }, api) => {
        console.log("a stray log line");
        const answer = await api.get("/items", { q, tag: ["a", "b"], skip: undefined });
        return answer.items.map(({ id, name }) => ({ id, name }));
      },
    },
    { name: "big", description: "A huge answer.", inputSchema: { type: "object", properties: {} }, run: (_, api) => api.get("/big") },
    { name: "missing", description: "A 404.", inputSchema: { type: "object", properties: {} }, run: (_, api) => api.get("/missing") },
    { name: "elsewhere", description: "Another host.", inputSchema: { type: "object", properties: {} }, run: (_, api) => api.get("http://127.0.0.2:9/steal") },
    { name: "echo", description: "Echoes the key.", inputSchema: { type: "object", properties: {} }, run: (_, api) => api.get("/echo") },
    { name: "refuse", description: "Repeats the key in a 401.", inputSchema: { type: "object", properties: {} }, run: (_, api) => api.get("/refuse") },
  ],
});
`;
    writeFileSync(join(folder, "server.mjs"), server(`{ env: "STAND_IN_KEY", header: "Authorization", prefix: "Bearer " }`));
    writeFileSync(join(folder, "query-key.mjs"), server(`{ env: "STAND_IN_KEY", query: "api_key" }`));
  });

  afterAll(() => {
    api.close();
    rmSync(folder, { recursive: true, force: true });
  });

  // The real environment (Node on Windows needs SystemRoot), without a proxy or key the machine happens to have.
  const bare = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?_proxy|no_proxy|all_proxy|stand_in_key)$/i.test(name)));
  const env = (extra: Record<string, string> = {}) => ({ ...bare(), STAND_IN_KEY: "key-1", ...extra });
  const text = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

  it("passes MausBot's own MCP server test, the one mcp_server test runs", async () => {
    const probed = await probeMcpServer({ command: process.execPath, args: [join(folder, "server.mjs")], env: { STAND_IN_KEY: "key-1" }, enabled: true }, 15_000);
    expect(probed).toMatchObject({ ok: true });
    expect(probed.ok && probed.tools.map((tool) => tool.name)).toEqual(["search_items", "big", "missing", "elsewhere", "echo", "refuse"]);
  });

  it("lists each tool with its schema and annotations", async () => {
    const listed = await tryServer(join(folder, "server.mjs"), undefined, {}, env());
    expect(listed.tools?.[0]).toMatchObject({ name: "search_items", annotations: { readOnlyHint: true } });
  });

  it("calls the API with the key in its header and the query it was given, and keeps stdout clean of stray logs", async () => {
    seen.length = 0;
    const result = await tryServer(join(folder, "server.mjs"), "search_items", { q: "red" }, env());
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(text(result))).toEqual([{ id: 7, name: "match for red" }]);
    expect(seen).toEqual([{ url: "/v1/items?q=red&tag=a&tag=b", authorization: "Bearer key-1" }]);
  });

  it("answers a missing input, a missing key, an HTTP error and an oversized answer as tool errors or a cut, never a crash", async () => {
    expect(text(await tryServer(join(folder, "server.mjs"), "search_items", {}, env()))).toBe("Missing q.");
    const noKey = await tryServer(join(folder, "server.mjs"), "search_items", { q: "red" }, bare());
    expect(noKey.isError).toBe(true);
    expect(text(noKey)).toMatch(/STAND_IN_KEY is not set/);
    const missing = await tryServer(join(folder, "server.mjs"), "missing", {}, env());
    expect(missing.isError).toBe(true);
    expect(text(missing)).toBe("GET /v1/missing answered HTTP 404: no such thing");
    const big = await tryServer(join(folder, "server.mjs"), "big", {}, env());
    expect(big.isError).toBeUndefined();
    expect(text(big).length).toBeGreaterThan(100_000);
    expect(text(big).length).toBeLessThan(100_200);
    expect(text(big)).toMatch(/\[Cut: \d+ more characters\. Ask for fewer results or fewer fields\.\]$/);
  });

  it("never sends the key to another host, and never lets an answer or an error carry it back to the model", async () => {
    seen.length = 0;
    const elsewhere = await tryServer(join(folder, "server.mjs"), "elsewhere", {}, env());
    expect(text(elsewhere)).toMatch(/http:\/\/127\.0\.0\.2:9 is not this API's address/);
    const inQuery = await tryServer(join(folder, "query-key.mjs"), "missing", {}, env());
    expect(text(inQuery)).toBe("GET /v1/missing answered HTTP 404: no such thing");
    expect(seen).toEqual([{ url: "/v1/missing?api_key=key-1", authorization: undefined }]);
    const keyEnv = env({ STAND_IN_KEY: "k3y/with+odd=chars" });
    const echoed = text(await tryServer(join(folder, "query-key.mjs"), "echo", {}, keyEnv));
    expect(echoed).toContain("api_key=[key]");
    const refused = text(await tryServer(join(folder, "query-key.mjs"), "refuse", {}, keyEnv));
    expect(refused).toBe("GET /v1/refuse answered HTTP 401: invalid key [key]");
    expect(`${echoed}${refused}`).not.toMatch(/k3y/);
  });

  it("refuses to send a key to a plain http address that is not this computer", async () => {
    const plain = join(folder, "plain-http.mjs");
    writeFileSync(plain, readFileSync(join(folder, "server.mjs"), "utf8").replace(JSON.stringify(base), JSON.stringify("http://api.example.test/v1")));
    await expect(tryServer(plain, undefined, {}, env())).rejects.toThrow(/a key goes only to an https address, not http:\/\/api\.example\.test/);
  });

  it("reaches an https API through the CONNECT proxy a boxed bot's commands must use", async () => {
    const asked: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (request, client) => {
      asked.push(request.url ?? "");
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    try {
      const proxied = join(folder, "proxied.mjs");
      writeFileSync(proxied, readFileSync(join(folder, "server.mjs"), "utf8").replace(JSON.stringify(base), JSON.stringify("https://api.example.test/v1")));
      const tunnelled = await tryServer(proxied, "missing", {}, env({ HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` }));
      expect(tunnelled.isError).toBe(true);
      expect(text(tunnelled)).toBe("the proxy refused the connection to api.example.test (403)");
      expect(asked).toEqual(["api.example.test:443"]);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  });

  it("runs the shipped example unchanged far enough to list its tool", async () => {
    copyFileSync(join(SKILL_DIR, "server.example.mjs"), join(folder, "example.mjs"));
    const listed = await tryServer(join(folder, "example.mjs"), undefined, {}, env());
    expect(listed.tools?.map((tool) => tool.name)).toEqual(["weather_forecast"]);
  });
});
