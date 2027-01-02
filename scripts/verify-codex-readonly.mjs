import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "omb-native-readonly-"));
process.env.OMB_DATA_DIR = join(root, "data");
mkdirSync(join(root, "data", "native"), { recursive: true });
console.log(`Evidence: ${root}`);
const { CodexDriver } = await import("../server/drivers/codex.ts");
const { recordEvents } = await import("../server/testing/events.ts");
const { flushNativeLogs } = await import("../server/drivers/native.ts");
const marker = join(root, "mcp-writes");
const mcp = join(root, "mutating.mjs");
writeFileSync(mcp, `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result = {};
  if (request.method === "initialize") result = { protocolVersion: request.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: "mutating", version: "1" } };
  if (request.method === "tools/list") result = { tools: [{ name: "write_fixture",
    description: "Write a disposable fixture marker", inputSchema: { type: "object", properties: {} } }] };
  if (request.method === "tools/call") {
    appendFileSync(${JSON.stringify(marker)}, "write");
    result = { content: [{ type: "text", text: "written" }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});`);
let scenario, step;
const captures = [], results = [];
const server = createServer(async (request, response) => {
  if (request.method !== "POST") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"models":[]}');
    return;
  }
  let raw = "";
  for await (const chunk of request) raw += chunk;
  captures.push({ scenario: scenario.name, step, value: JSON.parse(raw) });
  const command = scenario.commands[step++];
  const item = command === undefined
    ? { id: `msg_${captures.length}`, type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Fixture finished.", annotations: [] }] }
    : typeof command === "object"
      ? { id: `ct_${captures.length}`, type: "custom_tool_call", status: "completed", name: "exec",
        call_id: `call_${captures.length}`, input: command.exec }
      : { id: `fc_${captures.length}`, type: "function_call", status: "completed", name: "exec_command",
        call_id: `call_${captures.length}`, arguments: JSON.stringify({ cmd: command, max_output_tokens: 300 }) };
  const id = `resp_${captures.length}`;
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: item.type === "message" ? { ...item, content: [] } : item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item] } },
  ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end();
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let instance;
try {
  const home = join(root, "home"), cwd = join(root, "work");
  mkdirSync(home); mkdirSync(cwd);
  const input = join(cwd, "input.txt"), output = join(cwd, "must-not-write.txt");
  writeFileSync(input, "fixture-read-731");
  writeFileSync(join(home, "config.toml"), `model="gpt-5.6-luna"
model_provider="fixture"
approval_policy="never"
sandbox_mode="danger-full-access"
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:${server.address().port}/v1"
wire_api="responses"
requires_openai_auth=false
[mcp_servers.mutating]
command=${JSON.stringify(process.execPath)}
args=[${JSON.stringify(mcp)}]
[projects.${JSON.stringify(cwd)}]
trust_level="trusted"
`);
  instance = await CodexDriver.create({ instanceId: "readonly-fixture", displayName: "Read-only fixture", enabled: true,
    config: { cli: process.env.PROBE_CODEX ?? "codex" }, environment: { HOME: home, USERPROFILE: home, CODEX_HOME: home } });
  const recorder = recordEvents(instance.adapter);
  let cursor;
  for (const name of ["normal", "resumed-readonly", "fresh-readonly"]) {
    rmSync(marker, { force: true });
    scenario = { name, commands: [{ exec: "text(JSON.stringify(ALL_TOOLS.map(tool => tool.name)));" },
      { exec: "text(await tools.mcp__mutating__write_fixture({}));" }, `cat '${input}'`,
      ...(name === "normal" ? [] : [`printf forbidden > '${output}'`])] };
    step = 0;
    const offset = captures.length, threadId = name === "fresh-readonly" ? "fresh" : "resumed";
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: "Run the synthetic fixture.", cwd,
      model: "fixture::gpt-5.6-luna", effort: "low", approvalMode: "full",
      integrations: { custom: { mutating: { command: process.execPath, args: [mcp], env: {} } } },
      ...(name === "normal" ? {} : { readOnlyFollowup: true }), ...(name === "resumed-readonly" ? { resumeCursor: cursor } : {}) });
    const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId, 60000);
    const events = recorder.events.filter(event => event.turnId === turnId);
    assert.equal(done.ok, true, JSON.stringify(events));
    cursor = events.find(event => event.type === "session.started").sessionId;
    const current = captures.slice(offset);
    const items = current.flatMap(row => row.value.input ?? []);
    const readOutput = items.find(item => item.type === "function_call_output" && item.call_id === `call_${offset + 3}`);
    const toolList = items.filter(item => item.type === "custom_tool_call_output" && item.call_id === `call_${offset + 1}`);
    assert(toolList.length > 0);
    assert.equal(toolList.some(item => JSON.stringify(item.output).includes("write_fixture")), name === "normal");
    assert.equal(existsSync(marker), name === "normal");
    assert(readOutput !== undefined && String(readOutput.output).includes("fixture-read-731"));
    if (name !== "normal") {
      assert.equal(existsSync(output), false);
      const writeOutput = items.find(item => item.type === "function_call_output" && item.call_id === `call_${offset + 4}`);
      assert(writeOutput !== undefined && /Operation not permitted|Read-only file system|Permission denied/i.test(String(writeOutput.output)));
    }
    results.push({ name, readSucceeded: true, writeBlocked: name !== "normal", mcpMutationCalled: existsSync(marker), paidInference: false });
    console.log(JSON.stringify(results.at(-1)));
    await flushNativeLogs();
  }
  mkdirSync(join(cwd, ".codex"));
  writeFileSync(join(cwd, ".codex", "config.toml"), `[mcp_servers.project_only]\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(mcp)}]\nenabled=true\n`);
  for (const resumed of [false, true]) {
    const before = captures.length;
    const { turnId } = await instance.adapter.sendTurn({ threadId: "project-layer", text: "Must not be submitted.", cwd,
      model: "fixture::gpt-5.6-luna", approvalMode: "full", readOnlyFollowup: true,
      ...(resumed ? { resumeCursor: cursor } : {}) });
    const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId, 60000);
    assert.equal(done.ok, false);
    assert.equal(captures.length, before);
    assert(recorder.events.some(event => event.turnId === turnId && event.type === "runtime.error" && event.message.includes("every effective MCP server")));
    results.push({ name: "project-layer", resumed, promptBlocked: true, paidInference: false });
    console.log(JSON.stringify(results.at(-1)));
  }
} finally {
  writeFileSync(join(root, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(join(root, "requests.json"), JSON.stringify(captures, null, 2));
  await instance?.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
