import "../testing/scrub-ambient-omb-env.ts";

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

import type { HeadlessIo } from "./output.ts";
import { runHeadless } from "./main.ts";

type Rec = Record<string, any>;
const KEY = "sk-ant-api03-test-0123456789abcdefghijklmnop";

function workspace(seed: { configured?: Record<string, boolean>; available?: string[]; refused?: string[]; verdict?: Rec | Error } = {}) {
  const config: Rec = {
    anthropic: { configured: Boolean(seed.configured?.anthropic), everyClaudeBot: true },
    openai: { configured: false }, openaiCompat: { configured: false, url: "" }, mistral: { configured: false },
  };
  const writes: Array<{ path: string; body?: Rec }> = [];
  const checks: Rec[] = [];
  const instances = () => ["claude", "claudeApi", "openai", "openaiCompat", "mistral"].map((instanceId) => ({
    instanceId, driverKind: instanceId.startsWith("claude") ? "claudeAgent" : "openai-compat",
    access: instanceId === "claude" ? "subscription" : "api",
    snapshot: { state: seed.available?.includes(instanceId) ? "available" : "unavailable", ...(seed.refused?.includes(instanceId) ? { authenticated: false } : {}) },
  }));
  const request = vi.fn(async (path: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/api/keys/test") {
      checks.push(body);
      const verdict = seed.verdict ?? { ok: true, check: "models", models: [] };
      if (verdict instanceof Error) throw verdict;
      return verdict;
    }
    if ((init.method ?? "GET") !== "GET") writes.push({ path, ...(body ? { body } : {}) });
    if (path === "/api/config" && init.method === "PUT") {
      for (const [name, value] of Object.entries(body as Rec)) {
        config[name] = { ...config[name], ...(value.key ? { configured: true } : {}), ...(value.everyClaudeBot !== undefined ? { everyClaudeBot: value.everyClaudeBot } : {}),
          ...(value.url !== undefined && name === "openaiCompat" ? { url: value.url } : {}) };
      }
      return { ok: true };
    }
    if (path === "/api/config") return config;
    if (path === "/api/instances") return { instances: instances() };
    throw new Error(`unexpected ${init.method ?? "GET"} ${path}`);
  });
  const callTool = vi.fn(async (name: string) => {
    if (name === "list_available_models") return { instances: instances() };
    throw new Error(`unexpected tool ${name}`);
  });
  const run = async (argv: string[], env: Rec = { ANTHROPIC_API_KEY: KEY }) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
    const code = await runHeadless(argv, { io, env: { OPENMAUSBOT_URL: "http://127.0.0.1:19997", ...env }, request: request as any, callTool: callTool as any });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { config, writes, checks, run };
}

describe("engine set", () => {
  it("writes a key once, never prints it, and leaves it alone on the next run unless --rotate", async () => {
    const w = workspace();
    const first = await w.run(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY", "--json"]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out)).toMatchObject({ ok: true, kind: "claude", instanceId: "claude", configured: true, changed: ["key"] });
    expect(w.writes).toEqual([{ path: "/api/config", body: { anthropic: { key: KEY, everyClaudeBot: true } } }]);
    expect(first.out + first.err).not.toContain(KEY);

    w.writes.length = 0;
    const again = await w.run(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY"]);
    expect(again.out).toBe("claude was already set up; nothing changed (pass --rotate to replace its key). Bots use it as claude/MODEL (openmausbot models).");
    expect(w.writes).toEqual([]);
    expect((await w.run(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY", "--rotate", "--json"])).code).toBe(0);
    expect(w.writes).toEqual([{ path: "/api/config", body: { anthropic: { key: KEY, everyClaudeBot: true } } }]);
  });

  it("installs an engine's command only when the engine is not running already", async () => {
    const ready = workspace({ configured: { anthropic: true }, available: ["claude"] });
    const kept = await ready.run(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY", "--install", "--json"]);
    expect(JSON.parse(kept.out)).toMatchObject({ installed: "already", changed: [] });
    expect(ready.writes).toEqual([]);
  });

  it("waits for an install that takes longer than an ordinary request may, as a fresh sandbox's npm install does", async () => {
    // The server answers the install only once npm is done, which outlasts OPENMAUSBOT_MCP_TIMEOUT_MS (1 s here).
    const asked: string[] = [];
    let state = "unavailable";
    const server = createServer((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      const reply = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      const instances = () => ({ instances: [{ instanceId: "claude", driverKind: "claudeAgent", snapshot: { state }, cli: "/srv/engines/claude" }] });
      if (req.url === "/api/config") return reply({ anthropic: { configured: true, everyClaudeBot: true } });
      if (req.url === "/api/instances") return reply(instances());
      if (req.url === "/api/instances/claude/install" && req.method === "POST") {
        setTimeout(() => { state = "available"; reply(instances()); }, 1_600);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const previous = process.env.OPENMAUSBOT_MCP_TIMEOUT_MS;
    process.env.OPENMAUSBOT_MCP_TIMEOUT_MS = "1000";
    try {
      const out: string[] = [];
      const err: string[] = [];
      const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
      const code = await runHeadless(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY", "--install", "--json"],
        { io, env: { OPENMAUSBOT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ANTHROPIC_API_KEY: KEY } });
      expect(code, out.join("\n")).toBe(0);
      const result = JSON.parse(out.join("\n"));
      expect(result).toMatchObject({ ok: true, installed: "now", state: "available", changed: [] });
      expect(out.join("\n")).not.toContain("/srv/engines");
      expect(err.map((line) => JSON.parse(line))).toEqual([{ event: "installing", engine: "claude" }]);
      expect(asked).toContain("POST /api/instances/claude/install");
    } finally {
      if (previous === undefined) delete process.env.OPENMAUSBOT_MCP_TIMEOUT_MS;
      else process.env.OPENMAUSBOT_MCP_TIMEOUT_MS = previous;
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it("keeps a Claude key to Claude (API key) bots with --only-claude-api, and takes a base URL where the engine has one", async () => {
    const w = workspace();
    const only = await w.run(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY", "--only-claude-api", "--base-url", "https://gw.example.com", "--json"]);
    expect(JSON.parse(only.out)).toMatchObject({ instanceId: "claudeApi", changed: ["key", "baseUrl", "everyClaudeBot"] });
    expect(w.writes[0]).toEqual({ path: "/api/config", body: { anthropic: { key: KEY, url: "https://gw.example.com", everyClaudeBot: false } } });
    const kept = await w.run(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY", "--only-claude-api", "--base-url", "https://gw2.example.com"]);
    expect(kept.out).toContain("warning: claude already has a key and the server does not show its base URL, so --base-url was not written: pass --rotate to write both");
    expect(w.writes).toHaveLength(1);
    const compat = await w.run(["engine", "set", "openai-compatible", "--key-env", "ANTHROPIC_API_KEY", "--json"]);
    expect(JSON.parse(compat.out)).toMatchObject({ ok: false, exitCode: 2, error: "openai-compatible needs --base-url" });
    const mistral = await w.run(["engine", "set", "mistral", "--key-env", "ANTHROPIC_API_KEY", "--base-url", "https://x.example", "--json"]);
    expect(JSON.parse(mistral.out)).toMatchObject({ exitCode: 2, error: "mistral takes no base URL" });
  });

  it("refuses a key it cannot read, and a dry run writes nothing", async () => {
    const w = workspace();
    const unset = await w.run(["engine", "set", "claude", "--key-env", "NOT_SET", "--json"], {});
    expect(JSON.parse(unset.out)).toMatchObject({ exitCode: 2, error: "the claude key: the environment variable NOT_SET is not set" });
    for (const swapped of ["--key-env", "--key-file"]) {
      const { code, out, err } = await w.run(["engine", "set", "claude", swapped, "a-key-in-place-of-its-name"]);
      expect({ code, says: /the claude key: (the environment variable is not set|its file could not be read \(not found\))/.test(err) }).toEqual({ code: 2, says: true });
      expect(out + err).not.toContain("a-key-in-place-of-its-name");
    }
    const both = await w.run(["engine", "set", "claude", "--key-env", "A", "--key-file", "B", "--json"]);
    expect(JSON.parse(both.out)).toMatchObject({ exitCode: 2, error: "give the key one way: --key-env VAR or --key-file FILE" });
    const dry = await w.run(["engine", "set", "claude", "--key-env", "ANTHROPIC_API_KEY", "--dry-run", "--json"]);
    expect(JSON.parse(dry.out)).toMatchObject({ dryRun: true, changed: ["key"] });
    expect(w.writes).toEqual([]);
  });
});

describe("engine set checks a new key at its provider", () => {
  const set = ["engine", "set", "openai", "--key-env", "ANTHROPIC_API_KEY"];

  it("does not save a key the provider refuses, and says why, what to do and how to save it anyway", async () => {
    const w = workspace({ verdict: { ok: false, reason: "rejected", status: 401 } });
    const refused = await w.run([...set, "--rotate"]);
    expect(refused.code).toBe(1);
    expect(w.checks).toEqual([{ provider: "openai", key: KEY }]);
    expect(w.writes).toEqual([]);
    expect(refused.err).toContain("error: OpenAI refused this key (HTTP 401), so it was not saved");
    expect(refused.err).toContain("A key with limited permissions can be refused here and still work for chat: add --no-check to save it");
    expect(refused.err + refused.out).not.toContain(KEY);

    expect((await w.run([...set, "--no-check"])).code).toBe(0);
    expect(w.checks).toHaveLength(1);
    expect(w.writes).toEqual([{ path: "/api/config", body: { openai: { key: KEY } } }]);
  });

  it("saves the key with a warning when the check could not be made", async () => {
    const old = Object.assign(new Error("OpenMausBot API error (404): {}"), { status: 404 });
    for (const [verdict, words] of [
      [{ ok: false, reason: "unreachable" }, "the server could not reach OpenAI"],
      [{ ok: false, reason: "unexpected", status: 500 }, "OpenAI gave an answer that does not tell (HTTP 500)"],
      [{ ok: false, reason: "unexpected" }, "the server could not check it"],
      [old, "this server could not check it"],
    ] as const) {
      const w = workspace({ verdict: verdict as Rec | Error });
      const saved = await w.run(set);
      expect(saved.code).toBe(0);
      expect(saved.out).toContain(`warning: the key was saved without a check: ${words}`);
      expect(w.writes).toHaveLength(1);
    }
  });

  it("checks at the address the key is for, and only a key it is about to save", async () => {
    const w = workspace();
    await w.run(["engine", "set", "openai-compatible", "--key-env", "ANTHROPIC_API_KEY", "--base-url", "https://gw.example.com/v1"]);
    expect(w.checks).toEqual([{ provider: "openaiCompat", key: KEY, url: "https://gw.example.com/v1" }]);
    await w.run(["engine", "set", "openai-compatible", "--key-env", "ANTHROPIC_API_KEY", "--base-url", "https://gw.example.com/v1"]);
    await w.run([...set, "--dry-run"]);
    expect(w.checks).toHaveLength(1);
  });
});

describe("engine list", () => {
  it("shows each engine and which keys are set, never their values", async () => {
    const w = workspace({ configured: { anthropic: true }, available: ["claude"] });
    const listed = await w.run(["engine", "list", "--json"]);
    expect(JSON.parse(listed.out).keys).toEqual({ claude: true, openai: false, openrouter: false, "openai-compatible": false, xai: false, groq: false, greenference: false, modelgo: false, mistral: false, cerebras: false });
    const human = await w.run(["engine", "list"]);
    expect(human.out).toContain("claude · claudeAgent · available");
    expect(human.out).toContain("Keys set: claude");
    expect((await workspace({ available: ["openai", "claude"], refused: ["openai", "claude"] }).run(["engine", "list"])).out.split("\n").slice(0, 3))
      .toEqual(["claude · claudeAgent · not signed in", "claudeApi · claudeAgent · unavailable", "openai · openai-compat · key refused"]);
  });
});
