import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import { TurnNotStartedError, type ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { createAcpDriver } from "./acp/core.ts";
import {
  ANTIGRAVITY_CONFIG_MAX_BYTES,
  ANTIGRAVITY_LOG_MAX_BYTES,
  ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS,
  ANTIGRAVITY_MCP_STEADY_POLL_DELAY_MS,
  antigravityMcpPollDelayMs,
  confineAntigravityLogFile,
  ensureAntigravityLogDirectory,
  extractAntigravityLogPort,
  extractLogFileArg,
  onChildProcessEnded,
  prepareAntigravityLogFile,
  prepareAntigravityMcpLogArgs,
  readAntigravityProfileMcpNames,
  removeConfinedAntigravityLogFile,
  waitForAntigravityProfileMcpServers,
} from "./antigravity-mcp-ready.ts";

const scratch: string[] = [];
const servers: Server[] = [];
const driverInstances: ProviderInstance[] = [];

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

const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

async function createConfinedLogPath(profile: string): Promise<string> {
  const logFile = await prepareAntigravityLogFile(profile);
  if (!logFile) throw new Error("Expected confined Antigravity log path");
  return logFile;
}

afterEach(async () => {
  while (driverInstances.length) await driverInstances.pop()!.dispose();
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
    symlinkSync(externalPlugin, join(pluginsDir, "z-linked"), DIR_LINK_TYPE);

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

    const logFile = await createConfinedLogPath(profile);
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
      const logFile = await createConfinedLogPath(profile);
      writeFileSync(logFile, logLineForPort(server.port));
      await waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile, timeoutMs: 2_000 });
      expect(calls).toBe(1);
      await server.close();
    }

    const closed = await startServer(() => ({ body: "{}" }));
    const closedPort = closed.port;
    await closed.close();
    const closedLog = await createConfinedLogPath(profile);
    writeFileSync(closedLog, logLineForPort(closedPort));
    const startedAt = Date.now();
    await waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: closedLog, timeoutMs: 2_000 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("cancels the response body on non-2xx responses", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(43210));

    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetchSpy = vi.fn<typeof fetch>().mockResolvedValue({
      ok: false,
      status: 503,
      body: { cancel } as unknown as ReadableStream<Uint8Array>,
    } as Response);

    await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile,
      timeoutMs: 2_000,
      fetchImpl: fetchSpy,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("fails open on missing log file, timeout, or caller abort", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));

    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: await createConfinedLogPath(profile),
        timeoutMs: 80,
      }),
    ).resolves.toBeUndefined();

    const hanging = await startServer(() => ({ hang: true }));
    const hangLog = await createConfinedLogPath(profile);
    writeFileSync(hangLog, logLineForPort(hanging.port));
    const hangStart = Date.now();
    await waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: hangLog, timeoutMs: 120 });
    expect(Date.now() - hangStart).toBeLessThan(1_000);

    let polls = 0;
    const abortController = new AbortController();
    const pending = await startServer(() => {
      polls += 1;
      if (polls === 1) setTimeout(() => abortController.abort(), 15);
      return { body: JSON.stringify({ states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_PENDING" }] }) };
    });
    const pendingLog = await createConfinedLogPath(profile);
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

  it("rejects symlinked logs directory on create, confine, read, and delete", async () => {
    const profile = tempDir();
    const outside = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { s: { command: "x" } } }));
    mkdirSync(join(profile, "antigravity-acp"), { recursive: true });
    symlinkSync(outside, join(profile, "antigravity-acp", "logs"), DIR_LINK_TYPE);

    const fileName = `acp-${randomUUID()}.log`;
    const outsideFile = join(outside, fileName);
    writeFileSync(outsideFile, logLineForPort(43210));
    const viaLink = join(profile, "antigravity-acp", "logs", fileName);

    await expect(ensureAntigravityLogDirectory(profile)).resolves.toBeNull();
    await expect(prepareAntigravityLogFile(profile)).resolves.toBeNull();
    await expect(confineAntigravityLogFile(profile, viaLink)).resolves.toBeNull();

    const fetchSpy = vi.fn<typeof fetch>();
    await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile: viaLink,
      timeoutMs: 2_000,
      fetchImpl: fetchSpy,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(removeConfinedAntigravityLogFile(profile, viaLink)).resolves.toBe(false);
    expect(existsSync(outsideFile)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("tightens logs directory permissions to 0700 and rejects symlinked log files", async () => {
    const profile = tempDir();
    const outside = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { s: { command: "x" } } }));

    const logsDir = join(profile, "antigravity-acp", "logs");
    mkdirSync(logsDir, { recursive: true, mode: 0o755 });
    chmodSync(logsDir, 0o755);

    const verifiedDir = await ensureAntigravityLogDirectory(profile);
    expect(verifiedDir).not.toBeNull();
    expect(statSync(verifiedDir!).mode & 0o777).toBe(0o700);

    const outsideLog = join(outside, "secret.log");
    writeFileSync(outsideLog, logLineForPort(43210));
    const linkedLog = join(verifiedDir!, `acp-${randomUUID()}.log`);
    symlinkSync(outsideLog, linkedLog, "file");

    const fetchSpy = vi.fn<typeof fetch>();
    await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile: linkedLog,
      timeoutMs: 2_000,
      fetchImpl: fetchSpy,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(removeConfinedAntigravityLogFile(profile, linkedLog)).resolves.toBe(false);
    expect(existsSync(outsideLog)).toBe(true);
  });

  it("rejects out-of-profile and unexpected-basename --log-file paths", async () => {
    const profile = tempDir();
    const outside = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { s: { command: "x" } } }));
    const verifiedDir = await ensureAntigravityLogDirectory(profile);
    expect(verifiedDir).not.toBeNull();

    const outsideLog = join(outside, `acp-${randomUUID()}.log`);
    writeFileSync(outsideLog, logLineForPort(43210));
    const wrongName = join(verifiedDir!, "not-a-uuid.log");
    writeFileSync(wrongName, logLineForPort(43210));
    const traversalSameDir = `${verifiedDir!}${sep}..${sep}logs${sep}acp-${randomUUID()}.log`;
    const traversalEscape = `${verifiedDir!}${sep}..${sep}acp-${randomUUID()}.log`;

    const fetchSpy = vi.fn<typeof fetch>();
    for (const candidate of [outsideLog, wrongName, traversalSameDir, traversalEscape, "relative.log"]) {
      await expect(confineAntigravityLogFile(profile, candidate)).resolves.toBeNull();
      await waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: candidate,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      });
      await expect(removeConfinedAntigravityLogFile(profile, candidate)).resolves.toBe(false);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(outsideLog)).toBe(true);
    expect(existsSync(wrongName)).toBe(true);
  });

  it("reads oversized log files only up to the 256 KiB cap", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { s: { command: "x" } } }));

    let polls = 0;
    const server = await startServer(() => {
      polls += 1;
      return { body: JSON.stringify({ states: [{ spec: { serverName: "s" }, status: "MCP_SERVER_STATUS_READY" }] }) };
    });

    const padding = "x".repeat(ANTIGRAVITY_LOG_MAX_BYTES + 8_192);

    const topLog = await createConfinedLogPath(profile);
    writeFileSync(topLog, `${logLineForPort(server.port)}${padding}`);
    await waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: topLog, timeoutMs: 2_000 });
    expect(polls).toBe(1);

    const tailLog = await createConfinedLogPath(profile);
    writeFileSync(tailLog, `${padding}\n${logLineForPort(server.port)}`);
    const fetchSpy = vi.fn<typeof fetch>();
    await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile: tailLog,
      timeoutMs: 2_000,
      fetchImpl: fetchSpy,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("onChildProcessEnded", () => {
  class FakeChild extends EventEmitter {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    constructor(exitCode: number | null = null, signalCode: NodeJS.Signals | null = null) {
      super();
      this.exitCode = exitCode;
      this.signalCode = signalCode;
    }
  }

  it("fires immediately for already-signalled children even when exitCode is null", async () => {
    const profile = tempDir();
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, "log");

    const signalled = new FakeChild(null, "SIGTERM");
    const abort = new AbortController();
    let cleanupDone: Promise<boolean> | undefined;

    onChildProcessEnded(signalled, () => abort.abort());
    onChildProcessEnded(signalled, () => {
      cleanupDone = removeConfinedAntigravityLogFile(profile, logFile);
    });

    expect(abort.signal.aborted).toBe(true);
    expect(signalled.listenerCount("exit")).toBe(0);
    expect(signalled.listenerCount("error")).toBe(0);
    await expect(cleanupDone).resolves.toBe(true);
    expect(existsSync(logFile)).toBe(false);
  });

  it("fires once and detaches both exit and error listeners on error, exit, or manual detach", () => {
    const onErrorChild = new FakeChild();
    const onErrorCb = vi.fn();
    onChildProcessEnded(onErrorChild, onErrorCb);
    expect(onErrorChild.listenerCount("exit")).toBe(1);
    expect(onErrorChild.listenerCount("error")).toBe(1);
    onErrorChild.emit("error", new Error("ENOENT"));
    onErrorChild.emit("exit", null, "SIGKILL");
    expect(onErrorCb).toHaveBeenCalledTimes(1);
    expect(onErrorChild.listenerCount("exit")).toBe(0);
    expect(onErrorChild.listenerCount("error")).toBe(0);

    const onExitChild = new FakeChild();
    const onExitCb = vi.fn();
    onChildProcessEnded(onExitChild, onExitCb);
    onExitChild.emit("exit", null, "SIGTERM");
    expect(onExitCb).toHaveBeenCalledTimes(1);
    expect(onExitChild.listenerCount("exit")).toBe(0);
    expect(onExitChild.listenerCount("error")).toBe(0);

    const detachedChild = new FakeChild();
    const detachedCb = vi.fn();
    const detach = onChildProcessEnded(detachedChild, detachedCb);
    detach();
    expect(detachedChild.listenerCount("exit")).toBe(0);
    expect(detachedChild.listenerCount("error")).toBe(0);
    detachedChild.emit("exit", 0, null);
    expect(detachedCb).not.toHaveBeenCalled();
  });
});

describe("bounded regular-file discovery and lazy spawn ephemeralArgs", () => {
  it("skips FIFO and oversize config or plugin manifests without blocking", async () => {
    const profile = tempDir();
    const configDir = join(profile, "config");
    const oversizePlugin = join(configDir, "plugins", "huge");
    mkdirSync(oversizePlugin, { recursive: true });
    writeFileSync(join(oversizePlugin, "plugin.json"), JSON.stringify({ name: "huge", pad: "x".repeat(ANTIGRAVITY_CONFIG_MAX_BYTES + 1024) }));
    writeFileSync(join(oversizePlugin, "mcp_config.json"), JSON.stringify({ mcpServers: { never: { command: "node" } } }));

    const hugeConfig = join(configDir, "mcp_config.json");
    writeFileSync(hugeConfig, JSON.stringify({ mcpServers: { pad: { command: "x".repeat(ANTIGRAVITY_CONFIG_MAX_BYTES + 1024) } } }));
    await expect(readAntigravityProfileMcpNames(profile, { timeoutMs: 2_000 })).resolves.toEqual([]);

    if (process.platform !== "win32") {
      const fifoProfile = tempDir();
      const fifoConfigDir = join(fifoProfile, "config");
      const fifoPluginDir = join(fifoConfigDir, "plugins", "pipe-plugin", ".antigravity-plugin");
      mkdirSync(fifoPluginDir, { recursive: true });
      execFileSync("mkfifo", [join(fifoConfigDir, "mcp_config.json")]);
      execFileSync("mkfifo", [join(fifoPluginDir, "plugin.json")]);
      // A higher-precedence FIFO manifest must stop loading instead of falling through to plugin.json.
      writeFileSync(join(fifoConfigDir, "plugins", "pipe-plugin", "plugin.json"), JSON.stringify({ name: "pipe-plugin" }));
      writeFileSync(join(fifoConfigDir, "plugins", "pipe-plugin", "mcp_config.json"), JSON.stringify({ mcpServers: { skip: { command: "node" } } }));

      const started = Date.now();
      await expect(readAntigravityProfileMcpNames(fifoProfile, { timeoutMs: 1_000 })).resolves.toEqual([]);
      expect(Date.now() - started).toBeLessThan(800);
    }
  });

  it("fails open immediately when discovery is aborted or its budget is exhausted", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { alpha: { command: "node" } } }));

    const aborted = new AbortController();
    aborted.abort();
    await expect(readAntigravityProfileMcpNames(profile, { signal: aborted.signal })).resolves.toEqual([]);
    await expect(readAntigravityProfileMcpNames(profile, { timeoutMs: 0 })).resolves.toEqual([]);
    await expect(prepareAntigravityMcpLogArgs(profile, { signal: aborted.signal })).resolves.toEqual([]);
    await expect(prepareAntigravityMcpLogArgs(profile, { timeoutMs: 0 })).resolves.toEqual([]);

    const args = await prepareAntigravityMcpLogArgs(profile, { timeoutMs: 2_000 });
    expect(args).toHaveLength(2);
    expect(args[0]).toBe("--log-file");
    expect(await confineAntigravityLogFile(profile, args[1]!)).toBe(args[1]);
  });

  it("invokes ephemeralArgs only on fresh interactive spawns, not pooled reuse or memoryText", async () => {
    if (process.platform === "win32") return;
    ensureDirs();
    const dir = tempDir();
    const script = join(dir, "fake-ephemeral-acp.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-ephem" } });
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ephem", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const exe = join(dir, "fake-ephemeral-acp");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    const ephemeralSpy = vi.fn(async () => ["--log-file", join(dir, "unused.log")]);
    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      resolveCommand: async () => ({ command: exe, ephemeralArgs: ephemeralSpy }),
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
    });
    const instance = await driver.create({
      instanceId: "ephemeral-lazy-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    driverInstances.push(instance);

    const recorder = recordEvents(instance.adapter);
    const first = await instance.adapter.sendTurn({ threadId: "t-ephem", text: "one", cwd: dir });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true });
    expect(ephemeralSpy).toHaveBeenCalledTimes(1);

    const second = await instance.adapter.sendTurn({ threadId: "t-ephem", text: "two", cwd: dir });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({ ok: true });
    expect(ephemeralSpy).toHaveBeenCalledTimes(1);

    await expect(instance.generateMemoryText!("summarize", { timeoutMs: 10_000 })).resolves.toBe("ok");
    expect(ephemeralSpy).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("aborts pre-spawn ephemeralArgs discovery and does not spawn when Stop arrives", async () => {
    if (process.platform === "win32") return;
    ensureDirs();
    const dir = tempDir();
    const spawnMarker = join(dir, "spawned.txt");
    const exe = join(dir, "never-spawn");
    writeFileSync(exe, `#!/bin/sh\necho spawned > ${JSON.stringify(spawnMarker)}\nexit 1\n`);
    chmodSync(exe, 0o755);

    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let sawAbort = false;
    const ephemeralSpy = vi.fn((signal?: AbortSignal) => new Promise<string[]>((resolve) => {
      enteredResolve();
      signal?.addEventListener("abort", () => {
        sawAbort = true;
        resolve([]);
      }, { once: true });
    }));

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      resolveCommand: async () => ({ command: exe, ephemeralArgs: ephemeralSpy }),
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
    });
    const instance = await driver.create({
      instanceId: "ephemeral-stop-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    driverInstances.push(instance);

    const turnPromise = instance.adapter.sendTurn({ threadId: "t-stop", text: "hi", cwd: dir });
    await entered;
    expect(instance.adapter.hasSession("t-stop")).toBe(true);
    await instance.adapter.interruptTurn("t-stop");
    await expect(turnPromise).rejects.toBeInstanceOf(TurnNotStartedError);
    expect(sawAbort).toBe(true);
    expect(existsSync(spawnMarker)).toBe(false);
    expect(instance.adapter.hasSession("t-stop")).toBe(false);
  }, 30_000);

  it("settles a detached turn and releases thread ownership when Stop arrives during re-establishment discovery", async () => {
    if (process.platform === "win32") return;
    ensureDirs();
    const dir = tempDir();
    const spawnCountFile = join(dir, "spawns.txt");
    const script = join(dir, "fake-reestablish.mjs");
    writeFileSync(
      script,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(spawnCountFile)}, "spawn\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-reest" } });
  if (msg.method === "session/resume") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: 'Session "s-reest" not found' } });
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-reest", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const exe = join(dir, "fake-reestablish");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    let call = 0;
    let reestEntered!: () => void;
    const enteredReest = new Promise<void>((resolve) => { reestEntered = resolve; });
    let sawReestAbort = false;
    const ephemeralSpy = vi.fn((signal?: AbortSignal) => {
      call += 1;
      if (call === 2) {
        return new Promise<string[]>((resolve) => {
          reestEntered();
          signal?.addEventListener("abort", () => {
            sawReestAbort = true;
            resolve([]);
          }, { once: true });
        });
      }
      return Promise.resolve([]);
    });

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      resumeMethod: "resume",
      spawnArgs: () => [],
      resolveCommand: async () => ({ command: exe, ephemeralArgs: ephemeralSpy }),
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
    });
    const instance = await driver.create({
      instanceId: "ephemeral-reest-stop-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    driverInstances.push(instance);
    const recorder = recordEvents(instance.adapter);

    const first = await instance.adapter.sendTurn({ threadId: "t-reest", text: "first", cwd: dir });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true });

    // Force live-session re-establishment by changing toolScope so sessionKey mismatches while cursor matches liveSessionId.
    const secondPromise = instance.adapter.sendTurn({
      threadId: "t-reest",
      text: "second",
      cwd: dir,
      resumeCursor: "s-reest",
      startupRecovery: true,
      integrations: { browser: { command: process.execPath, args: [], env: {} } },
    });
    await enteredReest;
    await instance.adapter.interruptTurn("t-reest");
    const second = await secondPromise;
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({
      ok: true,
      stopReason: "cancelled",
    });
    expect(sawReestAbort).toBe(true);
    expect(readFileSync(spawnCountFile, "utf8").trim().split("\n")).toHaveLength(1);

    // Ownership must be released so a subsequent turn runs cleanly.
    const third = await instance.adapter.sendTurn({ threadId: "t-reest", text: "third", cwd: dir });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId)).toMatchObject({ ok: true });
  }, 30_000);

  it("settles the detached turn and releases thread ownership when replacement launchSession throws synchronously", async () => {
    if (process.platform === "win32") return;
    ensureDirs();
    const dir = tempDir();
    const script = join(dir, "fake-reestablish-throw.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-reest-throw" } });
  if (msg.method === "session/resume") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: 'Session "s-reest-throw" not found' } });
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-reest-throw", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const exe = join(dir, "fake-reestablish-throw");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    let call = 0;
    const ephemeralSpy = vi.fn(() => {
      call += 1;
      // NUL byte in argv triggers a synchronous spawnCli throw inside launchSession(reArgs).
      return Promise.resolve(call === 2 ? ["bad\0arg"] : []);
    });

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      resumeMethod: "resume",
      spawnArgs: () => [],
      resolveCommand: async () => ({ command: exe, ephemeralArgs: ephemeralSpy }),
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
    });
    const instance = await driver.create({
      instanceId: "ephemeral-reest-throw-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    driverInstances.push(instance);
    const recorder = recordEvents(instance.adapter);

    const first = await instance.adapter.sendTurn({ threadId: "t-reest-throw", text: "first", cwd: dir });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true });

    const second = await instance.adapter.sendTurn({
      threadId: "t-reest-throw",
      text: "second",
      cwd: dir,
      resumeCursor: "s-reest-throw",
      integrations: { browser: { command: process.execPath, args: [], env: {} } },
    });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId, 5_000)).toMatchObject({
      ok: false,
      stopReason: "rpc_error",
    });

    // Thread ownership must be released so a subsequent turn runs cleanly.
    const third = await instance.adapter.sendTurn({ threadId: "t-reest-throw", text: "third", cwd: dir });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId)).toMatchObject({ ok: true });
  }, 30_000);

  it("aborts configureSession readiness wait immediately on Stop without waiting for the 5s interrupt kill timer", async () => {
    if (process.platform === "win32") return;
    ensureDirs();
    const dir = tempDir();
    const script = join(dir, "fake-config-stop.mjs");
    writeFileSync(
      script,
      `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-cfg-stop" } });
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-cfg-stop", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    const exe = join(dir, "fake-config-stop");
    writeFileSync(exe, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(exe, 0o755);

    let enteredConfig!: () => void;
    const inConfig = new Promise<void>((resolve) => { enteredConfig = resolve; });
    let configSignalAborted = false;
    let promptCount = 0;

    const driver = createAcpDriver({
      driverKind: "antigravityAgent",
      displayName: "Fake Antigravity",
      models: { default: "m", options: [{ id: "m", label: "m" }] },
      defaultCli: exe,
      nativeSource: "test.acp",
      loginNote: "sign in",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      configureSession: async ({ signal }) => {
        promptCount += 1;
        if (promptCount === 1) {
          await new Promise<void>((resolve) => {
            enteredConfig();
            signal?.addEventListener("abort", () => {
              configSignalAborted = true;
              resolve();
            }, { once: true });
          });
        }
      },
    });
    const instance = await driver.create({
      instanceId: "config-stop-test",
      displayName: "Fake Antigravity",
      enabled: true,
      config: { cli: exe, fullAuto: false },
      environment: {},
    });
    driverInstances.push(instance);
    const recorder = recordEvents(instance.adapter);

    const first = await instance.adapter.sendTurn({ threadId: "t-cfg-stop", text: "one", cwd: dir });
    await inConfig;
    const stoppedAt = Date.now();
    await instance.adapter.interruptTurn("t-cfg-stop");
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId, 2_000)).toMatchObject({
      ok: true,
      stopReason: "cancelled",
    });
    expect(Date.now() - stoppedAt).toBeLessThan(2_000);
    expect(configSignalAborted).toBe(true);
  }, 30_000);
});
