import { mcpStdioServer } from "../../mcp-gate-config.ts";
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createAcpDriver } from "./core.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const makeDriver: typeof createAcpDriver = process.env.OUTCOME_DRIVER_MODULE ? (await import(process.env.OUTCOME_DRIVER_MODULE)).createAcpDriver : createAcpDriver;
const driver = makeDriver({ driverKind: "antigravityAgent", displayName: "Synthetic outcomes", defaultCli: join(root, "server/testing/fake-acp-cli.ts"),
  nativeSource: "outcome-fixture.acp", loginNote: "unused", models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
  spawnArgs: () => [], pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true });

const cases = [
  { name: "empty-final", steps: [], effects: 0, reason: "empty_turn", shown: "" },
  { name: "nested-object-as-json", steps: [{ id: "invalid", arguments: JSON.stringify({ page_id: "synthetic-page", properties: { title: { text: "synthetic" } } }) }], effects: 0, reason: "invalid_discovered_action", shown: "invalid format" },
  { name: "invalid-with-explanation", steps: [{ id: "invalid", arguments: "{}", after: "The input was rejected before the action could run." }], effects: 0, reason: "invalid_discovered_action", shown: "invalid format" },
  { name: "nested-object", steps: [{ id: "nested", arguments: { value: "nested", nested: { nullable: null, rows: [{ enabled: true }] } } }], effects: 1, reason: null, shown: "1 reported completed" },
  { name: "post-success-text", steps: [{ id: "success", arguments: { value: "x" }, after: "The synthetic action returned a receipt." }], effects: 1, reason: null, shown: "1 reported completed" },
  { name: "progress-invalid", steps: [{ id: "invalid", arguments: "{}", preamble: "Working" }], effects: 0, reason: "invalid_discovered_action", shown: "invalid format" },
  { name: "schema", steps: [{ id: "schema", arguments: { value: 1 } }], effects: 0, reason: "unknown_action_outcome", shown: "outcome unknown" },
  { name: "valid", steps: [{ id: "valid", arguments: { value: "synthetic-private-canary" }, duplicate: true }], effects: 1, reason: null, shown: "1 reported completed" },
  { name: "human-denial", steps: [{ id: "denial", arguments: { value: "x" } }], effects: 0, reason: "user_denied", shown: "denied by you", deny: true },
  { name: "backend", steps: [{ id: "backend", arguments: { value: "backend-failure" } }], effects: 1, reason: "action_failed", shown: "effects may be partial or unknown" },
  { name: "missing-completion", steps: [{ id: "unknown", arguments: { value: "x" }, status: "in_progress" }], effects: 1, reason: "unknown_action_outcome", shown: "outcome unknown" },
  { name: "sibling", steps: [{ id: "good", arguments: { value: "x" } }, { id: "bad", arguments: "{}" }], effects: 1, reason: "partial_action_outcome", shown: "1 reported completed" },
  { name: "corrected-unbound", steps: [{ id: "bad", arguments: "{}" }, { id: "new", arguments: { value: "x" } }], effects: 1, reason: "partial_action_outcome", shown: "correction of a rejected attempt is not established" },
  { name: "cancel", steps: [{ id: "cancel", arguments: { value: "x" } }], effects: 0, reason: "cancelled", shown: "cancelled", cancel: true },
  { name: "catalog", steps: [{ id: "catalog", action: "retired", arguments: {} }], effects: 0, reason: "unknown_action_outcome", shown: "outcome unknown" },
  { name: "scope", steps: [{ id: "scope", arguments: { value: "x" } }], effects: 0, reason: "security_rejected", shown: "scope or identity", scope: true },
];
for (const approvalMode of ["full", "ask"] as const) it.each(cases)(`${approvalMode}: $name real ACP and MCP processes`, async scenario => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-outcomes-"));
  const steps = join(scratch, "steps.json"), sink = join(scratch, "sink.ndjson");
  writeFileSync(steps, JSON.stringify(scenario.steps));
  const backend = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    res.setHeader("content-type", "application/json");
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    let result: unknown = {};
    if (msg.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1" } };
    if (msg.method === "tools/list") result = { tools: [{ name: "write", inputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" }, nested: { type: "object", additionalProperties: true } }, additionalProperties: false } }] };
    if (msg.method === "tools/call") {
      appendFileSync(sink, JSON.stringify(msg.params) + "\n");
      result = { content: [{ type: "text", text: "synthetic receipt" }], ...(msg.params.arguments.value === "backend-failure" ? { isError: true } : {}) };
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  const address = backend.address();
  if (!address || typeof address === "string") throw new Error("fixture listener missing");
  const mounted = mcpStdioServer({ type: "http", headers: {}, url: `http://127.0.0.1:${address.port}/mcp` }, { directory: { name: "synthetic", always: true } })!;
  const instance = await driver.create({ instanceId: `outcomes-${approvalMode}-${scenario.name}`, displayName: "Fixture", enabled: true, config: driver.defaultConfig(),
    environment: { OMB_ANTIGRAVITY_TOOL_DISCOVERY: "1", FAKE_ACP_MODE: "outcome-steps", FAKE_ACP_OUTCOME_STEPS: steps } });
  const recorder = recordEvents(instance.adapter);
  const unsubscribe = instance.adapter.onEvent(event => {
    if (event.type === "request.opened" && scenario.cancel) { void instance.adapter.interruptTurn("outcomes"); return; }
    if (event.type === "request.opened") void instance.adapter.respondToRequest("outcomes", event.requestId!, { behavior: scenario.deny ? "deny" : "allow" });
  });
  try {
    const { turnId } = await instance.adapter.sendTurn({ threadId: "outcomes", text: "synthetic fixture only", cwd: scratch, approvalMode,
      toolScope: scenario.scope ? { deny: ["mcp:synthetic:write"] } : undefined,
      integrations: { custom: { synthetic: { ...mounted, args: mounted.args ?? [], env: mounted.env ?? {} } } } });
    const end = await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId, 20000);
    expect(end).toMatchObject({ ok: scenario.reason === null || scenario.cancel === true, stopReason: scenario.reason });
    const effects = existsSync(sink) ? readFileSync(sink, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    expect(effects).toHaveLength(scenario.effects);
    if (scenario.name === "valid") expect(effects).toEqual([{ name: "write", arguments: { value: "synthetic-private-canary" } }]);
    const summary = recorder.events.filter(event => event.type === "runtime.notice").map(event => event.message).join("\n");
    expect(summary).toContain(scenario.shown);
    expect(summary).not.toContain("synthetic-private-canary");
    if (scenario.name === "nested-object-as-json") {
      expect(recorder.events.filter(event => event.type === "request.opened")).toHaveLength(0);
      const errors = recorder.events.filter(event => event.type === "runtime.error").map(event => event.message).join("\n");
      expect(errors).toContain("arguments must be an object, not JSON text");
      expect(errors).not.toContain("synthetic-page");
      expect(summary).not.toContain("denied by you");
    }
    if (scenario.name === "nested-object") expect(effects).toEqual([{ name: "write", arguments: scenario.steps[0].arguments }]);
    if (scenario.reason && scenario.reason !== "empty_turn") expect(summary).toContain("Check uncertain writes before retrying");
  } finally { unsubscribe(); recorder.stop(); await instance.dispose(); backend.closeAllConnections(); await new Promise<void>(resolve => backend.close(() => resolve())); await removeTempDir(scratch); }
}, 30000);
