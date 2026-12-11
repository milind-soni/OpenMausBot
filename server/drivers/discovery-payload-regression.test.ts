import { describe, expect, it } from "vitest";
import { ToolDirectory } from "../mcp-directory.ts";
import { lenientToolValidator } from "../mcp-schema-validator.ts";
import { directoryToolCall } from "./external-tool-discovery.ts";
import type { SendTurnInput } from "../contracts.ts";
import { fitToolListResult } from "../mcp-tool-schema.ts";
import { toolSchemaProfile } from "../tool-schema-profile.ts";
const schema = { type: "object", properties: { pages: { type: "array", items: { type: "object", properties: { title: { type: "string" }, Person: { type: "array", items: { type: "string" } }, refs: { type: "array", items: { anyOf: [{ type: "string" }, { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }] } } }, required: ["title", "Person", "refs"], additionalProperties: false } } }, required: ["pages"], additionalProperties: false };
const tools = [{ name: "create_rows", inputSchema: schema }];
const validate = lenientToolValidator(schema)!;
const directory = () => new ToolDirectory(tools, { check: (_tool, args) => validate(args) ? undefined : ["invalid"] });
const turn = { threadId: "fixture", text: "fixture", integrations: { custom: { fixture: { command: "fixture" } } } } as unknown as SendTurnInput;
const rows = (count: number) => ({ pages: Array.from({ length: count }, (_, i) => ({ title: `行${i} \\"\n`, Person: i % 2 ? [] : ["person-a", "person-b"], refs: ["ref-a", { id: "ref-b" }] })) });
const envelope = (args: unknown, id = "call-1") => ({ toolCallId: id, name: "call_mcp_tool", title: "MCP Tool call_tool", rawInput: { ServerName: "fixture", ToolName: "call_tool", Arguments: { name: "create_rows", arguments: args } } });
describe("synthetic payload regressions", () => {
  it.each([1, 4, 20])("preserves %i rows through resolution and validation", count => {
    const args = rows(count), resolved = directoryToolCall(envelope(args), turn);
    expect(resolved.invalid).toBeUndefined(); expect(resolved.toolCall.name).toBe("mcp__fixture__create_rows");
    expect(resolved.toolCall.rawInput).toEqual(args);
    expect(directory().call({ name: "create_rows", arguments: resolved.toolCall.rawInput })).toEqual({ name: "create_rows", arguments: args });
  });
  it.each([[null], null, "{broken", { pages: [null] }, { pages: [{ title: "x", Person: "x", refs: [] }] }])("refuses malformed payload %j", args => {
    const resolved = directoryToolCall(envelope(args), turn);
    expect(!resolved.invalid && !("answer" in directory().call({ name: "create_rows", arguments: args }))).toBe(false);
  });
  it("pairs three delayed out-of-order results", async () => {
    const completion: string[] = [];
    const results = await Promise.all([1, 4, 20].map(async (count, i) => {
      const id = `call-${i}`, resolved = directoryToolCall(envelope(rows(count), id), turn);
      expect(resolved.invalid).toBeUndefined();
      expect("answer" in directory().call({ name: "create_rows", arguments: resolved.toolCall.rawInput })).toBe(false);
      await new Promise(resolve => setTimeout(resolve, [30, 15, 1][i])); completion.push(id);
      return { id: resolved.toolCall.toolCallId, count: resolved.toolCall.rawInput.pages.length };
    }));
    expect(completion).toEqual(["call-2", "call-1", "call-0"]);
    expect(results).toEqual([{ id: "call-0", count: 1 }, { id: "call-1", count: 4 }, { id: "call-2", count: 20 }]);
  });
  it.each(["server", "action", "divergent", "spoof-title"])("rejects scope ambiguity %s", variant => {
    const call = envelope(rows(4));
    const scoped = { ...turn, toolScope: { deny: [variant === "server" ? "mcp:fixture:*" : "mcp:fixture:create_rows"] } } as SendTurnInput;
    if (variant === "divergent") Object.assign(call, { args: {} });
    if (variant === "spoof-title") call.title = "MCP Tool other";
    expect(directoryToolCall(call, ["server", "action"].includes(variant) ? scoped : turn).invalid).toBe(true);
  });
  it("retains nested fields under Gemini fitting and caps", () => {
    expect(fitToolListResult({ tools }, toolSchemaProfile("gemini"))).toEqual({ tools });
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThan(55_000);
    expect(Buffer.byteLength(JSON.stringify(schema))).toBeLessThan(2_000);
  });
});
