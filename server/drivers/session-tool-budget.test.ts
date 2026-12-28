// The native Antigravity CLI's session budget over every server of a session: OpenMausBot's own, the connected apps and
// the person's own servers behind OpenMausBot's relays. The CLI leaves out a session's largest tools first once their
// definitions pass its budget (kept about 58,700 bytes of ~100 tools on 1.5.16 to 1.5.18), which reads as "every tool
// over about 950 bytes is dropped" once a connected-apps server adds dozens of tools.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DATA_TOOLS } from "../data/tools.ts";
import { ToolDirectory, type CatalogTool } from "../mcp-directory.ts";
import { fitToolList } from "../mcp-tool-schema.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { TOOL_SHARE_HEADER } from "../routes/own-mcp-http-path.ts";
import { cliDrops } from "../testing/cli-tool-drop.ts";
import { whopLikeCatalog } from "../testing/whop-like-catalog.ts";
import { workspaceAppsLikeCatalog } from "../testing/workspace-apps-like-catalog.ts";
import {
  ANTIGRAVITY_CLI_TOOL_BUDGET, definitionListBytes, PROTECTED_TOOLS, TOOL_KEEP_HEADROOM, toolListFloorBytes, toolsForShareProfile, type ListedTool,
} from "../tool-list-budget.ts";
import { readRecordedToolList, recordToolList, TOOL_LIST_RECORD_ENV, TOOL_LIST_SHARE_ENV, toolsForSessionShare } from "../tool-list-share.ts";
import { TOOL_SCHEMA_PROFILE_ENV, toolSchemaProfile } from "../tool-schema-profile.ts";
import { agentsToolList } from "./agents-mcp.ts";
import { antigravityCliTakesHttpMcp, antigravityCliToolBudget, antigravityLazyMcpServers } from "./antigravity-acp.ts";
import { acpSessionMcpServers } from "./own-mcp-http.ts";
import { withSessionToolShares } from "./own-mcp-session-budget.ts";
// The browser's list as its endpoint serves it: the engine's tools and the script tool the router adds.
import { BROWSER_CATALOG as BROWSER_TOOLS } from "./own-mcp-session-budget.ts";
import { LAZY_NAMES_RESERVE, SESSION_TOOL_BUDGET_ENV, toolListRecordPath, UNKNOWN_LIST_RESERVE, withSessionToolBudget } from "./session-tool-budget.ts";
import { acpMcpServers, type AcpMcpServer } from "./turn-mcp.ts";
import type { SendTurnInput } from "../contracts.ts";

const CLI_DROP_FLOOR = 58_700;
const HARNESS = "http://127.0.0.1:8799";
const CHIEF = { OMB_CHIEF_OF_STAFF: "1", OMB_COMPUTER_SELECTION: "1" };
const gemini = toolSchemaProfile("gemini")!;
type Stdio = Extract<AcpMcpServer, { command: string }>;

const pairs = (record: Record<string, string>) => Object.entries(record).map(([name, value]) => ({ name, value }));
const envOf = (server: AcpMcpServer) => ("command" in server ? Object.fromEntries(server.env.map(({ name, value }) => [name, value])) : {});
const agents: Stdio = { name: "agents", command: process.execPath, args: [SPAWNED_PROXIES.agents],
  env: pairs({ OMB_HARNESS_URL: HARNESS, OMB_COMMS_TOKEN: "comms", OMB_BOT_ID: "b1", OMB_THREAD_ID: "t1", ...CHIEF }) };
const harness = (kind: string): Stdio => ({ name: kind, command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, kind],
  env: pairs({ OMB_HARNESS_URL: HARNESS, [`OMB_MCP_TOKEN_${kind.toUpperCase()}`]: `${kind}-capability`, [TOOL_SCHEMA_PROFILE_ENV]: "gemini" }) });
const relay = (name: string, script: string): Stdio => ({ name, command: process.execPath, args: [script], env: pairs({ OMB_BOT_ID: "b1", [TOOL_SCHEMA_PROFILE_ENV]: "gemini" }) });
const composio = relay("composio", SPAWNED_PROXIES.connectors);
const workspace = relay("workspace", SPAWNED_PROXIES.mcpGate);
/** The same server behind a gate that names its upstream, so it can be served through a tool search. */
const searchableWorkspace: Stdio = { ...workspace, env: [...workspace.env, { name: "OMB_GATE_UPSTREAM", value: "{}" }] };

/** What each relayed server really lists, after the gemini profile its relay applies first. */
const LISTS: Record<string, readonly ListedTool[]> = {
  composio: fitToolList(workspaceAppsLikeCatalog(), gemini) as ListedTool[],
  workspace: fitToolList(whopLikeCatalog().slice(0, 30), gemini) as ListedTool[],
};
const OWN: Record<string, readonly ListedTool[]> = { agents: agentsToolList(CHIEF).listed as ListedTool[], browser: BROWSER_TOOLS, data: DATA_TOOLS as readonly ListedTool[] };

/** Each server's list as the engine is shown it under the planned servers: own servers by their profile, relays by
 * their share (recording as they go). */
function shown(planned: AcpMcpServer[]): Record<string, ListedTool[]> {
  return Object.fromEntries(planned.map((server) => {
    const env = envOf(server);
    if (server.name in OWN) return [server.name, toolsForShareProfile(OWN[server.name]!, env[TOOL_SCHEMA_PROFILE_ENV]) as ListedTool[]];
    const remote = env.OMB_REMOTE_MCP_DIRECTORY ? JSON.parse(env.OMB_REMOTE_MCP_DIRECTORY) as { always?: boolean; record?: string } : undefined;
    const search = env.OMB_GATE_SEARCH === "always" ? { record: env.OMB_GATE_RECORD } : remote?.always ? remote : undefined;
    if (search?.record) recordToolList(search.record, LISTS[server.name]!);
    const listed = search ? new ToolDirectory(LISTS[server.name]! as readonly CatalogTool[]).listed({ server: server.name }) : LISTS[server.name]!;
    const tools = toolsForSessionShare(listed, env);
    return [server.name, tools as ListedTool[]];
  }));
}
const flat = (lists: Record<string, ListedTool[]>) => Object.entries(lists).flatMap(([server, tools]) => tools.map((tool) => ({ ...tool, name: `${server}/${tool.name}` })));

/** Every protected tool a server lists before any share, it still lists. */
function expectProtectedKept(lists: Record<string, ListedTool[]>): void {
  for (const [server, tools] of Object.entries(lists)) {
    const before = server in OWN ? OWN[server]! : LISTS[server]!;
    const kept = tools.map((tool) => tool.name);
    for (const name of before.map((tool) => tool.name).filter((name) => PROTECTED_TOOLS.includes(name))) expect(kept, server).toContain(name);
  }
}

function plan(servers: AcpMcpServer[], recordsDir: string, env: NodeJS.ProcessEnv = {}) {
  const logged: string[] = [];
  return { planned: withSessionToolBudget(servers, ANTIGRAVITY_CLI_TOOL_BUDGET, { env, recordsDir, log: (line) => logged.push(line) }), logged };
}


/** The relay gets what the own servers leave at their shortest: all its tools but at most three, in order. wait_until's
 * thread fields (thread_idle, then the other threads it can wait on), automation_event and the room fields list_threads
 * and post_to_room gained took the room its last ones had. */
function expectRelayKeepsAllButThree(lists: Record<string, readonly ListedTool[]>): void {
  const relayed = lists.composio!.map((tool) => tool.name);
  expect(relayed).toEqual(LISTS.composio!.map((tool) => tool.name).filter((name) => relayed.includes(name)));
  expect(LISTS.composio!.length - relayed.length).toBeLessThanOrEqual(3);
}
describe("the session's tool budget over every server", () => {
  const session = [agents, harness("browser"), harness("data"), composio];

  it("keeps custom-only relay estimates separate by turn owner, selection and effective count limit", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const docs = Array.from({ length: 10 }, (_, n) => ({ name: `lookup_${n}` }));
    const planFor = (botId: string, limit?: number, selection?: string) => {
      const servers = ["docs", "notes"].map((name) => ({ ...workspace, name,
        env: limit === undefined ? [] : pairs({ OMB_TOOL_LIMIT: String(limit) }) }));
      return withSessionToolBudget(servers, ANTIGRAVITY_CLI_TOOL_BUDGET, { recordsDir, botId, selection, env: {} }).map(envOf);
    };
    const fresh = planFor("b")[0]!;
    const check = () => {
      const current = planFor("b")[0]!;
      expect(current[TOOL_LIST_SHARE_ENV]).toBe(fresh[TOOL_LIST_SHARE_ENV]);
      expect(toolsForSessionShare(docs, { [TOOL_LIST_SHARE_ENV]: current[TOOL_LIST_SHARE_ENV] })).toHaveLength(10);
    };
    check();
    const other = planFor("a");
    recordToolList(other[0]![TOOL_LIST_RECORD_ENV]!, [{ name: "lookup" }]);
    check();
    recordToolList(other[1]![TOOL_LIST_RECORD_ENV]!, Array.from({ length: 100 }, (_, n) => ({ name: `notes_${n}` })));
    check();
    for (const restricted of [planFor("b", 0), planFor("b", 1), planFor("b", undefined, "docs-only")]) {
      recordToolList(restricted[0]![TOOL_LIST_RECORD_ENV]!, []);
      check();
    }
    recordToolList(fresh[TOOL_LIST_RECORD_ENV]!, docs);
    expect(planFor("b")[0]![TOOL_LIST_RECORD_ENV]).toBe(fresh[TOOL_LIST_RECORD_ENV]);
    expect(planFor("b")[0]![TOOL_LIST_SHARE_ENV]).not.toBe(fresh[TOOL_LIST_SHARE_ENV]);
  });

  it("a Chief with 74 connected-app tools: without it the CLI leaves out a whole size class, Drive, Docs and Photos with own tools", () => {
    const ownOnly = withSessionToolShares(session, ANTIGRAVITY_CLI_TOOL_BUDGET, () => {});
    const lists = { ...shown(ownOnly.filter((server) => server.name in OWN)), composio: [...LISTS.composio!] };
    const dropped = cliDrops(flat(lists), CLI_DROP_FLOOR);
    expect(dropped).toEqual(expect.arrayContaining(["agents/trigger", "composio/GOOGLEDRIVE_FIND_FILE", "composio/GOOGLEDOCS_CREATE_DOCUMENT"]));
    expect(dropped.some((name) => name.startsWith("composio/GMAIL_"))).toBe(false);
  });

  it("first session, nothing recorded: the relay is set aside what the own servers leave at their shortest, and the CLI drops nothing", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const { planned } = plan(session, recordsDir);
    const ownFloor = Object.values(OWN).reduce((sum, tools) => sum + toolListFloorBytes(tools), 0);
    const share = Number(envOf(planned[3]!)[TOOL_LIST_SHARE_ENV]);
    expect(share).toBeGreaterThanOrEqual(ANTIGRAVITY_CLI_TOOL_BUDGET - ownFloor - 2);
    expect(share).toBeGreaterThanOrEqual(UNKNOWN_LIST_RESERVE);
    const lists = shown(planned);
    for (const [server, tools] of Object.entries(OWN)) expect(lists[server]!.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
    expectRelayKeepsAllButThree(lists);
    expect(cliDrops(flat(lists), CLI_DROP_FLOOR)).toEqual([]);
  });

  it("next session: the relay's record sizes every share at one cut, and the CLI still drops nothing", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    shown(plan(session, recordsDir).planned);
    const { planned } = plan(session, recordsDir);
    const lists = shown(planned);
    for (const [server, tools] of Object.entries(OWN)) expect(lists[server]!.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
    expectRelayKeepsAllButThree(lists);
    expect(cliDrops(flat(lists), CLI_DROP_FLOOR)).toEqual([]);
    for (const [server, tools] of Object.entries(lists)) {
      const relayed = new Set(tools.map((tool) => tool.name));
      const before = server in OWN ? OWN[server]! : LISTS[server]!.filter((tool) => relayed.has(tool.name));
      tools.forEach((tool, index) => {
        expect(tool.name).toBe(before[index]!.name);
        expect((tool.inputSchema as { required?: unknown }).required).toEqual((before[index]!.inputSchema as { required?: unknown }).required);
      });
    }
  });

  it("a session that cannot fit even at its shortest serves the person's own servers through a tool search, and keeps every own tool listed", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const big = [...session, searchableWorkspace];
    LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, 120), gemini) as ListedTool[];
    try {
      shown(plan(big, recordsDir).planned);
      const { planned, logged } = plan(big, recordsDir);
      const lists = shown(planned);
      expect(lists.workspace!.map((tool) => tool.name)).toEqual(["search_tools", "describe_tool", "call_tool"]);
      for (const [server, tools] of Object.entries(OWN)) expect(lists[server]!.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
      // The relay gets what the own servers leave. That is all its tools but at most four: the browser's script tool
      // (about 330 bytes even at its shortest), propose_profile's picture, the home-screen widget tools and the automation
      // event tool took the room the last ones had.
      const relayed = lists.composio!.map((tool) => tool.name);
      expect(relayed).toEqual(LISTS.composio!.map((tool) => tool.name).filter((name) => relayed.includes(name)));
      expect(LISTS.composio!.length - relayed.length).toBeLessThanOrEqual(4);
      expect(cliDrops(flat(lists), CLI_DROP_FLOOR)).toEqual([]);
      expect(logged[0]).toBe("[mcp] this session's MCP tools are over the 55000-byte tool budget, so workspace is served through a tool search");
    } finally {
      LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, 30), gemini) as ListedTool[];
    }
  });

  it("a session that cannot fit even at its shortest: the relays leave out their largest tools, own servers keep theirs, and the CLI leaves out none", () => {
    const big = [...session, workspace];
    for (const size of [30, 60, 90, 120]) {
      LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, size), gemini) as ListedTool[];
      try {
        const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
        shown(plan(big, recordsDir).planned);
        const { planned, logged } = plan(big, recordsDir);
        const lists = shown(planned);
        // Left to the CLI, the cut takes the Chief's hand-off first: the protected tools are the largest still whole.
        const unfitted = { ...shown(withSessionToolShares(big, ANTIGRAVITY_CLI_TOOL_BUDGET, () => {}).filter((server) => server.name in OWN)), composio: [...LISTS.composio!], workspace: [...LISTS.workspace] };
        if (size >= 60) expect(cliDrops(flat(unfitted), CLI_DROP_FLOOR), `${size}`).toContain("agents/coordinate_bots");
        expect(cliDrops(flat(lists), CLI_DROP_FLOOR), `${size}`).toEqual([]);
        expect(Object.values(lists).reduce((sum, tools) => sum + definitionListBytes(tools), 0), `${size}`).toBeLessThanOrEqual(ANTIGRAVITY_CLI_TOOL_BUDGET + TOOL_KEEP_HEADROOM);
        for (const server of Object.keys(OWN)) expect(lists[server]!.map((tool) => tool.name), `${size} ${server}`).toEqual(OWN[server]!.map((tool) => tool.name));
        expectProtectedKept(lists);
        expect(lists.composio!.length + lists.workspace!.length, `${size}`).toBeLessThan(LISTS.composio!.length + LISTS.workspace.length);
        expect(logged, `${size}`).toEqual([expect.stringMatching(/^\[mcp\] this session's MCP tools \(agents, browser, data, composio, workspace\) come to \d+ bytes at their shortest, \d+ over the 55000-byte tool budget; each server leaves out its largest tools, never a protected one, the relayed servers first, so the engine leaves out none$/)]);
      } finally {
        LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, 30), gemini) as ListedTool[];
      }
    }
  });

  it("first session over the budget, nothing recorded yet: the unknown relays take what is left, and the CLI leaves out none", () => {
    LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, 120), gemini) as ListedTool[];
    try {
      const lists = shown(plan([...session, workspace], mkdtempSync(join(tmpdir(), "stb-"))).planned);
      expect(cliDrops(flat(lists), CLI_DROP_FLOOR)).toEqual([]);
      for (const server of Object.keys(OWN)) expect(lists[server]!.map((tool) => tool.name)).toEqual(OWN[server]!.map((tool) => tool.name));
      expectProtectedKept(lists);
    } finally {
      LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, 30), gemini) as ListedTool[];
    }
  });

  it("with a server it does not relay, still keeps every protected tool of the ones it sizes", () => {
    const notes: Stdio = { name: "notes", command: "npx", args: ["notes-mcp"], env: [] };
    LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, 120), gemini) as ListedTool[];
    try {
      const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
      const servers = [...session, workspace, notes];
      shown(plan(servers, recordsDir).planned.filter((server) => server.name !== "notes"));
      const sized = plan(servers, recordsDir).planned.filter((server) => server.name !== "notes");
      const lists = shown(sized);
      expect(Object.values(lists).reduce((sum, tools) => sum + definitionListBytes(tools), 0)).toBeLessThanOrEqual(ANTIGRAVITY_CLI_TOOL_BUDGET + TOOL_KEEP_HEADROOM - UNKNOWN_LIST_RESERVE);
      expectProtectedKept(lists);
    } finally {
      LISTS.workspace = fitToolList(whopLikeCatalog().slice(0, 30), gemini) as ListedTool[];
    }
  });

  it("a report-like session (17 app tools, a 255-tool server, five browser servers of 25) keeps every agents tool and drops none", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const apps = LISTS.composio!;
    LISTS.composio = apps.slice(0, 17);
    const mine = ["rea", "playwright", "playwright-2", "playwright-3", "playwright-4", "playwright-5"];
    LISTS.rea = fitToolList(whopLikeCatalog(255), gemini) as ListedTool[];
    for (const name of mine.slice(1)) LISTS[name] = fitToolList(whopLikeCatalog(25, 200), gemini) as ListedTool[];
    const servers = [...session, ...mine.map((name) => ({ ...searchableWorkspace, name }))];
    try {
      shown(plan(servers, recordsDir).planned);
      const lists = shown(plan(servers, recordsDir).planned);
      expect(lists.agents!.map((tool) => tool.name)).toEqual(OWN.agents!.map((tool) => tool.name));
      expect(lists.rea!.map((tool) => tool.name)).toEqual(["search_tools", "describe_tool", "call_tool"]);
      expect(cliDrops(flat(lists), CLI_DROP_FLOOR)).toEqual([]);
      expect(readRecordedToolList(toolListRecordPath(recordsDir, "b1", JSON.stringify(["rea", null, null, "gemini"])))).toHaveLength(255);
    } finally {
      for (const name of mine) delete LISTS[name];
      LISTS.composio = apps;
    }
  });

  it("a URL server's proxy searches too, keeping its tool selection; core servers and other names never do", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const scope = { allow: ["mcp:notes:*"] };
    const notes = { ...relay("notes", SPAWNED_PROXIES.mcpRemote), env: [...relay("notes", SPAWNED_PROXIES.mcpRemote).env, { name: "OMB_REMOTE_MCP_DIRECTORY", value: JSON.stringify({ name: "notes", toolScope: scope }) }] };
    const odd = { ...relay("Odd Name", SPAWNED_PROXIES.mcpRemote) };
    LISTS.notes = fitToolList(whopLikeCatalog(200), gemini) as ListedTool[];
    LISTS["Odd Name"] = fitToolList(whopLikeCatalog(5), gemini) as ListedTool[];
    try {
      shown(plan([...session, notes, odd], recordsDir).planned);
      const { planned } = plan([...session, notes, odd], recordsDir);
      expect(JSON.parse(envOf(planned[4]!).OMB_REMOTE_MCP_DIRECTORY!)).toEqual({ toolScope: scope, name: "notes", always: true, record: toolListRecordPath(recordsDir, "b1", JSON.stringify(["notes", null, null, "gemini"])) });
      expect(envOf(planned[4]!)[TOOL_LIST_RECORD_ENV]).toBeUndefined();
      expect(envOf(planned[5]!).OMB_REMOTE_MCP_DIRECTORY).toBeUndefined();
      expect(envOf(planned[3]!).OMB_GATE_SEARCH).toBeUndefined();
    } finally {
      delete LISTS.notes;
      delete LISTS["Odd Name"];
    }
  });

  it("gives every relay its share and a record path in its environment, any earlier one replaced; own servers keep theirs in the profile", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const stale = { ...composio, env: [...composio.env, { name: TOOL_LIST_SHARE_ENV, value: "1" }] };
    const { planned } = plan([agents, harness("browser"), stale, workspace], recordsDir);
    for (const server of planned.slice(2)) {
      const env = envOf(server);
      expect(("command" in server ? server.env : []).filter(({ name }) => name === TOOL_LIST_SHARE_ENV)).toHaveLength(1);
      expect(Number(env[TOOL_LIST_SHARE_ENV])).toBeGreaterThan(UNKNOWN_LIST_RESERVE - 1);
      expect(env[TOOL_LIST_RECORD_ENV]).toMatch(new RegExp(`^${recordsDir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
      expect(env[TOOL_SCHEMA_PROFILE_ENV]).toBe("gemini");
    }
    expect(envOf(planned[0]!)[TOOL_SCHEMA_PROFILE_ENV]).toMatch(/^listShare:\d+$/);
    expect(envOf(planned[0]!)[TOOL_LIST_RECORD_ENV]).toBeUndefined();
  });

  it("OMB_SESSION_TOOL_BUDGET=0 shares the budget among own servers only, as before, and leaves every relay alone", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const { planned } = plan(session, recordsDir, { [SESSION_TOOL_BUDGET_ENV]: "0" });
    expect(planned).toEqual(withSessionToolShares(session, ANTIGRAVITY_CLI_TOOL_BUDGET, () => {}));
    expect(planned[3]).toBe(composio);
  });

  it("counts a server it does not relay without touching it, and says so", () => {
    const notes: Stdio = { name: "notes", command: "npx", args: ["notes-mcp"], env: [] };
    const { planned, logged } = plan([agents, notes], mkdtempSync(join(tmpdir(), "stb-")));
    expect(planned[1]).toBe(notes);
    expect(logged).toContain(`[mcp] notes: not relayed by OpenMausBot, so not fitted to the session's tool budget (${UNKNOWN_LIST_RESERVE} bytes set aside each)`);
  });

  it("sizes the computer's bridge wherever the computer runs (this computer, Local VM, VPS), from source or the built app", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const built = (name: string) => `C:\\Program Files\\OpenMausBot\\resources\\server\\${name}.js`;
    const bridges = [SPAWNED_PROXIES.localComputer, SPAWNED_PROXIES.containerMcp, SPAWNED_PROXIES.vpsContainerMcp, built("container-mcp"), built("vps-container-mcp")];
    for (const script of bridges) {
      const { planned, logged } = plan([agents, { ...relay("computer", script), args: [script, "docker", "omb-local-vm"] }], recordsDir);
      const env = envOf(planned[1]!);
      expect(Number(env[TOOL_LIST_SHARE_ENV]), script).toBeGreaterThan(UNKNOWN_LIST_RESERVE - 1);
      expect(env[TOOL_LIST_RECORD_ENV], script).toContain(recordsDir);
      expect(logged.join("\n"), script).not.toContain("not relayed");
    }
    const lookalike = relay("computer", built("my-container-mcp"));
    expect(plan([agents, lookalike], recordsDir).planned[1]).toBe(lookalike);
  });

  it("names the recorded tools the CLI refuses for their name, whatever their size", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const long = { name: `GOOGLEDRIVE_${"X".repeat(50)}`, description: "d", inputSchema: { type: "object" } };
    toolsForSessionShare([long], envOf(plan([composio], recordsDir).planned[0]!));
    const { logged } = plan([composio], recordsDir);
    expect(logged).toContain(`[mcp] composio: the engine refuses 1 tool(s) whose name as mcp_composio_<tool> is over 64 characters or not [a-zA-Z0-9_-]: ${long.name}`);
  });

  it("reaches the relays by stdio and own servers by URL or stdio alike, OMB_OWN_MCP_HTTP=0 included", () => {
    const init = { agentInfo: { name: "Antigravity ACP Server" } };
    for (const transport of ["advertised", "stdio"] as const) {
      const sent = acpSessionMcpServers(session, transport, init, antigravityCliTakesHttpMcp, antigravityCliToolBudget);
      const browser = sent.find((server) => server.name === "browser")!;
      if (transport === "advertised") expect("headers" in browser && browser.headers.some(({ name }) => name === TOOL_SHARE_HEADER)).toBe(true);
      else expect(envOf(browser)[TOOL_SCHEMA_PROFILE_ENV]).toMatch(/^listShare:\d+$/);
      expect(Number(envOf(sent.find((server) => server.name === "composio")!)[TOOL_LIST_SHARE_ENV])).toBeGreaterThan(0);
    }
    expect(acpSessionMcpServers(session, "stdio", { agentInfo: { name: "antigravity-acp" } }, antigravityCliTakesHttpMcp, antigravityCliToolBudget)).toBe(session);
  });

  it("is within the budget in the definitions the CLI writes, every own list included", () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    shown(plan(session, recordsDir).planned);
    const lists = shown(plan(session, recordsDir).planned);
    expect(definitionListBytes(flat(lists))).toBeLessThan(CLI_DROP_FLOOR);
  });

  it("with a tool selection, every server behind the gate: own servers still sized by their lists, the connected apps given the rest", () => {
    const turn = {
      threadId: "t1", text: "x", toolScope: { allow: ["mcp:agents:*", "mcp:browser:*", "mcp:data:*", "mcp:composio:*", "native:*"] },
      integrations: {
        agents: { command: process.execPath, args: [SPAWNED_PROXIES.agents], env: { ...envOf(agents) } },
        browser: { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: { OMB_HARNESS_URL: HARNESS, OMB_MCP_TOKEN_BROWSER: "b" } },
        data: { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "data"], env: { OMB_HARNESS_URL: HARNESS, OMB_MCP_TOKEN_DATA: "d" } },
        composio: { command: process.execPath, args: [SPAWNED_PROXIES.connectors], env: { OMB_BOT_ID: "b1" } },
      },
    } as SendTurnInput;
    const built = acpMcpServers(turn, { engine: "antigravityAgent" });
    expect(built.every((server) => "command" in server && server.args[0] === SPAWNED_PROXIES.mcpGate)).toBe(true);
    const sent = acpSessionMcpServers(built, "advertised", { agentInfo: { name: "Antigravity ACP Server" } }, antigravityCliTakesHttpMcp, antigravityCliToolBudget);
    const share = (name: string) => Number(envOf(sent.find((server) => server.name === name)!)[TOOL_LIST_SHARE_ENV]);
    for (const [name, tools] of Object.entries(OWN)) expect(share(name)).toBeGreaterThanOrEqual(toolListFloorBytes(tools));
    expect(share("composio")).toBeGreaterThan(UNKNOWN_LIST_RESERVE);
    expect(["agents", "browser", "data", "composio"].reduce((sum, name) => sum + share(name), 0)).toBeLessThanOrEqual(ANTIGRAVITY_CLI_TOOL_BUDGET + TOOL_KEEP_HEADROOM);
  });

  it("with a tool selection and over the budget, own servers behind the gate keep their place, the connected apps give way, and the CLI leaves out none", () => {
    const turn = {
      threadId: "t1", text: "x", toolScope: { allow: ["mcp:agents:*", "mcp:browser:*", "mcp:data:*", "mcp:composio:*", "native:*"] },
      integrations: {
        agents: { command: process.execPath, args: [SPAWNED_PROXIES.agents], env: { ...envOf(agents) } },
        browser: { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: { OMB_HARNESS_URL: HARNESS, OMB_MCP_TOKEN_BROWSER: "b" } },
        data: { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "data"], env: { OMB_HARNESS_URL: HARNESS, OMB_MCP_TOKEN_DATA: "d" } },
        composio: { command: process.execPath, args: [SPAWNED_PROXIES.connectors], env: { OMB_BOT_ID: "b1" } },
      },
    } as SendTurnInput;
    const built = acpMcpServers(turn, { engine: "antigravityAgent" });
    const apps = [...LISTS.composio!, ...fitToolList(whopLikeCatalog().slice(0, 120), gemini) as ListedTool[]];
    const recordsDir = mkdtempSync(join(tmpdir(), "stb-"));
    const listOf = (name: string) => (name in OWN ? OWN[name]! : apps);
    for (const server of plan(built, recordsDir).planned) toolsForSessionShare(listOf(server.name), envOf(server));
    const { planned } = plan(built, recordsDir);
    const lists = Object.fromEntries(planned.map((server) => [server.name, toolsForSessionShare(listOf(server.name), envOf(server)) as ListedTool[]]));
    expect(cliDrops(flat(lists), CLI_DROP_FLOOR)).toEqual([]);
    for (const server of Object.keys(OWN)) expect(lists[server]!.map((tool) => tool.name), server).toEqual(OWN[server]!.map((tool) => tool.name));
    expect(lists.composio!.length).toBeLessThan(apps.length);
    expect(lists.agents!.map((tool) => tool.name)).toContain("coordinate_bots");
  });
});

describe("servers the engine lazy-loads", () => {
  const native = (version: string) => ({ agentInfo: { name: "Antigravity ACP Server", version } });

  it("shares the budget among the eager servers only, on native CLI 1.5.26 and newer", () => {
    const servers = [agents, composio];
    const recordsDir = mkdtempSync(join(tmpdir(), "omb-lazy-"));
    const planned = withSessionToolBudget(servers, 55_000, { botId: "b1", recordsDir, lazy: antigravityLazyMcpServers(native("1.6.4")), log: () => {} });
    expect(planned[1]).toEqual({ ...composio, env: [...composio.env, { name: TOOL_LIST_RECORD_ENV, value: expect.stringContaining(recordsDir) }] });
    expect(planned[0]).not.toBe(servers[0]);
    expect(planned[0]).toEqual(withSessionToolBudget([servers[0]!], 55_000 - LAZY_NAMES_RESERVE, { botId: "b1", log: () => {} })[0]);
  });

  it("makes room for the names of a server's hundreds of lazy tools by shortening the agents list, never by leaving a tool out", () => {
    for (const count of [400, 3_000]) {
      const tools: ListedTool[] = Array.from({ length: count }, (_, index) => ({ name: `workspace_lookup_${index}` }));
      const recordsDir = mkdtempSync(join(tmpdir(), "omb-lazy-"));
      const session = () => withSessionToolBudget([agents, workspace], ANTIGRAVITY_CLI_TOOL_BUDGET, { botId: "b1", recordsDir, env: {}, lazy: antigravityLazyMcpServers(native("1.6.4")), log: () => {} });
      const agentsShown = (planned: AcpMcpServer[]) => toolsForShareProfile(OWN.agents!, envOf(planned[0]!)[TOOL_SCHEMA_PROFILE_ENV]);
      const first = session();
      expect(toolsForSessionShare(tools, envOf(first[1]!)), `${count}`).toEqual(tools);
      const next = agentsShown(session());
      expect(definitionListBytes(next), `${count}`).toBeLessThan(definitionListBytes(agentsShown(first)));
      expect(next.map((tool) => tool.name), `${count}`).toEqual(OWN.agents!.map((tool) => tool.name));
      const names = tools.reduce((sum, tool) => sum + Buffer.byteLength(`mcp_workspace_${tool.name}`), 0);
      if (count === 400) expect(definitionListBytes(next) + names).toBeLessThanOrEqual(CLI_DROP_FLOOR);
    }
  });

  it("leaves a lazy relay as it is with OMB_SESSION_TOOL_BUDGET=0", () => {
    const planned = withSessionToolBudget([agents, composio], ANTIGRAVITY_CLI_TOOL_BUDGET, { env: { [SESSION_TOOL_BUDGET_ENV]: "0" }, lazy: antigravityLazyMcpServers(native("1.6.4")), log: () => {} });
    expect(planned[1]).toBe(composio);
  });

  it("shares it among every server on an engine that loads them all up front", () => {
    expect(antigravityLazyMcpServers(native("1.5.18"))).toBeUndefined();
    expect(antigravityLazyMcpServers({ agentInfo: { name: "antigravity-acp", version: "1.6.4" } })).toBeUndefined();
    expect(antigravityLazyMcpServers(native("1.5.26"))?.("computer")).toBe(true);
    expect(antigravityLazyMcpServers(native("1.5.26"))?.("agents")).toBe(false);
  });
});
