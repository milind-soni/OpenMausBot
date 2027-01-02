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
  ANTIGRAVITY_DAEMON_INFO_MAX_BYTES,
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
  readAntigravityDaemonCsrfToken,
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

// Windows without Developer Mode rejects file symlinks with EPERM/EACCES while directory junctions work.
function tryFileSymlinkSync(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, "file");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
    throw error;
  }
}

const realNow = Date.now.bind(Date);
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

async function waitForScheduledTimeout(
  spy: { mock: { calls: ReadonlyArray<readonly unknown[]> } },
  expectedMs: number,
  fromIndex = 0,
  timeoutMs = 5_000,
): Promise<number> {
  const deadline = realNow() + timeoutMs;
  for (let spins = 0; ; spins += 1) {
    for (let index = fromIndex; index < spy.mock.calls.length; index += 1) {
      if (spy.mock.calls[index]?.[1] === expectedMs) return index + 1;
    }
    if (realNow() >= deadline) {
      throw new Error(`Expected setTimeout(..., ${expectedMs}) to be scheduled`);
    }
    if (spins < 20) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 1));
    }
  }
}

async function createConfinedLogPath(profile: string): Promise<string> {
  const logFile = await prepareAntigravityLogFile(profile);
  if (!logFile) throw new Error("Expected confined Antigravity log path");
  return logFile;
}

function writeDaemonCsrfFile(
  profile: string,
  port: number,
  payload: Record<string, unknown> | string,
): string {
  const daemonDir = join(profile, "antigravity-acp", "daemon");
  mkdirSync(daemonDir, { recursive: true });
  const file = join(daemonDir, `cli_${port}.json`);
  writeFileSync(file, typeof payload === "string" ? payload : JSON.stringify(payload));
  return file;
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

describe("readAntigravityDaemonCsrfToken", () => {
  it("reads a valid csrfToken or csrf_token from the confined daemon file", async () => {
    const profile = tempDir();
    writeDaemonCsrfFile(profile, 43210, {
      pid: 1234,
      httpsPort: 0,
      httpPort: 43210,
      lsVersion: "1.6.7",
      csrfToken: "csrf-token-123",
    });
    await expect(readAntigravityDaemonCsrfToken(profile, 43210)).resolves.toEqual({
      status: "ok",
      token: "csrf-token-123",
    });

    writeDaemonCsrfFile(profile, 43211, { csrf_token: "snake-token-456" });
    await expect(readAntigravityDaemonCsrfToken(profile, 43211)).resolves.toEqual({
      status: "ok",
      token: "snake-token-456",
    });
  });

  it("returns missing when the profile, daemon directory, or port file does not exist", async () => {
    const profile = tempDir();
    await expect(readAntigravityDaemonCsrfToken(join(profile, "nope"), 43210)).resolves.toEqual({ status: "missing" });
    await expect(readAntigravityDaemonCsrfToken(profile, 43210)).resolves.toEqual({ status: "missing" });
    mkdirSync(join(profile, "antigravity-acp", "daemon"), { recursive: true });
    await expect(readAntigravityDaemonCsrfToken(profile, 43210)).resolves.toEqual({ status: "missing" });
  });

  it("rejects symlinked app-data directories, symlinked daemon directories, and symlinked token files", async () => {
    const outside = tempDir();
    const outsideFile = join(outside, "cli_43210.json");
    writeFileSync(outsideFile, JSON.stringify({ httpPort: 43210, csrfToken: "outside-secret" }));

    const linkedAppDataProfile = tempDir();
    const outsideAppData = join(outside, "app-data");
    mkdirSync(join(outsideAppData, "daemon"), { recursive: true });
    writeFileSync(join(outsideAppData, "daemon", "cli_43210.json"), JSON.stringify({ csrfToken: "outside-secret" }));
    symlinkSync(outsideAppData, join(linkedAppDataProfile, "antigravity-acp"), DIR_LINK_TYPE);
    await expect(readAntigravityDaemonCsrfToken(linkedAppDataProfile, 43210)).resolves.toEqual({ status: "invalid" });

    const linkedDaemonDirProfile = tempDir();
    mkdirSync(join(linkedDaemonDirProfile, "antigravity-acp"), { recursive: true });
    symlinkSync(outside, join(linkedDaemonDirProfile, "antigravity-acp", "daemon"), DIR_LINK_TYPE);
    await expect(readAntigravityDaemonCsrfToken(linkedDaemonDirProfile, 43210)).resolves.toEqual({ status: "invalid" });

    const linkedFileProfile = tempDir();
    mkdirSync(join(linkedFileProfile, "antigravity-acp", "daemon"), { recursive: true });
    if (tryFileSymlinkSync(outsideFile, join(linkedFileProfile, "antigravity-acp", "daemon", "cli_43210.json"))) {
      await expect(readAntigravityDaemonCsrfToken(linkedFileProfile, 43210)).resolves.toEqual({ status: "invalid" });
    }
  });

  it("distinguishes incomplete JSON from invalid ports, non-object JSON, mismatched httpPort, bad tokens, oversize files, and FIFOs", async () => {
    const profile = tempDir();
    await expect(readAntigravityDaemonCsrfToken(profile, 0)).resolves.toEqual({ status: "invalid" });
    await expect(readAntigravityDaemonCsrfToken(profile, 65_536)).resolves.toEqual({ status: "invalid" });
    await expect(readAntigravityDaemonCsrfToken(profile, Number.NaN)).resolves.toEqual({ status: "invalid" });

    writeDaemonCsrfFile(profile, 43210, { httpPort: 9999, csrfToken: "valid-token" });
    await expect(readAntigravityDaemonCsrfToken(profile, 43210)).resolves.toEqual({ status: "invalid" });

    writeDaemonCsrfFile(profile, 43211, "{broken");
    await expect(readAntigravityDaemonCsrfToken(profile, 43211)).resolves.toEqual({ status: "incomplete" });

    writeDaemonCsrfFile(profile, 43216, "");
    await expect(readAntigravityDaemonCsrfToken(profile, 43216)).resolves.toEqual({ status: "incomplete" });

    writeDaemonCsrfFile(profile, 43217, "[]");
    await expect(readAntigravityDaemonCsrfToken(profile, 43217)).resolves.toEqual({ status: "invalid" });

    writeDaemonCsrfFile(profile, 43212, { csrfToken: "" });
    await expect(readAntigravityDaemonCsrfToken(profile, 43212)).resolves.toEqual({ status: "invalid" });

    writeDaemonCsrfFile(profile, 43213, { csrfToken: "bad\r\ntoken" });
    await expect(readAntigravityDaemonCsrfToken(profile, 43213)).resolves.toEqual({ status: "invalid" });

    writeDaemonCsrfFile(profile, 43214, { csrfToken: "valid", pad: "x".repeat(ANTIGRAVITY_DAEMON_INFO_MAX_BYTES) });
    await expect(readAntigravityDaemonCsrfToken(profile, 43214)).resolves.toEqual({ status: "invalid" });

    if (process.platform !== "win32") {
      const fifoPath = join(profile, "antigravity-acp", "daemon", "cli_43215.json");
      execFileSync("mkfifo", [fifoPath]);
      await expect(readAntigravityDaemonCsrfToken(profile, 43215)).resolves.toEqual({ status: "invalid" });
    }
  });
});

describe("waitForAntigravityProfileMcpServers", () => {
  it("returns no_servers immediately without reading logs or polling when no profile MCP servers exist", async () => {
    const profile = tempDir();
    const fetchSpy = vi.fn<typeof fetch>();
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: join(profile, "missing.log"),
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({ status: "no_servers" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends x-codeium-csrf-token and polls GetMcpServerStates until all expected profile and plugin servers settle", async () => {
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

    const expectedToken = "csrf-valid-token";
    const seen: Array<{
      method?: string;
      url?: string;
      connectVersion?: string;
      contentType?: string;
      csrfToken?: string;
      body: string;
    }> = [];
    let poll = 0;
    const server = await startServer((req, body) => {
      const csrfHeader = req.headers["x-codeium-csrf-token"];
      if (csrfHeader !== expectedToken) return { status: 401, body: "unauthorized" };
      seen.push({
        method: req.method,
        url: req.url,
        connectVersion: String(req.headers["connect-protocol-version"] ?? ""),
        contentType: String(req.headers["content-type"] ?? ""),
        csrfToken: String(csrfHeader),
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

    writeDaemonCsrfFile(profile, server.port, { httpPort: server.port, csrfToken: expectedToken });
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(server.port));

    const outcome = await waitForAntigravityProfileMcpServers({
      profileDirectory: profile,
      logFile,
      timeoutMs: 3_000,
    });

    expect(outcome).toEqual({ status: "ready", settledServers: ["one", "two", "plug_three"] });
    expect(seen).toHaveLength(3);
    expect(seen[0]).toEqual({
      method: "POST",
      url: "/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
      connectVersion: "1",
      contentType: "application/json",
      csrfToken: expectedToken,
      body: "{}",
    });
  });

  it("retries post-401 daemon CSRF discovery across missing reads and succeeds once the file appears", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(43210));

    const expectedToken = "late-csrf-token";
    const receivedHeaders: Array<string | undefined> = [];
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      const token = headers.get("x-codeium-csrf-token") ?? undefined;
      receivedHeaders.push(token);
      if (token !== expectedToken) {
        return {
          ok: false,
          status: 401,
          body: { cancel: vi.fn().mockResolvedValue(undefined) } as unknown as ReadableStream<Uint8Array>,
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }],
        }),
      } as Response;
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const outcomePromise = waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      });

      // Attempt 0 of post-401 discovery reads missing and schedules the first early backoff delay (25ms).
      const afterFirstDelay = await waitForScheduledTimeout(setTimeoutSpy, ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[0]!);
      expect(receivedHeaders).toEqual([undefined]);

      // Advance past the 25ms tick; attempt 1 reads missing again and schedules the second delay (50ms).
      await vi.advanceTimersByTimeAsync(ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[0]!);
      await waitForScheduledTimeout(setTimeoutSpy, ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[1]!, afterFirstDelay);
      expect(receivedHeaders).toEqual([undefined]);

      // Write the confined daemon file before the 50ms retry fires; attempt 2 discovers it and retries with CSRF.
      writeDaemonCsrfFile(profile, 43210, { httpPort: 43210, csrfToken: expectedToken });
      await vi.advanceTimersByTimeAsync(ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[1]!);

      await expect(outcomePromise).resolves.toEqual({ status: "ready", settledServers: ["slow"] });
      expect(receivedHeaders).toEqual([undefined, expectedToken]);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retries post-401 daemon CSRF discovery when the file starts empty or truncated and succeeds once completed", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(43210));
    writeDaemonCsrfFile(profile, 43210, "");

    const expectedToken = "completed-csrf-token";
    const receivedHeaders: Array<string | undefined> = [];
    const fetchSpy = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      const token = headers.get("x-codeium-csrf-token") ?? undefined;
      receivedHeaders.push(token);
      if (token !== expectedToken) {
        return {
          ok: false,
          status: 401,
          body: { cancel: vi.fn().mockResolvedValue(undefined) } as unknown as ReadableStream<Uint8Array>,
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }],
        }),
      } as Response;
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const outcomePromise = waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      });

      const afterFirstDelay = await waitForScheduledTimeout(setTimeoutSpy, ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[0]!);
      expect(receivedHeaders).toEqual([undefined]);

      writeDaemonCsrfFile(profile, 43210, '{"httpPort":43210,"csrfToken":"');
      await vi.advanceTimersByTimeAsync(ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[0]!);
      await waitForScheduledTimeout(setTimeoutSpy, ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[1]!, afterFirstDelay);
      expect(receivedHeaders).toEqual([undefined]);

      writeDaemonCsrfFile(profile, 43210, { httpPort: 43210, csrfToken: expectedToken });
      await vi.advanceTimersByTimeAsync(ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[1]!);

      await expect(outcomePromise).resolves.toEqual({ status: "ready", settledServers: ["slow"] });
      expect(receivedHeaders).toEqual([undefined, expectedToken]);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reports unauthenticated invalid when an incomplete CSRF file never finishes before discovery retries exhaust", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(43210));
    writeDaemonCsrfFile(profile, 43210, "{broken");

    const fetchSpy = vi.fn<typeof fetch>(async () => ({
      ok: false,
      status: 401,
      body: { cancel: vi.fn().mockResolvedValue(undefined) } as unknown as ReadableStream<Uint8Array>,
    }) as Response);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const outcomePromise = waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      });

      let seen = 0;
      for (const delay of ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS) {
        seen = await waitForScheduledTimeout(setTimeoutSpy, delay, seen);
        await vi.advanceTimersByTimeAsync(delay);
      }

      await expect(outcomePromise).resolves.toEqual({
        status: "unauthenticated",
        httpStatus: 401,
        tokenState: "invalid",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("returns timeout when the deadline expires mid-way through post-401 daemon CSRF discovery", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(43210));

    const fetchSpy = vi.fn<typeof fetch>(async () => ({
      ok: false,
      status: 401,
      body: { cancel: vi.fn().mockResolvedValue(undefined) } as unknown as ReadableStream<Uint8Array>,
    }) as Response);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const outcomePromise = waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile,
        timeoutMs: 60,
        fetchImpl: fetchSpy,
      });

      const afterFirstDelay = await waitForScheduledTimeout(setTimeoutSpy, ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[0]!);
      await vi.advanceTimersByTimeAsync(ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[0]!);
      await waitForScheduledTimeout(setTimeoutSpy, 35, afterFirstDelay);
      await vi.advanceTimersByTimeAsync(35);

      await expect(outcomePromise).resolves.toEqual({ status: "timeout" });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("returns aborted or timeout rather than ready when an HTTP response resolves after abort or deadline", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(43210));

    const abortController = new AbortController();
    const abortingFetch = vi.fn<typeof fetch>(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        abortController.abort();
        return { states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }] };
      },
    }) as Response);

    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile,
        timeoutMs: 2_000,
        signal: abortController.signal,
        fetchImpl: abortingFetch,
      }),
    ).resolves.toEqual({ status: "aborted" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const lateResolvingFetch = vi.fn<typeof fetch>(async () => {
        await vi.advanceTimersByTimeAsync(50);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }],
          }),
        } as Response;
      });

      await expect(
        waitForAntigravityProfileMcpServers({
          profileDirectory: profile,
          logFile,
          timeoutMs: 50,
          fetchImpl: lateResolvingFetch,
        }),
      ).resolves.toEqual({ status: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns unauthenticated when the CSRF token is missing or rejected with HTTP 401", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));

    const expectedToken = "expected-secret";
    let calls = 0;
    const server = await startServer((req) => {
      calls += 1;
      if (req.headers["x-codeium-csrf-token"] !== expectedToken) {
        return { status: 401, body: "unauthorized" };
      }
      return { body: JSON.stringify({ states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_READY" }] }) };
    });

    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(server.port));

    // Wrong token fails immediately on the first 401.
    writeDaemonCsrfFile(profile, server.port, { httpPort: server.port, csrfToken: "wrong-token" });
    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile, timeoutMs: 2_000 }),
    ).resolves.toEqual({ status: "unauthenticated", httpStatus: 401, tokenState: "rejected" });
    expect(calls).toBe(1);

    // Absent token file against a CSRF-enforcing server returns unauthenticated (missing) without spamming HTTP 401s.
    const missingProfile = tempDir();
    mkdirSync(join(missingProfile, "config"), { recursive: true });
    writeFileSync(join(missingProfile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const missingLog = await createConfinedLogPath(missingProfile);
    writeFileSync(missingLog, logLineForPort(server.port));

    calls = 0;
    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: missingProfile, logFile: missingLog, timeoutMs: 2_000 }),
    ).resolves.toEqual({ status: "unauthenticated", httpStatus: 401, tokenState: "missing" });
    expect(calls).toBe(1);
  });

  it("still succeeds on older builds that accept GetMcpServerStates without a CSRF token file", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { legacy: { command: "x" } } }));

    let sawCsrfHeader: string | string[] | undefined = "unset";
    const server = await startServer((req) => {
      sawCsrfHeader = req.headers["x-codeium-csrf-token"];
      return {
        body: JSON.stringify({
          states: [{ spec: { serverName: "legacy" }, status: "MCP_SERVER_STATUS_READY" }],
        }),
      };
    });

    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(server.port));

    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile, timeoutMs: 2_000 }),
    ).resolves.toEqual({ status: "ready", settledServers: ["legacy"] });
    expect(sawCsrfHeader).toBeUndefined();
  });

  it("rejects symlinked daemon directories and symlinked CSRF token files outside profileDirectory", async () => {
    const outside = tempDir();
    const secretToken = "escaped-outside-secret";
    const seenTokens: Array<string | string[] | undefined> = [];
    const server = await startServer((req) => {
      seenTokens.push(req.headers["x-codeium-csrf-token"]);
      if (req.headers["x-codeium-csrf-token"] !== secretToken) {
        return { status: 401, body: "unauthorized" };
      }
      return { body: JSON.stringify({ states: [{ spec: { serverName: "s" }, status: "MCP_SERVER_STATUS_READY" }] }) };
    });

    const outsideTokenFile = join(outside, `cli_${server.port}.json`);
    writeFileSync(outsideTokenFile, JSON.stringify({ httpPort: server.port, csrfToken: secretToken }));

    // Case 1: symlinked cli_<port>.json inside a real daemon directory (skipped on Windows without Developer Mode).
    const fileLinkProfile = tempDir();
    mkdirSync(join(fileLinkProfile, "config"), { recursive: true });
    writeFileSync(join(fileLinkProfile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { s: { command: "x" } } }));
    const fileLinkLog = await createConfinedLogPath(fileLinkProfile);
    writeFileSync(fileLinkLog, logLineForPort(server.port));
    mkdirSync(join(fileLinkProfile, "antigravity-acp", "daemon"), { recursive: true });
    const fileLinkCreated = tryFileSymlinkSync(
      outsideTokenFile,
      join(fileLinkProfile, "antigravity-acp", "daemon", `cli_${server.port}.json`),
    );
    if (fileLinkCreated) {
      await expect(
        waitForAntigravityProfileMcpServers({ profileDirectory: fileLinkProfile, logFile: fileLinkLog, timeoutMs: 2_000 }),
      ).resolves.toEqual({ status: "unauthenticated", httpStatus: 401, tokenState: "invalid" });
    }

    // Case 2: symlinked daemon directory (junction on Windows) pointing outside profileDirectory.
    const dirLinkProfile = tempDir();
    mkdirSync(join(dirLinkProfile, "config"), { recursive: true });
    writeFileSync(join(dirLinkProfile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { s: { command: "x" } } }));
    const dirLinkLog = await createConfinedLogPath(dirLinkProfile);
    writeFileSync(dirLinkLog, logLineForPort(server.port));
    symlinkSync(outside, join(dirLinkProfile, "antigravity-acp", "daemon"), DIR_LINK_TYPE);

    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: dirLinkProfile, logFile: dirLinkLog, timeoutMs: 2_000 }),
    ).resolves.toEqual({ status: "unauthenticated", httpStatus: 401, tokenState: "invalid" });

    expect(seenTokens).toEqual(fileLinkCreated ? [undefined, undefined] : [undefined]);
  });

  it("does not fabricate readiness when GetMcpServerStates returns an empty object with valid CSRF", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));

    const expectedToken = "empty-body-csrf";
    let calls = 0;
    const server = await startServer((req) => {
      calls += 1;
      if (req.headers["x-codeium-csrf-token"] !== expectedToken) return { status: 401 };
      return { status: 200, body: "{}" };
    });

    writeDaemonCsrfFile(profile, server.port, { httpPort: server.port, csrfToken: expectedToken });
    const logFile = await createConfinedLogPath(profile);
    writeFileSync(logFile, logLineForPort(server.port));

    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile, timeoutMs: 90 }),
    ).resolves.toEqual({ status: "timeout" });
    expect(calls).toBeGreaterThanOrEqual(1);
  });

  it("fails open immediately with typed unavailable outcomes on HTTP non-2xx, invalid JSON, malformed payload, or connection refused", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));

    for (const { reply, expected } of [
      { reply: { status: 500, body: "boom" }, expected: { status: "unavailable", reason: "http_error", httpStatus: 500 } },
      { reply: { status: 200, body: "{bad-json" }, expected: { status: "unavailable", reason: "invalid_response" } },
      { reply: { status: 200, body: JSON.stringify({ states: "not-an-array" }) }, expected: { status: "unavailable", reason: "invalid_response" } },
    ]) {
      let calls = 0;
      const server = await startServer(() => {
        calls += 1;
        return reply;
      });
      const logFile = await createConfinedLogPath(profile);
      writeFileSync(logFile, logLineForPort(server.port));
      await expect(
        waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile, timeoutMs: 2_000 }),
      ).resolves.toEqual(expected);
      expect(calls).toBe(1);
      await server.close();
    }

    const closed = await startServer(() => ({ body: "{}" }));
    const closedPort = closed.port;
    await closed.close();
    const closedLog = await createConfinedLogPath(profile);
    writeFileSync(closedLog, logLineForPort(closedPort));
    const startedAt = Date.now();
    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: closedLog, timeoutMs: 2_000 }),
    ).resolves.toEqual({ status: "unavailable", reason: "network_error" });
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

    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({ status: "unavailable", reason: "http_error", httpStatus: 503 });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("reports a log discovery deadline even if the timer fires before the wall clock catches up", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));
    const logFile = await createConfinedLogPath(profile);
    const fetchImpl = vi.fn<typeof fetch>();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const budget = 80;
      const delay = ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[0]!;
      const outcome = waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile, timeoutMs: budget, fetchImpl });
      const next = await waitForScheduledTimeout(timers, delay);
      vi.advanceTimersByTime(delay);
      await Promise.resolve();
      const deadline = timers.mock.calls[next];
      expect(deadline?.[1]).toBe(budget - delay);
      vi.advanceTimersByTime(budget - delay - 1);
      (deadline![0] as () => void)();
      await expect(outcome).resolves.toEqual({ status: "timeout" });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
      vi.useRealTimers();
    }
  });

  it("returns typed timeout and aborted outcomes on missing log file, hanging server, zero budget, or caller abort", async () => {
    const profile = tempDir();
    mkdirSync(join(profile, "config"), { recursive: true });
    writeFileSync(join(profile, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { slow: { command: "x" } } }));

    const preAborted = new AbortController();
    preAborted.abort();
    const fetchSpy = vi.fn<typeof fetch>();
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: await createConfinedLogPath(profile),
        signal: preAborted.signal,
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({ status: "aborted" });
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: await createConfinedLogPath(profile),
        timeoutMs: 0,
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({ status: "timeout" });
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: await createConfinedLogPath(profile),
        timeoutMs: 80,
      }),
    ).resolves.toEqual({ status: "timeout" });

    const hanging = await startServer(() => ({ hang: true }));
    const hangLog = await createConfinedLogPath(profile);
    writeFileSync(hangLog, logLineForPort(hanging.port));
    const hangStart = Date.now();
    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: hangLog, timeoutMs: 120 }),
    ).resolves.toEqual({ status: "timeout" });
    expect(Date.now() - hangStart).toBeLessThan(1_000);

    let polls = 0;
    const abortController = new AbortController();
    const pending = await startServer(() => {
      polls += 1;
      if (polls === 1) abortController.abort();
      return { body: JSON.stringify({ states: [{ spec: { serverName: "slow" }, status: "MCP_SERVER_STATUS_PENDING" }] }) };
    });
    const pendingLog = await createConfinedLogPath(profile);
    writeFileSync(pendingLog, logLineForPort(pending.port));
    const abortStart = Date.now();
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: pendingLog,
        timeoutMs: 5_000,
        signal: abortController.signal,
      }),
    ).resolves.toEqual({ status: "aborted" });
    expect(polls).toBe(1);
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
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: viaLink,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({ status: "unavailable", reason: "port_unavailable" });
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
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: linkedLog,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({ status: "unavailable", reason: "port_unavailable" });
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
      await expect(
        waitForAntigravityProfileMcpServers({
          profileDirectory: profile,
          logFile: candidate,
          timeoutMs: 2_000,
          fetchImpl: fetchSpy,
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "port_unavailable" });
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
    await expect(
      waitForAntigravityProfileMcpServers({ profileDirectory: profile, logFile: topLog, timeoutMs: 2_000 }),
    ).resolves.toEqual({ status: "ready", settledServers: ["s"] });
    expect(polls).toBe(1);

    const tailLog = await createConfinedLogPath(profile);
    writeFileSync(tailLog, `${padding}\n${logLineForPort(server.port)}`);
    const fetchSpy = vi.fn<typeof fetch>();
    await expect(
      waitForAntigravityProfileMcpServers({
        profileDirectory: profile,
        logFile: tailLog,
        timeoutMs: 2_000,
        fetchImpl: fetchSpy,
      }),
    ).resolves.toEqual({ status: "unavailable", reason: "port_unavailable" });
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
