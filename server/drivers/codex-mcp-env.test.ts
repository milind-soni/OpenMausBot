import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { botBox } from "../bot-box/box.ts";
import { boxEnvironment } from "../bot-box/env.ts";
import { ensureDirs, NATIVE_DIR } from "../config.ts";
import type { SendTurnInput, StdioMcpSpec } from "../contracts.ts";
import { SERVER_ENV_PREFIX } from "../mcp-server-env.ts";
import { useCodexTurns } from "../testing/codex-driver-turns.ts";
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

describe("the variables of a Codex bot's tool servers", () => {
  const fx = useCodexTurns();

  const server = (name: string, env: Record<string, string>): StdioMcpSpec => {
    mkdirSync(join(fx.scratch, "got"), { recursive: true });
    writeFileSync(join(fx.scratch, "server.mjs"), TOOL_SERVER);
    return { command: process.execPath, args: [join(fx.scratch, "server.mjs"), join(fx.scratch, "got", `${name}.json`)], env };
  };
  const received = (name: string): Record<string, string> => JSON.parse(readFileSync(join(fx.scratch, "got", `${name}.json`), "utf8"));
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
    expect(["one", "two", "three", "none"].map((name) => received(name).API_KEY)).toEqual(["value-of-one", "value-of-two", "value-of-three", undefined]);
    expect(Object.keys(received("one")).filter((name) => name.startsWith("OMB_") || name === "ELECTRON_RUN_AS_NODE")).toEqual([]);
  });

  it("reach the team's apps and a member's own apps apart, each with its own token", async () => {
    await fx.create();
    await run({ integrations: { composio: server("team", { OMB_CONNECTOR_TOKEN: "team-token" }), composioOwn: server("member", { OMB_CONNECTOR_TOKEN: "member-token" }) } });
    expect([received("team").OMB_CONNECTOR_TOKEN, received("member").OMB_CONNECTOR_TOKEN]).toEqual(["team-token", "member-token"]);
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
    expect(received("own")).toMatchObject(own);
    expect(of(received("other")).slice(2)).toEqual(names.slice(2).map(() => undefined));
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
    expect(received("one").API_KEY).toBe("old");
    const { resumeCursor } = await fx.recorder.until((event) => event.type === "session.started") as { resumeCursor?: string };
    await run({ resumeCursor, integrations: { custom: { one: server("one", { API_KEY: "new" }), two } } });
    expect([received("one").API_KEY, received("two").API_KEY]).toEqual(["new", "value-of-two"]);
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
});
