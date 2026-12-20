import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import {
  ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS,
  ANTIGRAVITY_MCP_STEADY_POLL_DELAY_MS,
  antigravityMcpPollDelayMs,
  extractAntigravityLogPort,
  extractLogFileArg,
  readAntigravityProfileMcpNames,
  waitForAntigravityProfileMcpServers,
} from "./antigravity-mcp-ready.ts";

const scratch: string[] = [];
const servers: Server[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-ag-mcp-ready-"));
  scratch.push(dir);
  return dir;
}

async function startServer(
  handler: (req: IncomingMessage, body: string) => { status?: number; body?: string; hang?: boolean },
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const reply = handler(req, raw);
      if (reply.hang) return;
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(reply.body ?? "{}");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function logLineForPort(port: number, crlf = false): string {
  return `I1219 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${port} for HTTP${crlf ? "\r\n" : "\n"}`;
}

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("readAntigravityProfileMcpNames", () => {
  it("returns enabled servers from profile mcp_config.json and skips disabled ones", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(
      join(profile, "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          alpha: { command: "node" },
          off: { command: "node", disabled: true },
          beta: { command: "python", disabled: false },
        },
      }),
    );

    await expect(readAntigravityProfileMcpNames(profile)).resolves.toEqual(["alpha", "beta"]);
  });

  it("returns empty list when profile config is missing or malformed", async () => {
    const missing = tempDir();
    await expect(readAntigravityProfileMcpNames(missing)).resolves.toEqual([]);

    const broken = tempDir();
    mkdirSync(join(broken, "config"), { recursive: true });
    writeFileSync(join(broken, "config", "mcp_config.json"), "{not-json");
    await expect(readAntigravityProfileMcpNames(broken)).resolves.toEqual([]);
  });

  it("discovers loaded plugins lexicographically with manifest precedence, BOM, and config overrides", async () => {
    const profile = tempDir();
    const configDir = join(profile, "config");
    const pluginsDir = join(configDir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(
      join(configDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { rootSrv: { command: "x" } } }),
    );
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        plugins: {
          "b-forced-off": { enabled: false },
          "c-forced-on": { enabled: true },
        },
      }),
    );

    const addPlugin = (
      name: string,
      files: Record<string, string>,
      mcpServers: Record<string, unknown> = { srv: { command: "x" } },
    ) => {
      const dir = join(pluginsDir, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "mcp_config.json"), JSON.stringify({ mcpServers }));
      for (const [rel, content] of Object.entries(files)) {
        const target = join(dir, rel);
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, content);
      }
    };

    // Valid UTF-8 BOM manifest in highest-precedence path
    addPlugin(
      "a-bom",
      { ".antigravity-plugin/plugin.json": `\uFEFF${JSON.stringify({ name: "a-bom" })}` },
      { fast: { command: "x" }, muted: { command: "x", disabled: true } },
    );
    // Disabled via config.json override even though manifest is enabled
    addPlugin("b-forced-off", { "plugin.json": JSON.stringify({ name: "b-forced-off" }) });
    // Enabled via config.json override even though manifest has disabled: true
    addPlugin("c-forced-on", { ".gemini-plugin/plugin.json": JSON.stringify({ name: "c-forced-on", disabled: true }) });
    // First manifest present fails to parse -> plugin must be skipped even though lower-precedence plugin.json is valid
    addPlugin("d-bad-first", {
      ".antigravity-plugin/plugin.json": "{broken",
      "plugin.json": JSON.stringify({ name: "d-bad-first" }),
    });
    // First manifest present has disabled: true -> does not fall through to lower-precedence enabled plugin.json
    addPlugin("e-disabled-first", {
      ".antigravity-plugin/plugin.json": JSON.stringify({ disabled: true }),
      "plugin.json": JSON.stringify({ disabled: false }),
    });
    // Missing manifest -> skipped
    addPlugin("f-no-manifest", {});
    // Plain file inside plugins/ -> ignored
    writeFileSync(join(pluginsDir, "not-a-dir.json"), "{}");

    // Symlinked plugin directory -> followed
    const externalPlugin = join(tempDir(), "linked-plugin");
    mkdirSync(externalPlugin, { recursive: true });
    writeFileSync(join(externalPlugin, "plugin.json"), JSON.stringify({ name: "z-linked" }));
    writeFileSync(join(externalPlugin, "mcp_config.json"), JSON.stringify({ mcpServers: { ext: { command: "x" } } }));
    symlinkSync(externalPlugin, join(pluginsDir, "z-linked"));

    await expect(readAntigravityProfileMcpNames(profile)).resolves.toEqual([
      "rootSrv",
      "a-bom_fast",
      "c-forced-on_srv",
      "z-linked_ext",
    ]);
  });
});

describe("extractAntigravityLogPort", () => {
  it("extracts valid ports with LF or CRLF line endings", () => {
    expect(extractAntigravityLogPort(logLineForPort(43210, false))).toBe(43210);
    expect(extractAntigravityLogPort(`boot\r\n${logLineForPort(8080, true)}tail\r\n`)).toBe(8080);
  });

  it("rejects out-of-range ports and non-matching lines", () => {
    expect(extractAntigravityLogPort(logLineForPort(0))).toBeNull();
    expect(extractAntigravityLogPort(logLineForPort(65_536))).toBeNull();
    expect(extractAntigravityLogPort("W1219 12:00:00 server.go:1] Language server listening on random port at 1234 for HTTP\n")).toBeNull();
    expect(extractAntigravityLogPort("no port here")).toBeNull();
  });
});

describe("extractLogFileArg", () => {
  it("extracts --log-file from argv arrays and handles missing values", () => {
    expect(extractLogFileArg(["agy", "acp", "--log-file", "/tmp/a.log"])).toBe("/tmp/a.log");
    expect(extractLogFileArg(["bwrap", "--", "agy", "acp", "--log-file=/tmp/b.log"])).toBe("/tmp/b.log");
    expect(extractLogFileArg(["agy", "acp", "--log-file"])).toBeNull();
    expect(extractLogFileArg(["agy", "acp", "--log-file="])).toBeNull();
    expect(extractLogFileArg(["agy", "acp"])).toBeNull();
    expect(extractLogFileArg(undefined)).toBeNull();
  });
});

describe("antigravityMcpPollDelayMs", () => {
  it("uses early backoff ticks before settling to steady 250ms cadence", () => {
    const delays = Array.from({ length: 8 }, (_, index) => antigravityMcpPollDelayMs(index));
    expect(delays).toEqual([
      ...ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS,
      ANTIGRAVITY_MCP_STEADY_POLL_DELAY_MS,
      ANTIGRAVITY_MCP_STEADY_POLL_DELAY_MS,
    ]);
  });
});

describe("waitForAntigravityProfileMcpServers", () => {
  it("returns immediately without reading logs or polling when no profile MCP servers exist", async () => {
    const profile = tempDir();
    const fetchSpy = vi.fn<typeof fetch>();
    await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile: join(profile, "missing.log"),
      fetchImpl: fetchSpy,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("polls GetMcpServerStates until all expected profile and plugin servers reach terminal states", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config", "plugins", "plug"), { recursive: true });
    writeFileSync(
      join(profile, "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { one: { command: "x" }, two: { command: "x" } } }),
    );
    writeFileSync(join(profile, "config", "plugins", "plug", "plugin.json"), JSON.stringify({ name: "plug" }));
    writeFileSync(
      join(profile, "config", "plugins", "plug", "mcp_config.json"),
      JSON.stringify({ mcpServers: { three: { command: "x" } } }),
    );

    const seen: Array<{ method?: string; url?: string; connectVersion?: string; contentType?: string; body: string }> = [];
    let poll = 0;
    const server = await startServer((req, body) => {
      seen.push({
        method: req.method,
        url: req.url,
        connectVersion: String(req.headers["connect-protocol-version"] ?? ""),
        contentType: String(req.headers["content-type"] ?? ""),
        body,
      });
      poll += 1;
      if (poll === 1) return { body: "{}" };
      if (poll === 2) {
        return {
          body: JSON.stringify({
            states: [
              { spec: { serverName: "one" }, status: "MCP_SERVER_STATUS_READY" },
              { spec: { serverName: "two" }, status: "MCP_SERVER_STATUS_PENDING" },
              { spec: { serverName: "plug_three" }, status: "MCP_SERVER_STATUS_PENDING" },
            ],
          }),
        };
      }
      return {
        body: JSON.stringify({
          states: [
            { spec: { serverName: "one" }, status: "MCP_SERVER_STATUS_READY" },
            { spec: { serverName: "two" }, status: "MCP_SERVER_STATUS_ERROR" },
            { spec: { serverName: "plug_three" }, status: "MCP_SERVER_STATUS_DISABLED_BY_ADMIN" },
          ],
        }),
      };
    });

    const logFile = join(profile, "acp.log");
    // Delay log creation slightly to exercise early log-port retry.
    setTimeout(() => writeFileSync(logFile, logLineForPort(server.port)), 35);

    await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile,
      timeoutMs: 3_000,
    });

    expect(seen).toHaveLength(3);
    expect(seen[0]).toEqual({
      method: "POST",
      url: "/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
      connectVersion: "1",
      contentType: "application/json",
      body: "{}",
    });
  });

  it("fails open immediately on HTTP non-2xx, invalid JSON, malformed payload, or connection refused", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));

    for (const reply of [
      { status: 500, body: "boom" },
      { status: 200, body: "{bad-json" },
      { status: 200, body: JSON.stringify({ states: "not-an-array" }) },
    ]) {
      let calls = 0;
      const server = await startServer(() => {
        calls += 1;
        return reply;
      });
      const logFile = join(profile, `acp-${server.port}.log`);
      writeFileSync(logFile, logLineForPort(server.port));
      await waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile, timeoutMs: 2_000 });
      expect(calls).toBe(1);
      await server.close();
    }

    // Connection refused on closed port fails open without hanging.
    const closed = await startServer(() => ({ body: "{}" }));
    const closedPort = closed.port;
    await closed.close();
    const closedLog = join(profile, "closed.log");
    writeFileSync(closedLog, logLineForPort(closedPort));
    const startedAt = Date.now();
    await waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: closedLog, timeoutMs: 2_000 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("fails open on missing log file, timeout, or caller abort", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));

    // Missing log file bounded by timeoutMs
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: join(profile, "never-created.log"),
        timeoutMs: 80,
      }),
    ).resolves.toBeUndefined();

    // Hanging server bounded by timeoutMs
    const hanging = await startServer(() => ({ hang: true }));
    const hangLog = join(profile, "hang.log");
    writeFileSync(hangLog, logLineForPort(hanging.port));
    const hangStart = Date.now();
    await waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: hangLog, timeoutMs: 120 });
    expect(Date.now() - hangStart).toBeLessThan(1_000);

    // Abort mid-poll resolves immediately
    let polls = 0;
    const abortController = new AbortController();
    const pending = await startServer(() => {
      polls += 1;
      if (polls === 1) setTimeout(() => abortController.abort(), 15);
      return { body: JSON.stringify({ states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_PENDING" }] }) };
    });
    const pendingLog = join(profile, "pending.log");
    writeFileSync(pendingLog, logLineForPort(pending.port));
    const abortStart = Date.now();
    await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile: pendingLog,
      timeoutMs: 5_000,
      signal: abortController.signal,
    });
    expect(polls).toBeGreaterThanOrEqual(1);
    expect(Date.now() - abortStart).toBeLessThan(1_000);
  });
});
