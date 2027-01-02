import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import { botBox } from "../bot-box/box.ts";
import { boxEnvironment } from "../bot-box/env.ts";
import { ensureDirs, NATIVE_DIR } from "../config.ts";
import type { SendTurnInput, StdioMcpSpec } from "../contracts.ts";
import { SERVER_ENV_PREFIX } from "../mcp-server-env.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { processIsAlive, useCodexTurns } from "../testing/codex-driver-turns.ts";
import { mountMcpServer } from "./codex-mcp-mount.ts";
import { flushNativeLogs } from "./native.ts";

const TOOL_SERVER = `import { createInterface } from "node:readline"; import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], JSON.stringify(process.env));
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}).on("close", () => process.exit(0));
`;

const toolServer = (scratch: string, name: string, env: Record<string, string>): StdioMcpSpec => {
  mkdirSync(join(scratch, "got"), { recursive: true });
  writeFileSync(join(scratch, "server.mjs"), TOOL_SERVER);
  return { command: process.execPath, args: [join(scratch, "server.mjs"), join(scratch, "got", `${name}.json`)], env };
};
const received = (scratch: string, name: string): Record<string, string> => JSON.parse(readFileSync(join(scratch, "got", `${name}.json`), "utf8"));

describe("the variables of a Codex bot's tool servers", () => {
  const fx = useCodexTurns();
  const server = (name: string, env: Record<string, string>) => toolServer(fx.scratch, name, env);
  const run = async (turn: Partial<SendTurnInput> & Pick<SendTurnInput, "integrations">) => {
    process.env.FAKE_CODEX_MCP_START = "1";
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "codex.json");
    rmSync(join(fx.scratch, "got"), { recursive: true, force: true });
    mkdirSync(join(fx.scratch, "got"));
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-server-env", text: "go", ...turn });
    expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    return JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; env: Record<string, string>; calls: Array<{ method: string; params: any }> };
  };
  const threeKeys = () => ({ one: server("one", { API_KEY: "value-of-one" }), two: server("two", { API_KEY: "value-of-two" }), three: server("three", { API_KEY: "value-of-three" }) });

  it("reach each of a person's servers as configured when three use one name", async () => {
    await fx.create();
    await run({ integrations: { custom: { ...threeKeys(), none: server("none", {}) } } });
    expect(["one", "two", "three", "none"].map((name) => received(fx.scratch, name).API_KEY)).toEqual(["value-of-one", "value-of-two", "value-of-three", undefined]);
    expect(Object.keys(received(fx.scratch, "one")).filter((name) => name.startsWith("OMB_") || name === "ELECTRON_RUN_AS_NODE")).toEqual([]);
  });

  it("reach the team's apps and a member's own apps apart, each with its own token", async () => {
    await fx.create();
    await run({ integrations: { composio: server("team", { OMB_CONNECTOR_TOKEN: "team-token" }), composioOwn: server("member", { OMB_CONNECTOR_TOKEN: "member-token" }) } });
    expect([received(fx.scratch, "team").OMB_CONNECTOR_TOKEN, received(fx.scratch, "member").OMB_CONNECTOR_TOKEN]).toEqual(["team-token", "member-token"]);
  });

  it("never change Codex's own environment, whatever name a person's server uses", async () => {
    await fx.create();
    const names = ["PATH", "HOME", "HTTPS_PROXY", "NODE_OPTIONS", "CODEX_HOME", "OPENAI_API_KEY", "OPENMAUSBOT_CHATGPT_TOKEN", "NO_PROXY", "ANY_NAME"];
    const of = (env: Record<string, string>) => names.map((name) => env[name]);
    const before = await run({ integrations: { custom: { none: server("none", {}) } } });
    const own = { PATH: join(fx.scratch, "bin"), HOME: fx.scratch, HTTPS_PROXY: "http://proxy.example.test:1", NODE_OPTIONS: "--no-warnings", CODEX_HOME: "/elsewhere",
      OPENAI_API_KEY: "a-servers-key", OPENMAUSBOT_CHATGPT_TOKEN: "a-servers-token", NO_PROXY: "*", ANY_NAME: "x" };
    const after = await run({ threadId: "t-server-env-2", integrations: { custom: { own: server("own", own), other: server("other", { API_KEY: "k" }) } } });
    expect(of(after.env)).toEqual(of(before.env));
    expect(received(fx.scratch, "own")).toMatchObject(own);
    expect(of(received(fx.scratch, "other")).slice(2)).toEqual(names.slice(2).map(() => undefined));
  });

  it("are in no argument, thread setting or log, and are kept from the bot's shell", async () => {
    ensureDirs();
    await fx.create();
    const seen = await run({ integrations: { custom: threeKeys(), composio: server("team", { OMB_CONNECTOR_TOKEN: "value-of-team" }), composioOwn: server("member", { OMB_CONNECTOR_TOKEN: "value-of-member" }) } });
    await flushNativeLogs();
    const logs = readdirSync(NATIVE_DIR).map((file) => readFileSync(join(NATIVE_DIR, file), "utf8")).join("\n");
    expect(logs).toContain("mcp_servers.one.env_vars");
    expect(JSON.stringify([seen.argv, seen.calls]) + logs).not.toContain("value-of-");
    const started = seen.calls.find((call) => call.method === "thread/start")!;
    expect(started.params.config["shell_environment_policy.exclude"]).toEqual([`${SERVER_ENV_PREFIX}*`, "OMB_CONNECTOR_TOKEN"]);
    expect(Object.entries(seen.env).filter(([, value]) => value.startsWith("value-of-")).map(([name]) => name).filter((name) => !name.startsWith(SERVER_ENV_PREFIX))).toEqual(["OMB_CONNECTOR_TOKEN"]);
  });

  it("are the new ones on a conversation's next turn after a key changed", async () => {
    await fx.create();
    const two = server("two", { API_KEY: "value-of-two" });
    await run({ integrations: { custom: { one: server("one", { API_KEY: "old" }), two } } });
    expect(received(fx.scratch, "one").API_KEY).toBe("old");
    const { resumeCursor } = await fx.recorder.until((event) => event.type === "session.started") as { resumeCursor?: string };
    await run({ resumeCursor, integrations: { custom: { one: server("one", { API_KEY: "new" }), two } } });
    expect([received(fx.scratch, "one").API_KEY, received(fx.scratch, "two").API_KEY]).toEqual(["new", "value-of-two"]);
  });
});

describe("servers with a long inline program", () => {
  const fx = useCodexTurns();
  const PROGRAM = `require("node:fs").appendFileSync(process.argv[1], [process.argv[2], process.env.API_KEY, process.pid].join(" ") + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const answer = process.argv[2] === "refuses" ? { error: { code: -32000, message: "no" } }
    : { result: method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } : { tools: [] } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\\n");
}).on("close", () => process.exit(0));`;

  it("are each started once from a file, and only one that fails is named at the turn's end", async () => {
    await fx.create();
    process.env.FAKE_CODEX_MCP_START = "1";
    const temp = join(fx.scratch, "server-tmp"), starts = join(fx.scratch, "starts");
    mkdirSync(temp);
    const long = (name: string): StdioMcpSpec => ({ command: process.execPath, args: ["-e", PROGRAM, starts, name, "x".repeat(20_000)], env: { API_KEY: `key-of-${name}`, TMPDIR: temp, TEMP: temp, TMP: temp } });
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "long.json");
    await fx.instance.adapter.sendTurn({ threadId: "t-long", text: "go", integrations: { custom: { answers: long("answers"), refuses: long("refuses") } } });
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "mcp_startup_failed", mcpFailed: ["refuses"] });
    const started = readFileSync(starts, "utf8").trim().split("\n").sort().map((line) => line.split(" "));
    expect(started.map(([name, key]) => [name, key])).toEqual([["answers", "key-of-answers"], ["refuses", "key-of-refuses"]]);
    const config = JSON.parse(readFileSync(dump, "utf8")).calls.find((call: { method: string }) => call.method === "thread/start").params.config;
    for (const name of ["answers", "refuses"]) expect(config[`mcp_servers.${name}.args`].at(-1)).toBe(SPAWNED_PROXIES.mcpStart);
    await vi.waitFor(() => expect(started.filter(([, , pid]) => processIsAlive(Number(pid)))).toEqual([]), { timeout: 15_000, interval: 50 });
    // Windows ends a stopped launcher's children with it, before mcp-start.ts can remove its emptied folder: a later start does.
    expect(readdirSync(temp).flatMap((folder) => readdirSync(join(temp, folder)))).toEqual([]);
    if (process.platform !== "win32") await vi.waitFor(() => expect(readdirSync(temp)).toEqual([]), { timeout: 15_000, interval: 50 });
  }, 60_000);

  it("are the only ones whose OMB_MCP_START_ variables are the app's own", () => {
    const env: Record<string, string | undefined> = {}, config: Record<string, unknown> = {};
    mountMcpServer(config, env, "small", { command: "small", args: [], env: { OMB_MCP_START_KEY: "value-of-small" } }, "prompt", {}, new Set(), [], true);
    expect(JSON.stringify(config)).not.toContain("value-of-small");
    expect(Object.values(env)).toEqual(["value-of-small"]);
  });
});

describe("a turn with a tool selection", () => {
  const fx = useCodexTurns();
  const PROXY = { HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "intranet.example.test" };
  const url = (address: string) => ({ type: "http" as const, url: address, headers: { authorization: "Bearer value-of-url" } });
  const cases: Array<[string, Record<string, string>, () => SendTurnInput["integrations"], string[]]> = [
    ["a URL server behind a proxy", PROXY, () => ({ custom: { docs: url("https://docs.example.test/mcp") } }), ["docs"]],
    ["an https and an http URL server", PROXY, () => ({ custom: { docs: url("https://docs.example.test/mcp"), local: url("http://local.example.test/mcp") } }), ["docs", "local"]],
    ["the team's apps and a member's own", {}, () => ({ composio: toolServer(fx.scratch, "team", { OMB_CONNECTOR_TOKEN: "team-token" }), composioOwn: toolServer(fx.scratch, "member", { OMB_CONNECTOR_TOKEN: "member-token" }) }),
      ["openmausbot_connectors", "openmausbot_own_apps"]],
  ];

  it.each(cases)("runs with %s, mounted alike at launch and in the thread", async (_name, environment, integrations, mounts) => {
    await fx.create({ environment: { ...environment, FAKE_CODEX_MCP_OVERRIDES: "1" } });
    if (!Object.keys(environment).length) process.env.FAKE_CODEX_MCP_START = "1";
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "scoped.json");
    await fx.instance.adapter.sendTurn({ threadId: "t-scoped-env", text: "go", toolScope: { allow: ["native:*", ...["docs", "local", "composio", OWN_APPS_SERVER].map((name) => `mcp:${name}:*`)] }, integrations: integrations() });
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; env: Record<string, string>; calls: Array<{ method: string; params: any }> };
    const servers = seen.calls.find((call) => call.method === "thread/start")!.params.config.mcp_servers as Record<string, { command: string; args: string[]; env_vars: string[] }>;
    expect(Object.keys(servers)).toEqual(mounts);
    for (const [name, server] of Object.entries(servers)) {
      expect(seen.argv).toContain(`mcp_servers.${name}.args=${JSON.stringify(server.args)}`);
      expect(seen.argv).toContain(`mcp_servers.${name}.env_vars=${JSON.stringify(server.env_vars)}`);
      expect(server.env_vars.filter((variable) => seen.env[variable] === undefined)).toEqual([]);
    }
    if (!Object.keys(environment).length) expect(["team", "member"].map((name) => received(fx.scratch, name).OMB_CONNECTOR_TOKEN)).toEqual(["team-token", "member-token"]);
  });

  describe("when Codex's environment already has a mount's variable with another value", () => {
    const taken = `OMB_GATE_CONFIG_${createHash("sha256").update("one").digest("hex")}`;
    const turn = () => ({ threadId: "t-scoped-taken", text: "go", toolScope: { allow: ["native:*", "mcp:one:*"] }, integrations: { custom: { one: toolServer(fx.scratch, "one", { API_KEY: "value-of-one" }) } } });

    it("still starts the server with its own value", async () => {
      await fx.create({ environment: { [taken]: "another", FAKE_CODEX_MCP_OVERRIDES: "1" } });
      process.env.FAKE_CODEX_MCP_START = "1";
      const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "taken.json");
      await fx.instance.adapter.sendTurn(turn());
      expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).env[taken]).toBe("another");
      expect(received(fx.scratch, "one").API_KEY).toBe("value-of-one");
    });

    it.each([["another value", { ELECTRON_RUN_AS_NODE: "0" }], ["one more variable", { ELECTRON_RUN_AS_NODE: "1", EXTRA: "x" }], ["none", {}]])("sends no prompt when Codex reports the mount's literal variables with %s", async (_name, env) => {
      await fx.create({ environment: { [taken]: "another", FAKE_CODEX_MCP_OVERRIDES: "1", FAKE_CODEX_MCP_ENV: JSON.stringify(env) } });
      const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "taken.json");
      await fx.instance.adapter.sendTurn(turn());
      expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false });
      expect(JSON.stringify(fx.recorder.events)).toContain("outside the selected configuration");
      expect(existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")).calls.filter((call: { method: string }) => call.method === "turn/start") : []).toEqual([]);
    });
  });
});

describe("a person's server in the bot box", () => {
  it("passes the box's allow-list under its own names only, without the names no box may have or the box's proxy", () => {
    vi.spyOn(botBox, "enabled").mockReturnValue(true);
    const env: Record<string, string | undefined> = { WOO_KEY: "ck" }, config: Record<string, unknown> = {};
    mountMcpServer(config, env, "woo", { command: "woo", args: [], env: { WOO_KEY: "ck", OPENMAUSBOT_TOKEN: "t", OMB_LICENSE_KEY: "l", HTTPS_PROXY: "http://out.example.test" } },
      "prompt", {}, new Set(), ["HTTPS_PROXY"], true);
    const inBox = boxEnvironment(env);
    expect(Object.entries(inBox).map(([name, value]) => [name.replace(/^OMB_SERVER_ENV_[a-f0-9]{32}_/, "own:"), value])).toEqual([["own:WOO_KEY", "ck"]]);
    expect(config["mcp_servers.woo.env_vars"]).toEqual([...Object.keys(inBox), "HTTPS_PROXY"]);
    vi.restoreAllMocks();
  });

  it("passes it the same way when its long inline program is started from a file", () => {
    vi.spyOn(botBox, "enabled").mockReturnValue(true);
    const env: Record<string, string | undefined> = {}, config: Record<string, unknown> = {};
    mountMcpServer(config, env, "woo", { command: "python3", args: ["-c", "INLINE-PROGRAM", "x".repeat(20_000)], env: { WOO_KEY: "ck", OPENMAUSBOT_TOKEN: "t", OMB_LICENSE_KEY: "l" } },
      "prompt", {}, new Set(), [], true);
    const inBox = boxEnvironment(env);
    expect(Object.entries(inBox).map(([name, value]) => [name.replace(/^OMB_SERVER_ENV_[a-f0-9]{32}_/, "own:"), value])).toEqual([["own:WOO_KEY", "ck"], ["own:ELECTRON_RUN_AS_NODE", "1"]]);
    expect(config["mcp_servers.woo.env_vars"]).toEqual(Object.keys(inBox));
    expect(JSON.stringify(config["mcp_servers.woo.args"])).not.toContain("INLINE-PROGRAM");
    vi.restoreAllMocks();
  });
});
