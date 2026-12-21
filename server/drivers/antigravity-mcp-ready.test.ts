import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import {
  readAntigravityLogPort,
  readAntigravityProfileMcpNames,
  waitForAntigravityProfileMcpServers,
} from "./antigravity-mcp-ready.ts";

const scratch: string[] = [];

function profile(): string {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-mcp-ready-"));
  scratch.push(directory);
  mkdirSync(join(directory, "config", "plugins"), { recursive: true });
  return directory;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function logFile(directory: string, port: number): string {
  const file = join(directory, "antigravity-acp", "log", "acp-server.log");
  mkdirSync(join(directory, "antigravity-acp", "log"), { recursive: true });
  writeFileSync(file, `I1221 12:00:00.000000 1 server.go:1] Language server listening on random port at ${port} for HTTP\n`);
  return file;
}

afterEach(async () => {
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("Antigravity profile MCP readiness", () => {
  it("reads enabled profile servers and loaded plugins", async () => {
    const directory = profile();
    writeJson(join(directory, "config", "mcp_config.json"), {
      mcpServers: { notes: {}, off: { disabled: true } },
    });
    const alpha = join(directory, "config", "plugins", "alpha");
    writeJson(join(alpha, "plugin.json"), {});
    writeJson(join(alpha, "mcp_config.json"), { mcpServers: { docs: {} } });
    const disabled = join(directory, "config", "plugins", "disabled");
    writeJson(join(disabled, "plugin.json"), { disabled: true });
    writeJson(join(disabled, "mcp_config.json"), { mcpServers: { hidden: {} } });
    writeJson(join(directory, "config", "config.json"), { plugins: { disabled: { enabled: false } } });

    expect(await readAntigravityProfileMcpNames(directory)).toEqual(["notes", "alpha_docs"]);
  });

  it("skips unreadable plugin manifests and linked config files", async () => {
    const directory = profile();
    const plugin = join(directory, "config", "plugins", "broken");
    mkdirSync(plugin, { recursive: true });
    writeJson(join(plugin, "plugin.json"), {});
    if (process.platform !== "win32") {
      const target = join(directory, "outside-mcp.json");
      writeFileSync(target, JSON.stringify({ mcpServers: { leaked: {} } }));
      symlinkSync(target, join(plugin, "mcp_config.json"));
    } else {
      writeJson(join(plugin, "mcp_config.json"), { mcpServers: { leaked: {} } });
    }
    expect(await readAntigravityProfileMcpNames(directory)).toEqual(process.platform === "win32" ? ["broken_leaked"] : []);
  });

  it("reads the most recent language-server port and ignores malformed lines", async () => {
    const directory = profile();
    const file = join(directory, "antigravity-acp", "log", "acp-server.log");
    mkdirSync(join(directory, "antigravity-acp", "log"), { recursive: true });
    writeFileSync(file, [
      "not a port",
      "I1221 12:00:02.000000 1 server.go:1] Language server listening on random port at 99999 for HTTP",
      "I1221 12:00:00.000000 1 server.go:1] Language server listening on random port at 43123 for HTTP",
      "I1221 12:00:01.000000 1 server.go:1] Language server listening on random port at 43124 for HTTP",
    ].join("\n"));
    expect(await readAntigravityLogPort(file)).toBe(43124);
    expect(await readAntigravityLogPort(join(directory, "missing.log"))).toBeUndefined();
  });

  it("polls GetMcpServerStates until every profile server is terminal", async () => {
    const directory = profile();
    writeJson(join(directory, "config", "mcp_config.json"), { mcpServers: { notes: {} } });
    const file = logFile(directory, 43123);
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const statuses = ["MCP_SERVER_STATUS_IN_PROGRESS", "MCP_SERVER_STATUS_READY"];
    let index = 0;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({
        states: [{ spec: { serverName: "notes" }, status: statuses[Math.min(index++, statuses.length - 1)] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const sleeps: number[] = [];
    await waitForAntigravityProfileMcpServers(directory, file, {
      fetchImpl,
      pollMs: 5,
      sleep: async (milliseconds) => { sleeps.push(milliseconds); },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("http://127.0.0.1:43123/exa.language_server_pb.LanguageServerService/GetMcpServerStates");
    expect(calls[0]!.init).toMatchObject({
      method: "POST",
      headers: { "Connect-Protocol-Version": "1", "content-type": "application/json" },
      body: "{}",
      redirect: "error",
    });
    expect(sleeps).toEqual([5]);
  });

  it("treats ERROR and DISABLED_BY_ADMIN as settled and fails open on errors or abort", async () => {
    const directory = profile();
    writeJson(join(directory, "config", "mcp_config.json"), { mcpServers: { notes: {} } });
    const file = logFile(directory, 43123);
    for (const status of ["MCP_SERVER_STATUS_ERROR", "MCP_SERVER_STATUS_DISABLED_BY_ADMIN"]) {
      const fetchImpl = (async () => new Response(JSON.stringify({
        states: [{ spec: { serverName: "notes" }, status }],
      }), { status: 200 })) as typeof fetch;
      await expect(waitForAntigravityProfileMcpServers(directory, file, { fetchImpl })).resolves.toBeUndefined();
    }
    await expect(waitForAntigravityProfileMcpServers(directory, file, {
      fetchImpl: (async () => { throw new Error("gone"); }) as typeof fetch,
    })).resolves.toBeUndefined();
    const controller = new AbortController();
    controller.abort();
    let called = false;
    await waitForAntigravityProfileMcpServers(directory, file, {
      signal: controller.signal,
      fetchImpl: (async () => { called = true; return new Response("{}"); }) as typeof fetch,
    });
    expect(called).toBe(false);
  });

  it("does not probe when the profile has no MCP servers", async () => {
    const directory = profile();
    let called = false;
    await waitForAntigravityProfileMcpServers(directory, logFile(directory, 43123), {
      fetchImpl: (async () => { called = true; return new Response("{}"); }) as typeof fetch,
    });
    expect(called).toBe(false);
  });
});
