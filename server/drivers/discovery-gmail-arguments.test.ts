import { describe, expect, it, vi } from "vitest";
import { ToolDirectory } from "../mcp-directory.ts";
import { lenientToolValidator } from "../mcp-schema-validator.ts";
import { directoryToolCall } from "./external-tool-discovery.ts";
import type { SendTurnInput } from "../contracts.ts";
const text = { type: "string" }, uids = { type: "array", items: text, minItems: 1 };
const definitions = [
  ["search_messages", { query: text, folder: text, limit: { type: "integer", minimum: 1, maximum: 100 } }, []],
  ["read_message", { uid: text, folder: text, max_chars: { type: "integer", minimum: 100, maximum: 50_000 } }, ["uid"]],
  ["archive_message", { uids, folder: text }, ["uids"]],
  ["trash_message", { uids, folder: text }, ["uids"]],
  ["set_read_status", { uids, read: { type: "boolean" } }, ["uids"]],
  ["add_label", { uids, label: text }, ["uids", "label"]],
  ["create_draft", { to: text, subject: text, body: text }, ["to", "subject", "body"]],
] as const;
const tools = definitions.map(([name, properties, required]) => ({ name, inputSchema: { type: "object", properties, required: [...required], additionalProperties: false } }));
const turn = { threadId: "synthetic-gmail", text: "fixture", integrations: { custom: { "gmail-imap": { command: "never-executed" } } } } as unknown as SendTurnInput;
const envelope = (name: string, args: unknown) => {
  const raw = { ServerName: "gmail-imap", ToolName: "call_tool", Arguments: { name, arguments: args } };
  return { name: "call_mcp_tool", title: "MCP Tool call_tool", rawInput: raw, args: structuredClone(raw) };
};
function fixture() {
  const backend = vi.fn((name: string, args: unknown) => ({ synthetic: true, name, args }));
  const directory = new ToolDirectory(tools, { check: (tool, args) => lenientToolValidator(tool.inputSchema)!(args) ? undefined : ["invalid arguments"] });
  const call = (request: ReturnType<typeof envelope>, input = turn) => {
    const resolved = directoryToolCall(request, input);
    if (!resolved.directory || resolved.invalid) return;
    const name = resolved.toolCall.name.slice("mcp__gmail-imap__".length);
    const validated = directory.call({ name, arguments: resolved.toolCall.rawInput });
    if (!("answer" in validated)) return backend(validated.name, validated.arguments);
  };
  return { backend, call };
}
describe("credential-free parameterized Gmail-shaped directory calls", () => {
  it.each([
    ["search_messages", { query: 'from:fixture@example.invalid "旅行"', folder: "INBOX", limit: 1 }],
    ["read_message", { uid: "42", folder: "INBOX", max_chars: 100 }],
    ["archive_message", { uids: ["42", "43"], folder: "INBOX" }],
    ["trash_message", { uids: ["42"] }],
    ["set_read_status", { uids: ["42"], read: false }],
    ["add_label", { uids: ["42", "43"], label: 'Synthetic / "旅行"' }],
    ["create_draft", { to: "fixture@example.invalid", subject: 'Synthetic "quote"', body: "Line one\n旅行\\end" }],
  ])("preserves %s identity and typed arguments to a synthetic backend", (name, args) => {
    const f = fixture();
    expect(f.call(envelope(name, args))).toEqual({ synthetic: true, name, args });
    expect(f.backend).toHaveBeenCalledExactlyOnceWith(name, args);
  });
  it.each([
    ["search_messages", { limit: 0 }], ["search_messages", { limit: 101 }],
    ["search_messages", { query: ["wrong"] }], ["read_message", {}],
    ["read_message", { uid: 42 }], ["read_message", { uid: "42", max_chars: 50_001 }],
    ["archive_message", { uids: [] }], ["archive_message", { uids: "42" }],
    ["trash_message", { uids: [42] }], ["set_read_status", { uids: ["42"], read: "false" }],
    ["add_label", { uids: ["42"] }],
    ["create_draft", { to: ["fixture@example.invalid"], subject: "test", body: "test" }],
    ["create_draft", { to: "fixture@example.invalid", subject: "test" }],
    ["read_message", { uid: "42", unexpected: true }], ["unknown_action", {}],
  ])("does not dispatch invalid %s arguments %j", (name, args) => {
    const f = fixture();
    expect(f.call(envelope(name, args))).toBeUndefined();
    expect(f.backend).not.toHaveBeenCalled();
  });
  it.each(["missing-name", "unknown-server", "scope", "divergent-input", "spoof-title"])("does not dispatch %s envelopes", kind => {
    const f = fixture(), request = envelope("search_messages", { limit: 1 });
    let input = turn;
    if (kind === "missing-name") { Object.assign(request.rawInput, { Arguments: {} }); request.args = structuredClone(request.rawInput); }
    if (kind === "unknown-server") { request.rawInput.ServerName = "unconfigured"; request.args = structuredClone(request.rawInput); }
    if (kind === "scope") input = { ...turn, toolScope: { deny: ["mcp:gmail-imap:search_messages"] } };
    if (kind === "divergent-input") request.args.Arguments.arguments = {};
    if (kind === "spoof-title") request.title = "MCP Tool other";
    expect(f.call(request, input)).toBeUndefined();
    expect(f.backend).not.toHaveBeenCalled();
  });
});
