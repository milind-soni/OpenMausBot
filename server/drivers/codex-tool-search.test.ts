import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { gateServer } from "../mcp-gate-config.ts";
import { recordToolList } from "../tool-list-share.ts";
import { noteToolUse, useToolUsageFile } from "../tool-usage.ts";
import { codexToolSearch } from "./codex-tool-search.ts";
import { toolListRecordPath } from "./session-tool-budget.ts";

const UPSTREAM = `
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const result = msg.method === "tools/list"
    ? { tools: [{ name: "create_deal", description: "Create a deal in the CRM", inputSchema: { type: "object", properties: { title: { type: "string" } } } }] }
    : msg.method === "tools/call" ? { content: [{ type: "text", text: "ran " + msg.params.name + " " + JSON.stringify(msg.params.arguments) }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-codex-search-"));
  useToolUsageFile(join(dir, "usage.json"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const tools = (count: number, chars: number) => Array.from({ length: count }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(chars) }));
const turn = { threadId: "thread-1", botId: "bot-1", text: "go", model: "gpt-5.5" };

describe("Codex without a hosted tool search", () => {
  it("leaves the core to Codex and gives every other server a search, forced for those the recorded menu leaves out", () => {
    const records = join(dir, "records");
    recordToolList(toolListRecordPath(records, "bot-1", "crm"), tools(60, 2_000));
    recordToolList(toolListRecordPath(records, "bot-1", "notes"), tools(3, 100));
    const searchOf = codexToolSearch(turn, true, ["crm", "notes", "fresh", "data"], records);
    expect(searchOf("agents")).toBeUndefined();
    expect(searchOf("composio")).toBeUndefined();
    expect(searchOf("crm")).toEqual({ always: true, record: toolListRecordPath(records, "bot-1", "crm") });
    expect(searchOf("notes")).toEqual({ record: toolListRecordPath(records, "bot-1", "notes") });
    expect(searchOf("fresh")).toEqual({ record: toolListRecordPath(records, "bot-1", "fresh") });
    expect(searchOf("data")).toEqual({ record: toolListRecordPath(records, "bot-1", "data") });
    expect(codexToolSearch(turn, false, ["crm"], records)("crm")).toBeUndefined();
  });

  it("lists a server the bot uses ahead of one it does not", () => {
    const records = join(dir, "records");
    recordToolList(toolListRecordPath(records, "bot-1", "crm"), tools(20, 3_000));
    recordToolList(toolListRecordPath(records, "bot-1", "mail"), tools(20, 3_000));
    noteToolUse("bot-1", "mail", "send");
    const searchOf = codexToolSearch({ ...turn, threadId: "thread-2" }, true, ["crm", "mail"], records);
    expect(searchOf("mail")?.always).toBeUndefined();
    expect(searchOf("crm")?.always).toBe(true);
  });

  it("finds and runs a left-out command server's tool through the gate Codex starts", async () => {
    const upstream = join(dir, "crm.cjs");
    writeFileSync(upstream, UPSTREAM);
    const spec = gateServer({ name: "crm", server: { command: process.execPath, args: [upstream] }, threadId: "thread-1", budget: 0,
      directory: { always: true }, configEnvName: `OMB_GATE_CONFIG_${"a".repeat(64)}` })!;
    const child = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.env }, stdio: ["pipe", "pipe", "inherit"] });
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const ask = async (id: number, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return JSON.parse((await replies.next()).value as string);
    };
    try {
      expect((await ask(1, "tools/list", {})).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["search_tools", "describe_tool", "call_tool"]);
      const found = await ask(2, "tools/call", { name: "search_tools", arguments: { query: "create a deal" } });
      expect(JSON.parse(found.result.content[0].text).matches[0].name).toBe("create_deal");
      const ran = await ask(3, "tools/call", { name: "call_tool", arguments: { name: "create_deal", arguments: { title: "Acme" } } });
      expect(ran.result.content[0].text).toBe('ran create_deal {"title":"Acme"}');
    } finally { child.kill(); }
  });
});
