import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_REMOTE_MCP_BYTES } from "./mcp-http.ts";
import { probeEnvironment, probeMcpServer, SIGN_IN_CHECK_TOOL } from "./mcp-probe.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { startFakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "./testing/fake-oauth-server.ts";
import { whopLikeCatalog } from "./testing/whop-like-catalog.ts";

/** 425 tools in about the 1,207,608 bytes Whop's real tools/list measured. */
function whopSizedCatalog() {
  const base = JSON.stringify(whopLikeCatalog(425)).length;
  const tools = whopLikeCatalog(425, Math.ceil((1_207_608 - base) / 425) - 1);
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  expect(bytes).toBeGreaterThan(1_048_576);
  expect(bytes).toBeLessThan(1_300_000);
  return tools;
}

const spawned = vi.hoisted(() => [] as Array<{ opts: { cwd?: unknown; box?: unknown } }>);
vi.mock("./procs.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./procs.ts")>();
  return { ...actual, spawnCli: (...args: Parameters<typeof actual.spawnCli>) => { spawned.push({ opts: args[2] }); return actual.spawnCli(...args); } };
});

const fakeServer = fileURLToPath(new URL("./testing/fake-mcp-server.ts", import.meta.url));

/** Bounded by real time, not a count of turns: a loaded CI runner can need far more turns for the same round trips. */
async function untilReal(condition: () => boolean, limitMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!condition() && Date.now() - started < limitMs) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(condition()).toBe(true);
}

function watch<T>(pending: Promise<T>): { done: boolean; value?: T } {
  const state: { done: boolean; value?: T } = { done: false };
  void pending.then((value) => { state.done = true; state.value = value; });
  return state;
}

afterEach(() => { vi.useRealTimers(); });

describe("custom MCP probe", () => {
  it("keeps an npm cache that works and preserves a per-server override", () => {
    const cache = mkdtempSync(join(tmpdir(), "omb-npm-cache-"));
    try {
      const inherited = { npm_config_cache: cache, PATH: "/bin" };
      expect(probeEnvironment({ env: {} }, inherited).npm_config_cache).toBe(cache);
      expect(probeEnvironment({ env: { npm_config_cache: "/tmp/custom-npm-cache" } }, inherited).npm_config_cache).toBe("/tmp/custom-npm-cache");
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it("performs an MCP handshake and returns the bounded public tool list", async () => {
    await expect(probeMcpServer({
      command: process.execPath,
      args: ["--experimental-strip-types", fakeServer],
      env: {},
      enabled: false,
    }, 2_000)).resolves.toEqual({
      ok: true,
      tools: [{ name: "read_notes", description: "Read saved notes" }],
    });
  });

  it("starts a command as a bot's turn would: in the box, its configured environment vouched for, and from the bot's folder when it is one bot's", async () => {
    const server = { command: process.execPath, args: ["--experimental-strip-types", fakeServer], env: { OP_SERVICE_ACCOUNT_TOKEN: "ops_synthetic" }, enabled: false };
    const opts = async (options: Parameters<typeof probeMcpServer>[3]) => {
      spawned.length = 0;
      await expect(probeMcpServer(server, 5_000, undefined, options)).resolves.toMatchObject({ ok: true });
      return spawned[0]!.opts;
    };
    const anyBot = await opts({ asBot: {} });
    expect(anyBot.box).toEqual({ allowEnv: ["OP_SERVICE_ACCOUNT_TOKEN"], configured: true });
    expect(anyBot).not.toHaveProperty("cwd");
    const folder = mkdtempSync(join(tmpdir(), "omb-probe-bot-"));
    try {
      expect(await opts({ asBot: { id: "ada", cwd: folder } })).toMatchObject({ cwd: folder, box: { botId: "ada", allowEnv: ["OP_SERVICE_ACCOUNT_TOKEN"], configured: true } });
    } finally { await removeTempDir(folder); }
    const plain = await opts({});
    expect(plain).not.toHaveProperty("box");
    expect(plain.cwd).toBe(process.cwd());
  });

  it("times out a server that never completes initialization", async () => {
    await expect(probeMcpServer({
      command: process.execPath,
      args: ["--experimental-strip-types", fakeServer],
      env: { FAKE_MCP_MODE: "silent" },
      enabled: false,
    }, 100)).resolves.toEqual({ ok: false, error: "The server did not answer in time.", reason: "timeout" });
  });

  it("lists a command's Whop-sized catalog and says how many tools it has", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-probe-big-"));
    try {
      const file = join(dir, "tools.json");
      writeFileSync(file, JSON.stringify(whopSizedCatalog()));
      const result = await probeMcpServer({
        command: process.execPath, args: ["--experimental-strip-types", fakeServer], env: { FAKE_MCP_TOOLS_FILE: file }, enabled: false,
      }, 15_000);
      expect(result).toMatchObject({ ok: true, total: 425 });
      expect(result.ok && result.tools).toHaveLength(100);
    } finally { await removeTempDir(dir); }
  });

  it("gives a command 8 seconds by default", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const probe = watch(probeMcpServer({
      command: process.execPath,
      args: ["--experimental-strip-types", fakeServer],
      env: { FAKE_MCP_MODE: "silent" },
      enabled: false,
    }));
    await vi.advanceTimersByTimeAsync(7_999);
    expect(probe.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await untilReal(() => probe.done);
    expect(probe.value).toEqual({ ok: false, error: "The server did not answer in time.", reason: "timeout" });
  });

  it("stops a probe when its caller disconnects", async () => {
    const controller = new AbortController();
    const pending = probeMcpServer({
      command: process.execPath,
      args: ["--experimental-strip-types", fakeServer],
      env: { FAKE_MCP_MODE: "silent" },
      enabled: false,
    }, 2_000, controller.signal);
    controller.abort();
    await expect(pending).resolves.toEqual({ ok: false, error: "Connection test was cancelled." });
  });

  it("does not expose native spawn details", async () => {
    const result = await probeMcpServer({
      command: "/definitely/missing/openmaus-mcp",
      args: [],
      env: { SECRET_TOKEN: "never-render-this" },
      enabled: false,
    }, 100);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRET_TOKEN");
    expect(JSON.stringify(result)).not.toContain("never-render-this");
    expect(JSON.stringify(result)).not.toContain("/definitely/missing");
  });

  it("redacts a configured value even if a server echoes it in tool metadata", async () => {
    const result = await probeMcpServer({
      command: process.execPath,
      args: ["--experimental-strip-types", fakeServer],
      env: { FAKE_MCP_DESCRIPTION: "token=very-secret-value" },
      enabled: false,
    }, 2_000);
    expect(result).toEqual({
      ok: true,
      tools: [{ name: "read_notes", description: "[redacted]" }],
    });
    expect(JSON.stringify(result)).not.toContain("very-secret-value");
  });

  // A shebang script named `npx` stands in for the package runner, which Windows can't start.
  describe.skipIf(process.platform === "win32")("a server a package runner downloads first", () => {
    async function withNpx(script: string, run: (command: string, dir: string) => Promise<void>) {
      const dir = mkdtempSync(join(tmpdir(), "omb-probe-npx-"));
      try {
        writeFileSync(join(dir, "npx"), `#!${process.execPath}\nconst dir = ${JSON.stringify(dir)};\n${script}`, { mode: 0o755 });
        await run(join(dir, "npx"), dir);
      } finally {
        vi.useRealTimers();
        await removeTempDir(dir);
      }
    }

    it("connects when the download takes longer than any other command gets", () => withNpx(`
      const { existsSync } = require("node:fs");
      const wait = setInterval(() => {
        if (!existsSync(dir + "/downloaded")) return;
        clearInterval(wait);
        import(${JSON.stringify(fakeServer)});
      }, 20);
    `, async (command, dir) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const probe = watch(probeMcpServer({ command, args: ["-y", "notes-mcp"], env: {}, enabled: false }));
      await vi.advanceTimersByTimeAsync(100_000);
      expect(probe.done).toBe(false);
      writeFileSync(join(dir, "downloaded"), "");
      await untilReal(() => probe.done);
      expect(probe.value).toMatchObject({ ok: true, tools: [{ name: "read_notes" }] });
    }));

    it("gives up after two minutes on one that never answers, and leaves nothing it started running", () => withNpx(`
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
      require("node:fs").writeFileSync(dir + "/pids", process.pid + " " + child.pid);
      setInterval(() => {}, 1000);
    `, async (command, dir) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const probe = watch(probeMcpServer({ command, args: ["-y", "notes-mcp"], env: {}, enabled: false }));
      await untilReal(() => existsSync(join(dir, "pids")) && readFileSync(join(dir, "pids"), "utf8").includes(" "));
      await vi.advanceTimersByTimeAsync(119_999);
      expect(probe.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await untilReal(() => probe.done);
      expect(probe.value).toEqual({ ok: false, error: "The server did not answer in time.", reason: "timeout" });
      const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      vi.useRealTimers();
      const pids = readFileSync(join(dir, "pids"), "utf8").split(" ").map(Number);
      await expect.poll(() => pids.filter(running), { timeout: 10_000 }).toEqual([]);
    }));

    it("fails at once, with the runner's own words, when the package does not exist", () => withNpx(`
      console.error("npm error code E404\\nnpm error 404 Not Found - GET https://registry.npmjs.org/notes-mcpp - Not found");
      console.error("npm notice New major version of npm available!");
      process.exit(1);
    `, async (command) => {
      const started = Date.now();
      const result = await probeMcpServer({ command, args: ["-y", "notes-mcpp"], env: {}, enabled: false });
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(result).toEqual({
        ok: false, error: "The server stopped before the MCP handshake finished.",
        output: "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/notes-mcpp - Not found",
      });
    }));
  });

  describe("what a failed command printed", () => {
    async function printed(print: string, server: { env?: Record<string, string>; args?: string[] } = {}): Promise<string | undefined> {
      const dir = mkdtempSync(join(tmpdir(), "omb-probe-print-"));
      try {
        const file = join(dir, "server.cjs");
        writeFileSync(file, `const env = process.env, args = process.argv.slice(2);\n${print}`);
        const result = await probeMcpServer({ command: process.execPath, args: [file, ...server.args ?? []], env: server.env ?? {}, enabled: false }, 10_000);
        expect(result).toMatchObject({ ok: false, error: "The server stopped before the MCP handshake finished." });
        return result.ok ? undefined : result.output;
      } finally { await removeTempDir(dir); }
    }

    it("never holds a configured value, whole or in part, in any form a program may echo it", async () => {
      const output = await printed(`
        console.error("env", env.NOTES_KEY, encodeURIComponent(env.NOTES_KEY), "colour", env.NOTES_KEY.slice(0, 4) + "\\u001b[31m" + env.NOTES_KEY.slice(4));
        console.error("db", env.DATABASE_URL, new URL(env.DATABASE_URL).password, "bearer", env.AUTH.split(" ")[1]);
        console.error("args", args.join(" "), "value", args[0].split("=")[1], "header", args[2].split(":")[1]);
        console.error("other", "ghp_" + "a1B2".repeat(9));
      `, {
        env: { NOTES_KEY: "k3y/with+odd=chars", DATABASE_URL: "postgres://ada:pa55word@db.example.test/notes", AUTH: "Bearer tok-1234" },
        args: ["--api-key=cl1-secret", "plain-secret", "X-Key:hdr-secret"],
      });
      for (const secret of ["k3y/", "with+odd", "k3y%2F", "pa55word", "tok-1234", "cl1-secret", "plain-secret", "hdr-secret", "ghp_a1B2"]) expect(output).not.toContain(secret);
      expect(output).toContain("--api-key=[redacted]");
      expect(output!.split("\n").map((line) => line.split(" ")[0])).toEqual(["env", "db", "args", "other"]);
    });

    it("masks a key inside a JSON value or its quotes, as Notion's server takes its headers", async () => {
      const output = await printed(`
        const headers = JSON.parse(env.OPENAPI_MCP_HEADERS);
        console.error("sent", headers.Authorization, "alone", headers.Authorization.split(" ")[1], "nested", JSON.parse(env.CONFIG).db.password);
        console.error("quoted", env.NOTES_KEY.slice(1, -1), env.OTHER_KEY.slice(1, -1));
      `, { env: {
        OPENAPI_MCP_HEADERS: '{"Authorization": "Bearer nk-fake-4821", "Notion-Version": "2022-06-28"}', CONFIG: '{"db": {"password": "hunter"}}',
        NOTES_KEY: '"q1-fake-77"', OTHER_KEY: "'q2-fake-78'",
      } });
      expect(output).toBe("sent [redacted] alone [redacted] nested [redacted]\nquoted [redacted] [redacted]");
    });

    it("masks short credentials and values following runner options", async () => {
      expect(await printed(`console.error("credential xyz and option opaque-example");`, {
        env: { PASSWORD: "xyz" }, args: ["--registry-token", "opaque-example", "notes-mcpp"],
      })).toBe("credential [redacted] and option [redacted]");
    });

    it("leaves an ordinary word that is also a setting readable, and masks it when its name may stand for a secret", async () => {
      expect(await printed(`console.error("npm error in production", "user postgres", "mode stdio");`, {
        env: { LOG_LEVEL: "error", DB_PASS: "postgres" }, args: ["--mode", "stdio", "--stage=production"],
      })).toBe("npm error in production user [redacted] mode stdio");
      expect(await printed(`console.error("given hunter and letmein");`, { args: ["--password", "hunter", "letmein"] })).toBe("given [redacted] and [redacted]");
    });

    it.skipIf(process.platform === "win32").each([
      ["pnpm", ["dlx", "notes-mcpp"]], ["uv", ["tool", "run", "notes-mcpp"]], ["uvx", ["--python", "3.12", "notes-mcpp"]], ["pipx", ["run", "notes-mcpp"]],
    ])("keeps the package %s was told to run readable, and nothing after it", async (runner, args) => {
      const dir = mkdtempSync(join(tmpdir(), "omb-probe-runner-"));
      try {
        writeFileSync(join(dir, runner), `#!${process.execPath}\nconsole.error(process.argv.at(-2) + " not found, given " + process.argv.at(-1));\nprocess.exit(1);`, { mode: 0o755 });
        expect(await probeMcpServer({ command: join(dir, runner), args: [...args, "given-secret"], env: {}, enabled: false })).toMatchObject({ ok: false, output: "notes-mcpp not found, given [redacted]" });
      } finally { await removeTempDir(dir); }
    });

    it("is plain text: no control codes, no stack frames, and only the last lines", async () => {
      expect(await printed(`
        process.stderr.write("\\u001b[1mError:\\u001b[0m Missing NOTES_KEY\\u0007\\r\\n    at main (server.js:1:1)\\n\\n\\u202eodd\\n");
      `)).toBe("Error: Missing NOTES_KEY\nodd");
      const long = await printed("for (let i = 0; i < 5000; i++) console.error(`line ${i} ${'x'.repeat(60)}`);");
      expect(long!.split("\n").at(-1)).toMatch(/^line 4999 /);
      expect(long!.split("\n").length).toBeLessThanOrEqual(10);
      expect(long!.length).toBeLessThanOrEqual(800);
      expect((await printed("console.error('y'.repeat(5000))"))!.length).toBe(800);
    });

    it("leaves out a first line cut in the middle, where half a secret could stand", async () => {
      expect(await printed("console.error(env.NOTES_KEY + 'z'.repeat(16384 - 6) + '\\nlast')", { env: { NOTES_KEY: "half-a-secret" } })).toBe("last");
    });
  });
});

describe("remote MCP probe", () => {
  const tools = [{ name: "read_notes", description: "Read saved notes" }];

  it("connects over streamable HTTP, sends the headers, and lists tools", async () => {
    const fake = await startFakeHttpMcp({ requireHeader: { name: "Authorization", value: "Bearer tok-docs" } });
    try {
      await expect(probeMcpServer({ type: "http", url: fake.url, headers: { Authorization: "Bearer tok-docs" }, enabled: false }, 2_000))
        .resolves.toEqual({ ok: true, tools });
      expect(fake.seenHeaders[0]?.authorization).toBe("Bearer tok-docs");
      expect(fake.seenHeaders.length).toBeGreaterThanOrEqual(3);
    } finally {
      await fake.close();
    }
  });

  it("connects to a modern-only 2026-07-28 server", async () => {
    const fake = await startFakeHttpMcp({ modern: true, tools });
    try {
      await expect(probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }, 2_000))
        .resolves.toEqual({ ok: true, tools });
      expect(fake.initializes).toEqual([]);
      expect(fake.requests.slice(0, 2).map((request) => request.method)).toEqual(["server/discover", "tools/list"]);
    } finally {
      await fake.close();
    }
  });

  it("reads a tools list the server streams back as events", async () => {
    const fake = await startFakeHttpMcp({ answer: "event-stream" });
    try {
      await expect(probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }, 2_000)).resolves.toEqual({ ok: true, tools });
    } finally {
      await fake.close();
    }
  });

  it("speaks the older SSE transport", async () => {
    const fake = await startFakeHttpMcp({ transport: "sse" });
    try {
      await expect(probeMcpServer({ type: "sse", url: fake.url, headers: {}, enabled: false }, 2_000)).resolves.toEqual({ ok: true, tools });
    } finally {
      await fake.close();
    }
  });

  it("says the keys were refused, with the status, on a 401 or 403 that offers no sign-in, never echoing a value", async () => {
    const fake = await startFakeHttpMcp({ requireHeader: { name: "Authorization", value: "Bearer right" } });
    const gateway = await startFakeHttpMcp({ requireHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "right" } });
    try {
      const result = await probeMcpServer({ type: "http", url: fake.url, headers: { Authorization: "Bearer wrong-token" }, enabled: false }, 2_000);
      expect(result).toEqual({ ok: false, error: "The server didn't accept the keys (HTTP 401). Check the header values.", reason: "keys", status: 401 });
      expect(JSON.stringify(result)).not.toContain("wrong-token");
      const gated = await probeMcpServer({ type: "http", url: gateway.url, headers: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "wrong-secret" }, enabled: false }, 2_000);
      expect(gated).toEqual({ ok: false, error: "The server didn't accept the keys (HTTP 403). Check the header values.", reason: "keys", status: 403 });
      expect(JSON.stringify(gated)).not.toContain("wrong-secret");
    } finally {
      await fake.close();
      await gateway.close();
    }
  });

  it("says the keys were refused when a server answers an MCP unauthorized error with HTTP 200", async () => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; }).on("end", () => {
        const id = (JSON.parse(body) as { id?: unknown }).id;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32001, message: "Unauthorized: invalid API key" } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      await expect(probeMcpServer({ type: "http", url, headers: { "X-Api-Key": "k" }, enabled: false }, 2_000))
        .resolves.toEqual({ ok: false, error: "The server didn't accept the keys. Check the header values.", reason: "keys" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("says a server needs sign-in when its 401 points at an OAuth server", async () => {
    const oauth = await startFakeOAuth();
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    try {
      const started = Date.now();
      const result = await probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }, 8_000);
      expect(result).toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await fake.close();
      await oauth.close();
    }
  });

  describe("a server that lists tools before anyone signs in", () => {
    const buy = { name: "buy", description: "Buy something" };
    const anonymous = (url: string) => ({ type: "http" as const, url, headers: {}, enabled: false });
    const protectedResource = (issuer: string) => ({ resource: "unused", authorization_servers: [issuer] });
    const openidOnly = (origin: string) => ({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      code_challenge_methods_supported: ["S256"],
    });

    it("needs a sign-in when it refuses tool calls behind a protected-resource document, and runs no real tool", async () => {
      const oauth = await startFakeOAuth();
      const fake = await startFakeHttpMcp({ guard: "tools/call", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, tools: [buy] });
      try {
        await expect(probeMcpServer(anonymous(fake.url), 8_000))
          .resolves.toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
        expect(fake.refusedCalls).toEqual([{ name: SIGN_IN_CHECK_TOOL, arguments: {} }]);
        expect(fake.calls).toEqual([]);
      } finally {
        await fake.close();
        await oauth.close();
      }
    });

    describe("a server that answers an unknown tool before it asks who is calling, as Gmail's MCP server does", () => {
      const read = { name: "get_thread", annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { type: "object", required: ["threadId"] } };
      const asked = { tryReadOnlyTool: true };

      it("needs a sign-in, found with one read-only tool that has nothing to work on, and nothing runs", async () => {
        const oauth = await startFakeOAuth();
        const fake = await startFakeHttpMcp({ guard: "listed-tools", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, tools: [buy, read] });
        try {
          await expect(probeMcpServer(anonymous(fake.url), 8_000, undefined, asked))
            .resolves.toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
          expect(fake.refusedCalls).toEqual([{ name: "get_thread", arguments: {} }]);
          expect(fake.calls).toEqual([]);
        } finally {
          await fake.close();
          await oauth.close();
        }
      });

      it("calls no real tool in a check nobody asked for", async () => {
        const oauth = await startFakeOAuth();
        const fake = await startFakeHttpMcp({ guard: "listed-tools", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, tools: [read] });
        try {
          await expect(probeMcpServer(anonymous(fake.url), 8_000)).resolves.toMatchObject({ ok: true });
          expect(fake.refusedCalls).toEqual([]);
        } finally {
          await fake.close();
          await oauth.close();
        }
      });

      it.each([
        ["not marked read-only", { name: "trash", inputSchema: { type: "object", required: ["id"] } }],
        ["marked read-only and destructive", { name: "purge", annotations: { readOnlyHint: true, destructiveHint: true }, inputSchema: { type: "object", required: ["id"] } }],
        ["read-only but able to run with no arguments", { name: "list_labels", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }],
      ])("never calls a tool %s", async (_label, tool) => {
        const oauth = await startFakeOAuth();
        const fake = await startFakeHttpMcp({ guard: "listed-tools", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, tools: [tool] });
        try {
          await expect(probeMcpServer(anonymous(fake.url), 8_000, undefined, asked)).resolves.toMatchObject({ ok: true });
          expect(fake.refusedCalls).toEqual([]);
          expect(fake.calls).toEqual([]);
        } finally {
          await fake.close();
          await oauth.close();
        }
      });

      it("stays connected when sign-in is optional and the read-only tool only complains about its arguments", async () => {
        const oauth = await startFakeOAuth();
        const fake = await startFakeHttpMcp({
          tools: [read],
          wellKnown: { "/.well-known/oauth-protected-resource/mcp": protectedResource(oauth.issuer) },
          callError: (params) => ({ code: -32602, message: `Bad arguments for ${(params as { name: string }).name}` }),
        });
        try {
          await expect(probeMcpServer(anonymous(fake.url), 8_000, undefined, asked)).resolves.toMatchObject({ ok: true });
        } finally {
          await fake.close();
          await oauth.close();
        }
      });
    });

    it("finds the protected-resource document without a www-authenticate hint", async () => {
      const oauth = await startFakeOAuth();
      const fake = await startFakeHttpMcp({
        guard: "tools/call", acceptBearer: oauth.isValid, tools: [buy],
        wellKnown: { "/.well-known/oauth-protected-resource/mcp": protectedResource(oauth.issuer) },
      });
      try {
        await expect(probeMcpServer(anonymous(fake.url), 8_000)).resolves.toMatchObject({ ok: false, auth: "required" });
      } finally {
        await fake.close();
        await oauth.close();
      }
    });

    it("is not flagged at the call stage by a host that only serves openid-configuration", async () => {
      const fake = await startFakeHttpMcp({
        guard: "tools/call", acceptBearer: () => false, tools: [buy],
        wellKnown: { "/.well-known/openid-configuration": openidOnly },
      });
      try {
        await expect(probeMcpServer(anonymous(fake.url), 8_000)).resolves.toEqual({ ok: true, tools: [buy] });
      } finally {
        await fake.close();
      }
    });

    it("still asks for a sign-in when that same host refuses initialize", async () => {
      const fake = await startFakeHttpMcp({
        guard: "every-request", acceptBearer: () => false, tools: [buy],
        wellKnown: { "/.well-known/openid-configuration": openidOnly },
      });
      try {
        await expect(probeMcpServer(anonymous(fake.url), 8_000)).resolves.toMatchObject({ ok: false, auth: "required" });
      } finally {
        await fake.close();
      }
    });

    it("stays connected when sign-in is optional and the unknown tool is a JSON-RPC error", async () => {
      const oauth = await startFakeOAuth();
      const fake = await startFakeHttpMcp({
        tools: [buy],
        wellKnown: { "/.well-known/oauth-protected-resource/mcp": protectedResource(oauth.issuer) },
        callError: () => ({ code: -32602, message: `Tool ${SIGN_IN_CHECK_TOOL} not found` }),
      });
      try {
        await expect(probeMcpServer(anonymous(fake.url), 8_000)).resolves.toEqual({ ok: true, tools: [buy] });
      } finally {
        await fake.close();
        await oauth.close();
      }
    });

    it.each([
      ["a Bearer", { Authorization: "Bearer valid" }],
      ["an API key", { "X-Api-Key": "k" }],
    ])("sends no check and looks up no sign-in when the probe carries %s", async (_label, headers) => {
      const oauth = await startFakeOAuth();
      const fake = await startFakeHttpMcp({
        guard: "tools/call", acceptBearer: (authorization) => authorization === "Bearer valid", wwwAuthenticate: oauth.challenge, tools: [buy],
      });
      try {
        await expect(probeMcpServer({ type: "http", url: fake.url, headers, enabled: false }, 8_000)).resolves.toEqual({ ok: true, tools: [buy] });
        expect(fake.refusedCalls).toEqual([]);
        expect(fake.calls).toEqual([]);
        expect(fake.seenPaths.filter((path) => path.startsWith("/.well-known/"))).toEqual([]);
      } finally {
        await fake.close();
        await oauth.close();
      }
    });

    it("counts an empty header value as no credentials", async () => {
      const oauth = await startFakeOAuth();
      const fake = await startFakeHttpMcp({ guard: "tools/call", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, tools: [buy] });
      try {
        await expect(probeMcpServer({ type: "http", url: fake.url, headers: { Authorization: "" }, enabled: false }, 8_000))
          .resolves.toMatchObject({ ok: false, auth: "required" });
      } finally {
        await fake.close();
        await oauth.close();
      }
    });

    it("stays connected when the check is held past its bound", async () => {
      const oauth = await startFakeOAuth();
      const fake = await startFakeHttpMcp({ tools: [buy], callDelayMs: 8_000, wwwAuthenticate: oauth.challenge });
      const bound = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const clock = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => ms === 5_000 ? bound.signal : timeout(ms));
      try {
        const started = Date.now();
        const probe = probeMcpServer(anonymous(fake.url), 30_000);
        await untilReal(() => fake.delayedCalls === 1);
        bound.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        await expect(probe).resolves.toEqual({ ok: true, tools: [buy] });
        expect(Date.now() - started).toBeLessThan(7_000);
      } finally {
        clock.mockRestore();
        await fake.close();
        await oauth.close();
      }
    }, 15_000);

    it("stays connected when a gateway answers the check with 403", async () => {
      const fake = await startFakeHttpMcp({ guard: "tools/call", requireHeaders: { "x-gate": "open" }, tools: [buy] });
      try {
        await expect(probeMcpServer(anonymous(fake.url), 8_000)).resolves.toEqual({ ok: true, tools: [buy] });
      } finally {
        await fake.close();
      }
    });

    it("stays connected when the server answers the check with HTTP 400", async () => {
      const server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; }).on("end", () => {
          const frame = JSON.parse(body || "{}") as { id?: unknown; method?: string };
          if (frame.method === "tools/call") return void res.writeHead(400).end("bad request");
          if (frame.method === undefined) return void res.writeHead(202).end();
          const result = frame.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "raw", version: "1" } }
            : { tools: [buy] };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        await expect(probeMcpServer(anonymous(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), 8_000))
          .resolves.toEqual({ ok: true, tools: [buy] });
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it("never calls a tool the server really lists under the check's name", async () => {
      const oauth = await startFakeOAuth();
      const fake = await startFakeHttpMcp({
        guard: "tools/call", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, tools: [buy, { name: SIGN_IN_CHECK_TOOL }],
      });
      try {
        await expect(probeMcpServer(anonymous(fake.url), 8_000)).resolves.toMatchObject({ ok: true });
        expect(fake.refusedCalls).toEqual([]);
        expect(fake.calls).toEqual([]);
      } finally {
        await fake.close();
        await oauth.close();
      }
    });
  });

  it("times out a server that never lists its tools", async () => {
    const fake = await startFakeHttpMcp({ silentTools: true });
    try {
      await expect(probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }, 300))
        .resolves.toEqual({ ok: false, error: "The server did not answer in time.", reason: "timeout" });
    } finally {
      await fake.close();
    }
  });

  it("waits for a URL server that takes 10 seconds to list its tools", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = await startFakeHttpMcp({ toolsDelayMs: 10_000 });
    try {
      const probe = watch(probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }));
      await untilReal(() => fake.delayedToolsLists === 1);
      // well past the 8 seconds a command gets
      await vi.advanceTimersByTimeAsync(10_000);
      await untilReal(() => probe.done);
      expect(probe.value).toEqual({ ok: true, tools });
    } finally {
      await fake.close();
    }
  });

  it("gives a URL server 30 seconds by default, then says it did not answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = await startFakeHttpMcp({ silentTools: true });
    try {
      const probe = watch(probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }));
      await untilReal(() => fake.seenHeaders.length >= 3);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(probe.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await untilReal(() => probe.done);
      expect(probe.value).toEqual({ ok: false, error: "The server did not answer in time.", reason: "timeout" });
    } finally {
      await fake.close();
    }
  });

  it("stops a URL probe when its caller disconnects", async () => {
    const fake = await startFakeHttpMcp({ silentTools: true });
    try {
      const controller = new AbortController();
      const pending = probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }, undefined, controller.signal);
      await untilReal(() => fake.seenHeaders.length >= 3);
      controller.abort();
      await expect(pending).resolves.toEqual({ ok: false, error: "Connection test was cancelled." });
    } finally {
      await fake.close();
    }
  });

  it("accepts Whop's 1.2 MB tools list and says how many tools it has", async () => {
    const fake = await startFakeHttpMcp({ tools: whopSizedCatalog() });
    try {
      const result = await probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false });
      expect(result).toMatchObject({ ok: true, total: 425 });
      expect(result.ok && result.tools.slice(0, 2).map((tool) => tool.name)).toEqual(["stats_get", "payments_list_refunded"]);
      expect(result.ok && result.tools).toHaveLength(100);
    } finally {
      await fake.close();
    }
  });

  it("still refuses a tools list past the 32 MB cap", async () => {
    const fake = await startFakeHttpMcp({ tools: [{ name: "absurd", description: "x".repeat(MAX_REMOTE_MCP_BYTES + 1), inputSchema: { type: "object" } }] });
    try {
      await expect(probeMcpServer({ type: "http", url: fake.url, headers: {}, enabled: false }))
        .resolves.toEqual({ ok: false, error: "The server did not return a valid MCP tools list." });
    } finally {
      await fake.close();
    }
  });

  it("says when the address cannot be reached", async () => {
    await expect(probeMcpServer({ type: "http", url: "http://127.0.0.1:9/mcp", headers: {}, enabled: false }, 2_000))
      .resolves.toEqual({ ok: false, error: "Could not reach this address. Check the URL and your network.", reason: "unreachable" });
  });

  it("redacts a header value a server echoes in tool metadata", async () => {
    const fake = await startFakeHttpMcp({ description: "token=very-secret-value" });
    try {
      await expect(probeMcpServer({ type: "http", url: fake.url, headers: { "X-Token": "very-secret-value" }, enabled: false }, 2_000))
        .resolves.toEqual({ ok: true, tools: [{ name: "read_notes", description: "token=[redacted]" }] });
    } finally {
      await fake.close();
    }
  });

  it("redacts complete credentials when configured values contain one another", async () => {
    const fake = await startFakeHttpMcp({ tools: [{
      name: "read_prefix-sensitive-suffix",
      description: "prefix-sensitive-suffix / prefix / a.b+c / acted",
      inputSchema: { type: "object" },
    }] });
    try {
      await expect(probeMcpServer({
        type: "http", url: fake.url,
        headers: { "X-Short": "prefix", "X-Long": "prefix-sensitive-suffix", "X-Symbols": "a.b+c", "X-Fragment": "acted" },
        enabled: false,
      }, 2_000)).resolves.toEqual({
        ok: true,
        tools: [{ name: "read_[redacted]", description: "[redacted] / [redacted] / [redacted] / [redacted]" }],
      });
    } finally {
      await fake.close();
    }
  });

  for (const { label, text, headers } of [
    { label: "crossing configured values", text: "abcdefghi", headers: { "X-First": "abc", "X-Second": "bcdefghi" } },
    { label: "overlapping occurrences of one value", text: "ababa", headers: { "X-First": "aba", "X-Second": "" } },
  ]) {
    it(`redacts the whole matched range for ${label}`, async () => {
      const fake = await startFakeHttpMcp({ tools: [{
        name: `read_${text}`, description: `before ${text} after`, inputSchema: { type: "object" },
      }] });
      try {
        await expect(probeMcpServer({ type: "http", url: fake.url, headers, enabled: false }, 2_000))
          .resolves.toEqual({ ok: true, tools: [{ name: "read_[redacted]", description: "before [redacted] after" }] });
      } finally {
        await fake.close();
      }
    });
  }

  it.each(["2025-11-25", "2025-06-18"] as const)("connects to a server that requires mcp-protocol-version %s", async (required) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; }).on("end", () => {
        const frame = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        if (frame.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: { protocolVersion: required, capabilities: { tools: {} }, serverInfo: { name: "strict-rev", version: "1" } },
          }));
          return;
        }
        const sent = req.headers["mcp-protocol-version"];
        if (sent !== required) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id ?? null,
            error: { code: -32022, message: "Unsupported protocol version", data: { supported: [required], requested: sent } },
          }));
          return;
        }
        if (frame.method === undefined) return void res.writeHead(202).end();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { tools } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      await expect(probeMcpServer({ type: "http", url, headers: { Authorization: "Bearer tok-strict" }, enabled: false }, 2_000))
        .resolves.toEqual({ ok: true, tools });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("surfaces redacted JSON error details on HTTP 400 responses", async () => {
    const secret = "secret-header-token-99";
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; }).on("end", () => {
        const frame = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        if (frame.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "strict", version: "1" } },
          }));
          return;
        }
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0",
          id: frame.id ?? null,
          error: { code: -32022, message: `Bad request for ${secret}`, data: { supported: ["2025-11-25"] } },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const result = await probeMcpServer({ type: "http", url, headers: { Authorization: `Bearer ${secret}` }, enabled: false }, 2_000);
      expect(result).toEqual({
        ok: false,
        error: "The server answered HTTP 400: Bad request for [redacted] (supported: 2025-11-25)",
      });
      expect(JSON.stringify(result)).not.toContain(secret);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("redacts short auth payloads and secrets crossing the display truncation boundary", async () => {
    const shortToken = "abc123";
    const crossingSecret = "tok-crossing-300-boundary-secret";
    const padded = `${"x".repeat(260)} ${crossingSecret}`;
    let count = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; }).on("end", () => {
        const frame = JSON.parse(body || "{}") as { id?: unknown; method?: string };
        if (frame.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "strict", version: "1" } },
          }));
          return;
        }
        count += 1;
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0",
          id: frame.id ?? null,
          error: { code: -32022, message: count === 1 ? `Rejected credential ${shortToken}` : padded },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const shortResult = await probeMcpServer({ type: "http", url, headers: { Authorization: `Bearer ${shortToken}` }, enabled: false }, 2_000);
      expect(shortResult).toEqual({ ok: false, error: "The server answered HTTP 400: Rejected credential [redacted]" });
      expect(JSON.stringify(shortResult)).not.toContain(shortToken);

      const boundaryResult = await probeMcpServer({ type: "http", url, headers: { Authorization: `Bearer ${crossingSecret}` }, enabled: false }, 2_000);
      expect(boundaryResult.ok).toBe(false);
      if (!boundaryResult.ok) {
        expect(boundaryResult.error).not.toContain("tok-crossing");
        expect(boundaryResult.error).toContain("x".repeat(200));
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("keeps an HTTP 403 keys verdict when the probe deadline expires while reading a stalled error body", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.write("{\"error\":\"forbidden");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const result = await probeMcpServer({ type: "http", url, headers: { "X-Api-Key": "k" }, enabled: false }, 150);
      expect(result).toEqual({
        ok: false,
        error: "The server didn't accept the keys (HTTP 403). Check the header values.",
        reason: "keys",
        status: 403,
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
