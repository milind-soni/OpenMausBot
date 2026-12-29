import { describe, expect, it, vi } from "vitest";

import type { HeadlessIo } from "./output.ts";
import { runHeadless } from "./main.ts";

const refused = (status: number) => Object.assign(new Error(`OpenMausBot API error (${status}): {"error":"forbidden"}`), { status });

/** `openmausbot doctor` on a server whose local callers without a session get the service routes only: a shared server,
 * or one in the hardened profile, as in the server's container, where deploy/update.sh runs it. */
function sharedServer(engines: number | "old server") {
  const callTool = vi.fn(async (name: string) => {
    if (name === "get_system_health") return { status: "connected", app: "openmausbot", packaged: true };
    if (name === "list_available_models") throw refused(403);
    throw new Error(`unexpected tool ${name}`);
  });
  const request = vi.fn(async (path: string) => {
    if (path === "/api/health/engines") {
      if (engines === "old server") throw refused(403);
      return { app: "openmausbot", engines };
    }
    if (path === "/.well-known/openmausbot/environment") return { version: "0.1.160", label: "maus.example.com", capabilities: { jobs: true } };
    if (path === "/api/auth/session") return { kind: "loopback", scopes: ["client"], trust: "service" };
    throw refused(403);
  });
  const out: string[] = [];
  const io: HeadlessIo = { out: (text) => out.push(text), err: () => {}, readStdin: async () => "" };
  return async (argv: string[]) => {
    const code = await runHeadless(argv, { env: { OPENMAUSBOT_URL: "http://127.0.0.1:19999" }, io, callTool: callTool as any, request: request as any });
    return { code, out };
  };
}

describe("doctor on a shared server, without a session", () => {
  it("is ready when the server counts an engine that can start a bot, without naming it", async () => {
    const { code, out } = await sharedServer(1)(["doctor", "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ ok: true, availableEngines: [], availableEngineCount: 1, problems: [] });
    const human = await sharedServer(2)(["doctor"]);
    expect(human.code).toBe(0);
    expect(human.out.join("\n")).toContain("Engines available: 2 (which ones needs a session)");
    expect(human.out.join("\n")).toContain("as a local service, not the owner");
  });

  it("is not ready when none can, and says so", async () => {
    const { code, out } = await sharedServer(0)(["doctor", "--json"]);
    expect(code).not.toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ ok: false, availableEngineCount: 0, problems: [expect.stringContaining("no engine is available")] });
  });

  it("keeps the server's refusal when the server is too old to count", async () => {
    const { code } = await sharedServer("old server")(["doctor", "--json"]);
    expect(code).not.toBe(0);
  });
});

describe("doctor --wait", () => {
  it("finds a server that starts while it waits, without being given its address", async () => {
    let started = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const { origin } = new URL(input instanceof Request ? input.url : input);
      if (!started || origin !== "http://127.0.0.1:8799") throw new TypeError("fetch failed");
      return Response.json({ app: "openmausbot" });
    }));
    const err: string[] = [];
    const io: HeadlessIo = { out: () => {}, err: (text) => { err.push(text); started = true; }, readStdin: async () => "" };
    const callTool = vi.fn(async (name: string) => name === "get_system_health" ? { app: "openmausbot" } : { instances: [{ instanceId: "openai", snapshot: { state: "available" } }] });
    const request = vi.fn(async () => ({ version: "0.1.217", capabilities: { jobs: true } }));
    try {
      expect(await runHeadless(["doctor", "--wait", "5s"], { env: {}, io, callTool: callTool as any, request: request as any })).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(err.join("")).toContain("the server did not answer");
  });
});

describe("doctor --data", () => {
  async function local(argv: string[], dataDir?: string) {
    const out: string[] = [], err: string[] = [];
    const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
    const callTool = vi.fn(async () => { throw new Error("doctor --data must not reach a server"); });
    const code = await runHeadless(argv, { env: dataDir ? { OMB_DATA_DIR: dataDir } : {}, io, callTool: callTool as any });
    return { code, out, err, callTool };
  }

  it("checks this computer's data folder without a server, and --fix alone means --data", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const data = mkdtempSync(join(tmpdir(), "omb-doctor-cli-"));
    try {
      for (const name of ["events", "native"]) mkdirSync(join(data, name));
      const stray = join(data, "config.json.999999.0b4d8f7a-3c2e-4f1a-9b6d-5e7c8a9f0d1e.tmp");
      writeFileSync(stray, "{}");
      const looked = await local(["doctor", "--data", "--json"], data);
      expect(looked.code).toBe(8);
      expect(JSON.parse(looked.out.at(-1)!)).toMatchObject({ ok: false, dataDir: data, fix: { asked: false } });
      expect(existsSync(stray)).toBe(true);
      const fixed = await local(["doctor", "--fix", "--data-dir", data]);
      expect(fixed.code).toBe(0);
      expect(fixed.out.at(-1)).toBe("All fine now: 1 fixed.");
      expect(existsSync(stray)).toBe(false);
      expect(looked.callTool).not.toHaveBeenCalled();
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  it("refuses options that are about a server, and mixing it with --host", async () => {
    expect((await local(["doctor", "--data", "--url", "http://127.0.0.1:1"])).code).toBe(2);
    expect((await local(["doctor", "--fix", "--wait", "1m"])).code).toBe(2);
    expect((await local(["doctor", "--host", "--data"])).code).toBe(2);
  });
});

describe("doctor --bot", () => {
  async function check(args: string[], scope: unknown = { deny: ["mcp:agents:create_trigger", "mcp:docs:*"] }, engine = "offline") {
    const paths: string[] = [], out: string[] = [];
    const request = async (path: string, init: RequestInit) => {
      paths.push(path);
      expect(init.method ?? "GET").toBe("GET");
      if (path === "/api/bots?messages=0") return { bots: [{
        id: "b", modelSelection: { instanceId: engine }, toolScope: scope, soul: "private",
        tasks: [{ threadId: "t", modelSelection: { instanceId: "online" } }],
      }] };
      if (path === "/api/instances") return { instances: [
        { instanceId: "offline", driverKind: "piAgent", snapshot: { state: "unavailable", reason: "private" } },
        { instanceId: "online", driverKind: "codex", snapshot: { state: "available" } },
      ] };
      if (path === "/api/bots/b/mcp-servers") return { servers: [
        { name: "docs", enabled: true, on: true }, { name: "news", enabled: false, on: false },
        { name: "work", on: true, enabled: true, offFor: true, error: "private" },
        { name: "mail", on: true, enabled: true, url: "private" }, { name: "chat", enabled: true, on: false },
      ] };
      if (path === "/api/bots/b/tool-budget") return { budget: { listed: 4, limit: 128, servers: [{ name: "private" }] } };
      throw refused(403);
    };
    const code = await runHeadless(["doctor", "--json", ...args], {
      env: { OPENMAUSBOT_URL: "http://127.0.0.1:19999" }, request: request as any,
      io: { out: text => out.push(text), err: () => {}, readStdin: async () => "" },
    });
    expect(out.join("")).not.toContain("private");
    return { code, paths, result: JSON.parse(out.at(-1)!) };
  }

  it("reports the thread engine, saved tool selection and server switches without claiming a session loaded them", async () => {
    const args = ["--bot", "b", "--thread", "t"];
    const { code, result, paths } = await check(args);
    expect(code).toBe(0);
    expect(paths).toEqual(["/api/bots?messages=0", "/api/instances", "/api/bots/b/mcp-servers", "/api/bots/b/tool-budget"]);
    expect(result).toEqual({
      ok: true, botId: "b", threadId: "t", instanceId: "online", engine: "available", scopeRefusal: null,
      toolScope: { deny: ["mcp:agents:create_trigger", "mcp:docs:*"] },
      servers: [
        { name: "docs", status: "excluded" }, { name: "news", status: "disabled" },
        { name: "work", status: "unavailable" }, { name: "mail", status: "unverified" }, { name: "chat", status: "off" },
      ],
      lastBotBudget: { listed: 4, limit: 128 },
    });
    expect(await check(args, { allow: [] })).toMatchObject({ code: 1, result: { ok: false, scopeRefusal: "native" } });
    expect(await check(["--bot", "b"])).toMatchObject({ code: 1, result: { engine: "unavailable" } });
    expect(await check(["--bot", "b"], undefined, "removed")).toMatchObject({ code: 1, result: { engine: "missing", scopeRefusal: null } });
  });

  it("requires a visible bot and one of its threads before reading bot settings", async () => {
    for (const args of [["--bot", "missing"], ["--bot", "b", "--thread", "elsewhere"]]) {
      expect(await check(args)).toMatchObject({ code: 7, paths: ["/api/bots?messages=0"] });
    }
    for (const args of [["--thread", "t"], ["--bot", "b", "--fix"], ["--bot", "b", "--wait", "2m"], ["--bot", "b", "--host"]]) {
      expect(await check(args)).toMatchObject({ code: 2, paths: [] });
    }
  });
});
