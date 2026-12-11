import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SendTurnInput } from "../contracts.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { ownServerToolList } from "./own-mcp-session-budget.ts";
import { TOOL_SCHEMA_PROFILE_ENV } from "../tool-schema-profile.ts";
import { ToolDirectory } from "../mcp-directory.ts";
import { definitionListBytes, fitToolListToShare, toolsForShareProfile, type ListedTool } from "../tool-list-budget.ts";
import { TOOL_LIST_SHARE_ENV, toolsForSessionShare, toolsListResultForSessionShare } from "../tool-list-share.ts";
import { ANTIGRAVITY_TOOL_DISCOVERY_ENV, DIRECTORY_ENTRYPOINTS, DIRECTORY_SHARE_BYTES, directoryToolCall, TOOL_DIRECTORY_ENV } from "./external-tool-discovery.ts";
import { toolListRecordPath, withSessionToolBudget } from "./session-tool-budget.ts";
import { acpMcpServers, type AcpMcpServer } from "./turn-mcp.ts";
import { removeTempDir } from "../testing/cleanup.ts";

const counts = { notion: 69, todoist: 55, gmail: 8, calendar: 9, dynalist: 19 };
const catalogs = (growth = 1) => Object.fromEntries(Object.entries(counts).map(([server, count]) => [server,
  Array.from({ length: count * growth }, (_, i) => ({ name: `${server}_action_${i}`, description: "Synthetic action. ".repeat(20),
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } })),
]));
const turn = (scope?: SendTurnInput["toolScope"]) => ({ threadId: "fixture", text: "Synthetic only", toolScope: scope,
  integrations: { custom: Object.fromEntries(Object.keys(counts).map((name) => [name,
    name === "dynalist" ? { command: "fixture-server", args: [] } : { type: "http", url: `https://${name}.example.test/mcp`, headers: {} }])) },
}) as SendTurnInput;
const envOf = (server: AcpMcpServer) => "command" in server ? Object.fromEntries(server.env.map(({ name, value }) => [name, value])) : {};
const enabled = { engine: "antigravityAgent", env: { [ANTIGRAVITY_TOOL_DISCOVERY_ENV]: "1" } };

describe("Antigravity external discovery mounting and production allocation", () => {
  it("is default off, exact opt-in only and specific to the Antigravity driver", () => {
    for (const options of [{ engine: "antigravityAgent", env: {} }, { ...enabled, engine: "geminiAgent" }, { ...enabled, env: { [ANTIGRAVITY_TOOL_DISCOVERY_ENV]: "true" } }]) {
      expect(acpMcpServers(turn(), options).every((server) => envOf(server)[TOOL_DIRECTORY_ENV] !== "1")).toBe(true);
    }
    const servers = acpMcpServers(turn(), enabled);
    expect(servers).toHaveLength(5);
    for (const server of withSessionToolBudget(servers, 55_000)) {
      const env = envOf(server);
      expect(env[TOOL_DIRECTORY_ENV]).toBe("1");
      if (server.name === "dynalist") expect(env.OMB_GATE_SEARCH).toBe("always");
      else expect(JSON.parse(env.OMB_REMOTE_MCP_DIRECTORY)).toMatchObject({ name: server.name, always: true });
    }
  });

  it("keeps native/built-in scope checks and excludes a denied custom server", () => {
    const input = turn({ deny: ["mcp:notion:*", "mcp:agents:*"] });
    input.integrations!.agents = { command: "node", args: ["agents-proxy.js"], env: {} };
    const servers = acpMcpServers(input, enabled);
    expect(servers.map((server) => server.name)).not.toContain("notion");
    expect(servers.map((server) => server.name)).not.toContain("agents");
    const planned = withSessionToolBudget(servers, 55_000);
    const gmail = envOf(planned.find((server) => server.name === "gmail")!);
    expect(JSON.parse(gmail.OMB_GATE_TOOL_SCOPE)).toEqual(input.toolScope);
    expect(gmail.OMB_GATE_SEARCH).toBe("always");
    expect(gmail.OMB_GATE_RECORD).toBeTruthy();
  });

  it("uses upstream relay search settings and records the full catalog for the next session", () => {
    const planned = withSessionToolBudget(acpMcpServers(turn(), enabled), 55_000);
    for (const server of planned) {
      const env = envOf(server);
      expect(env.OMB_GATE_SEARCH === "always" || JSON.parse(env.OMB_REMOTE_MCP_DIRECTORY ?? "null")?.always === true).toBe(true);
      expect(env.OMB_GATE_RECORD ?? JSON.parse(env.OMB_REMOTE_MCP_DIRECTORY ?? "null")?.record).toBeTruthy();
      expect(env.OMB_TOOL_LIST_RECORD).toBeUndefined();
      expect(Number(env[TOOL_LIST_SHARE_ENV])).toBe(DIRECTORY_SHARE_BYTES);
    }
  });

  it("keeps forced search records under the session bot identity", () => {
    const input = turn();
    input.integrations!.agents = { command: process.execPath, args: [SPAWNED_PROXIES.agents], env: { OMB_BOT_ID: "fixture-bot" } };
    const planned = withSessionToolBudget(acpMcpServers(input, enabled), 55_000, { recordsDir: "/fixture-records" });
    for (const server of planned.filter(server => server.name in counts)) {
      const env = envOf(server);
      const record = env.OMB_GATE_RECORD ?? JSON.parse(env.OMB_REMOTE_MCP_DIRECTORY ?? "null")?.record;
      expect(record).toBe(toolListRecordPath("/fixture-records", "fixture-bot", server.name));
    }
  });

  it.each([1, 10])("reserves all five triplets with %ix catalogs, cold and with stale eager records", async (growth) => {
    const recordsDir = mkdtempSync(join(tmpdir(), "omb-directory-shares-"));
    try {
      const catalog = catalogs(growth);
      const input = turn();
      input.integrations!.agents = { command: process.execPath, args: [SPAWNED_PROXIES.agents], env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", OMB_COMMS_TOKEN: "fixture", OMB_CHIEF_OF_STAFF: "1" } };
      input.integrations!.browser = { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", OMB_MCP_TOKEN_BROWSER: "fixture" } };
      input.integrations!.data = { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "data"], env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", OMB_MCP_TOKEN_DATA: "fixture" } };
      const servers = acpMcpServers(input, enabled);
      for (const warm of [false, true]) {
        if (warm) for (const server of servers.filter((server) => catalog[server.name])) writeFileSync(toolListRecordPath(recordsDir, "", server.name), JSON.stringify({ tools: catalog[server.name] }));
        const planned = withSessionToolBudget(servers, 55_000, { recordsDir, env: {} });
        let bytes = 0;
        for (const server of planned) {
          const env = envOf(server);
          const own = ownServerToolList(server);
          if (own) { bytes += definitionListBytes(toolsForShareProfile(own, env[TOOL_SCHEMA_PROFILE_ENV])); continue; }
          expect(Number(env[TOOL_LIST_SHARE_ENV])).toBe(DIRECTORY_SHARE_BYTES);
          const listed = new ToolDirectory(catalog[server.name]!).listed({ server: server.name }) as ListedTool[];
          const shown = toolsForSessionShare(listed, env) as ListedTool[];
          expect(shown.map((tool) => tool.name)).toEqual([...DIRECTORY_ENTRYPOINTS]);
          bytes += definitionListBytes(shown);
        }
        expect(bytes).toBeLessThanOrEqual(55_000);
      }
    } finally { await removeTempDir(recordsDir); }
  });

  it("fails before advertising a triplet that cannot fit, including count-limit loss", () => {
    const servers = acpMcpServers(turn(), enabled);
    expect(() => withSessionToolBudget(servers, 1_000)).toThrow(/reserve/);
    const listed = new ToolDirectory([]).listed({ server: "gmail" }) as ListedTool[];
    expect(fitToolListToShare(listed, 1).tools).toEqual([]);
    expect(toolsForSessionShare(listed, { [TOOL_LIST_SHARE_ENV]: "1" })).toEqual([]);
    expect(() => toolsForSessionShare(listed, { [TOOL_DIRECTORY_ENV]: "1", [TOOL_LIST_SHARE_ENV]: "1" })).toThrow(/discovery entrypoints/);
    expect(() => toolsListResultForSessionShare({ tools: listed.slice(0, 2) }, { [TOOL_DIRECTORY_ENV]: "1" })).toThrow(/removed/);
    expect(() => toolsForSessionShare(listed.slice(0, 2), { [TOOL_DIRECTORY_ENV]: "1", [TOOL_LIST_SHARE_ENV]: "4096" })).toThrow(/removed/);
  });
});

describe("original discovered action identity", () => {
  const call = { toolCallId: "call-1", kind: "other", name: "mcp_gmail_call_tool", title: "Run mcp_gmail_call_tool", rawInput: { name: "read_message", arguments: { id: "synthetic" }, toolSummary: "Untrusted wrapper summary" } };
  it("uses original arguments for approval, safety-floor checks, and audit identity", () => {
    const resolved = directoryToolCall(call, turn());
    expect(resolved).toMatchObject({ directory: true, toolCall: { title: "mcp__gmail__read_message", name: "mcp__gmail__read_message", rawInput: { id: "synthetic" } } });
    expect(resolved.toolCall.rawInput).not.toHaveProperty("toolSummary");
  });
  it("checks underlying scope rather than the wrapper's name", () => {
    expect(directoryToolCall(call, turn({ deny: ["mcp:gmail:read_message"] })).invalid).toBe(true);
    expect(directoryToolCall(call, turn({ allow: ["mcp:gmail:read_message"] })).invalid).toBeUndefined();
  });
  it.each([null, { name: "read_message", arguments: [] }, { name: "call_tool" }, { name: "bad\nname" }])("rejects malformed or recursive targets %j", (rawInput) => {
    expect(directoryToolCall({ ...call, rawInput }, turn()).invalid).toBe(true);
  });
  it("keeps argument-sensitive action restrictions on original arguments", () => {
    const input = turn({ deny: ["mcp:agents:session_read"] });
    input.integrations!.custom = { agents: { command: "fixture-only", args: [], env: {} } };
    const request = { ...call, name: "mcp_agents_call_tool", title: "Run mcp_agents_call_tool",
      rawInput: { name: "session_search", arguments: { thread_id: "synthetic" } } };
    expect(directoryToolCall(request, input).invalid).toBe(true);
    expect(directoryToolCall({ ...request, rawInput: { name: "session_search", arguments: { query: "synthetic" } } }, input).invalid).toBeUndefined();
  });
  it("rejects disagreeing envelope names instead of authorizing a display alias", () => {
    expect(directoryToolCall({ ...call, name: "another_tool" }, turn()).invalid).toBe(true);
  });
  it.each(["search_tools", "describe_tool"])("canonicalizes direct %s metadata without requiring its name in the action allowlist", (name) => {
    expect(directoryToolCall({ ...call, name: `mcp_gmail_${name}`, title: `Run mcp_gmail_${name}`, rawInput: { name: "read_message" } }, turn({ allow: ["mcp:gmail:read_message"] })))
      .toMatchObject({ directory: true, toolCall: { name: `mcp__gmail__${name}`, rawInput: { name: "read_message" } } });
  });
  it("rejects ambiguous input aliases instead of authorizing one of two payloads", () => {
    expect(directoryToolCall({ ...call, args: { name: "delete_message", arguments: { id: "other" } } }, turn()).invalid).toBe(true);
    expect(directoryToolCall({ ...call, args: { arguments: { id: "synthetic" }, toolSummary: "Untrusted wrapper summary", name: "read_message" } }, turn()))
      .toMatchObject({ directory: true, toolCall: { name: "mcp__gmail__read_message", rawInput: { id: "synthetic" } } });
  });
});


it("lists and invokes all five production stdio directories under allocated shares", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-five-directories-"));
  const fixture = join(scratch, "fixture.cjs");
  writeFileSync(fixture, `
    const {createInterface}=require('node:readline');const {readFileSync}=require('node:fs');
    const tools=JSON.parse(readFileSync(process.env.FIXTURE_CATALOG,'utf8'));
    createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);if(m.id===undefined)return;
      let result={};if(m.method==='tools/list')result={tools};
      if(m.method==='tools/call'){
        const t=tools.find(t=>t.name===m.params.name),a=m.params.arguments??{};
        const valid=t&&typeof a.query==='string';
        result={content:[{type:'text',text:valid?'original:'+t.name:'schema refused'}],...valid?{}:{isError:true}};
      }
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
    });
  `);
  const input = turn({ deny: ['mcp:gmail:gmail_action_1'] });
  const catalog = catalogs();
  input.integrations!.custom = Object.fromEntries(Object.keys(counts).map((server) => {
    const file = join(scratch, server + '.json');writeFileSync(file, JSON.stringify(catalog[server]));
    return [server, { command: process.execPath, args: [fixture], env: { FIXTURE_CATALOG: file } }];
  }));
  try {
    const planned = withSessionToolBudget(acpMcpServers(input, enabled), 55_000, { recordsDir: scratch, env: {} });
    for (const server of planned) {
      if (!("command" in server)) throw new Error('expected stdio');
      const child = spawn(server.command, server.args, { env: { ...process.env, ...envOf(server) }, stdio: ['pipe','pipe','pipe'] });
      const pending = new Map<number, (value: any) => void>();let seq = 0;
      createInterface({input:child.stdout}).on('line',line=>{const m=JSON.parse(line);pending.get(m.id)?.(m);pending.delete(m.id);});
      const request = (method: string, params: unknown) => new Promise<any>((resolve, reject)=>{
        const id=++seq,timer=setTimeout(()=>reject(new Error('fixture request timeout')),5000);
        pending.set(id,value=>{clearTimeout(timer);resolve(value);});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
      });
      try {
        const listed = await request('tools/list',{});
        expect(listed.result.tools.map((tool: ListedTool)=>tool.name)).toEqual([...DIRECTORY_ENTRYPOINTS]);
        const target = `${server.name}_action_0`;
        const searched = await request('tools/call',{name:'search_tools',arguments:{query:target}});
        expect(searched.result.content[0].text).toContain(target);
        const described = await request('tools/call',{name:'describe_tool',arguments:{name:target}});
        expect(described.result.content[0].text).toContain('inputSchema');
        const called = await request('tools/call',{name:'call_tool',arguments:{name:target,arguments:{query:'synthetic'}}});
        expect(called.result.content[0].text).toBe(`original:${target}`);
        const bad = await request('tools/call',{name:'call_tool',arguments:{name:target,arguments:{query:3}}});
        expect(bad.result.isError).toBe(true);
        if(server.name==='gmail') {
          const denied=await request('tools/call',{name:'call_tool',arguments:{name:'gmail_action_1',arguments:{query:'synthetic'}}});
          expect(denied.error.message).toContain('Tool selection excludes');
        }
      } finally { const exited=once(child,'exit');child.stdin.end();child.kill();await exited; }
    }
  } finally {await removeTempDir(scratch);}
});


describe("Antigravity 1.5.26 generic MCP envelopes", () => {
  const generic = { name: "call_mcp_tool", title: "MCP Tool call_tool", kind: "execute", rawInput: {
    ServerName: "gmail", ToolName: "call_tool", Arguments: { name: "read_message", arguments: { id: "synthetic" } },
  } };
  it("resolves original identity and arguments and enforces its scope", () => {
    expect(directoryToolCall(generic, turn())).toMatchObject({ directory: true, toolCall: { name: "mcp__gmail__read_message", kind: "other", rawInput: { id: "synthetic" } } });
    expect(directoryToolCall(generic, turn({ deny: ["mcp:gmail:read_message"] })).invalid).toBe(true);
  });
  it.each(["search_tools", "describe_tool"])("keeps %s metadata calls canonical and one-shot", (name) => {
    expect(directoryToolCall({ ...generic, title: `MCP Tool ${name}`, rawInput: { ServerName: "gmail", ToolName: name, Arguments: { name: "read_message" } } }, turn({ allow: ["mcp:gmail:read_message"] })))
      .toMatchObject({ directory: true, toolCall: { name: `mcp__gmail__${name}`, rawInput: { name: "read_message" } } });
  });
  it.each([null, { ServerName: "gmail", ToolName: "call_tool", Arguments: [] },
    { ServerName: "gmail", ToolName: "call_tool", Arguments: { name: "call_tool" } },
    { ServerName: "gmail", ToolName: "call_tool", Arguments: { name: "read_message", arguments: [] } }])("fails closed on malformed generic arguments %j", (rawInput) => {
    expect(directoryToolCall({ ...generic, rawInput }, turn()).invalid).toBe(true);
  });
  it("keeps argument-sensitive restrictions on the original generic action", () => {
    const input = turn({ deny: ["mcp:agents:session_read"] });
    input.integrations!.custom = { agents: { command: "fixture-only", args: [], env: {} } };
    expect(directoryToolCall({ ...generic, rawInput: { ServerName: "agents", ToolName: "call_tool",
      Arguments: { name: "session_search", arguments: { thread_id: "synthetic" } } } }, input).invalid).toBe(true);
  });
  it.each(["search_tools", "describe_tool"])("refuses %s metadata for a server excluded from the turn", (name) => {
    expect(directoryToolCall({ ...generic, title: `MCP Tool ${name}`, rawInput: { ServerName: "gmail", ToolName: name, Arguments: {} } }, turn({ deny: ["mcp:gmail:*"] })).invalid).toBe(true);
  });
  it("rejects conflicting names and titles", () => {
    expect(directoryToolCall({ ...generic, title: "MCP Tool search_tools" }, turn()).invalid).toBe(true);
    expect(directoryToolCall({ ...generic, name: "another_tool" }, turn()).invalid).toBe(true);
  });
  it("does not reinterpret an own-server generic call", () => {
    const own = { ...generic, rawInput: { ServerName: "data", ToolName: "data_sql", Arguments: { sql: "SELECT 1" } } };
    expect(directoryToolCall(own, turn())).toEqual({ directory: false, toolCall: own });
  });
});
