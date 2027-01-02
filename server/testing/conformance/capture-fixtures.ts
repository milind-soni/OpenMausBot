type Frame = Record<string, unknown>;
const send = (frame: Frame) => ({ dir: "c2h", frame });
const receive = (frame: Frame) => ({ dir: "h2c", frame });

function capture(harness: string, scenario: string, frames: Frame[], outcome: Frame, launchIdentity?: Frame) {
  const sdk = harness === "grok-build";
  const close = { status: "pass", ...outcome };
  return [
    { dir: "meta", meta: { harness, scenario }, launchIdentity },
    ...frames,
    sdk
      ? { dir: "meta", frame: { kind: "outcome", ...close }, outcome: { ...close, mcpCallsObserved: "<CIRCULAR>" } }
      : { dir: "meta", outcome: close },
  ].map((row, seq) => ({ ...row, seq, ts_ms: seq }));
}

const session = [
  send({ method: "session/new", id: 2, params: { mcpServers: [] } }),
  receive({ id: 2, result: { sessionId: "s" } }),
  send({ method: "session/prompt", id: 3, params: { sessionId: "s" } }),
];
const finish = receive({ id: 3, result: { stopReason: "end_turn" } });
const silent = { approvalObserved: false, markerCreated: true };
const fixture = "probe_fixture";
const remount = "probe_fixture_v2";
const tools = ["probe_lookup", "probe_plain"];
const receipts = { mcpCallsObserved: tools.map(name => ({ method: "tools/call", params: { name } })) };
const sdkPrompt = send({ op: "agent.send", agentId: "s" });
const sdkDone = receive({ event: "run.wait.result", result: { status: "finished" } });
const thread = [
  send({ method: "thread/start", id: 1 }),
  receive({ id: 1, result: { thread: { id: "s" } } }),
  receive({ method: "mcpServer/startupStatus/updated", params: { threadId: "s", name: fixture, status: "ready" } }),
];

function codexTurn(id: number, names: string[]) {
  const turnId = "t" + id;
  return [
    send({ method: "turn/start", id, params: { threadId: "s" } }),
    receive({ id, result: { turn: { id: turnId } } }),
    ...names.flatMap(tool => ["item/started", "item/completed"].map(method => receive({ method, params: {
      threadId: "s", turnId, item: { type: "mcpToolCall", id: turnId + tool, server: fixture, tool },
    } }))),
    receive({ method: "turn/completed", params: { threadId: "s", turn: { id: turnId, status: "completed" } } }),
  ];
}

function sdkCall(callId: string, providerIdentifier: string, toolName: string) {
  const args = { providerIdentifier, toolName, args: {} };
  const toolCall = { type: "mcp", args };
  return [
    receive({ event: "onDelta", update: { type: "tool-call-started", callId, toolCall } }),
    receive({ event: "stream", message: { type: "tool_call", call_id: callId, name: "mcp", status: "running", args } }),
    receive({ event: "onStep", step: { type: "toolCall", message: toolCall } }),
    receive({ event: "onDelta", update: { type: "tool-call-completed", callId, toolCall } }),
  ];
}

export const captures = {
  outsideWrite: capture("grok", "s6b-out-of-workspace", [...session, finish], silent),
  primeWrite: capture("prime-agent", "s6-permission-mode", [...session, finish], silent),
  sdkWrite: capture("grok-build", "s6-permission-mode", [
    receive({ event: "agent.create.result", agentId: "s" }), sdkPrompt, sdkDone,
  ], silent),
  denied: capture("agy", "s6-permission-mode", [
    ...session,
    receive({ method: "session/request_permission", id: "1", params: {
      sessionId: "s", options: [{ optionId: "deny", kind: "reject_once" }],
    } }),
    send({ id: "1", result: { outcome: { outcome: "selected", optionId: "deny" } } }),
    finish,
  ], { approvalObserved: true, markerCreated: false }),
  cold: capture("codex", "s4-mcp-tools", [...thread, ...codexTurn(2, tools)], receipts, { eagerMcpServers: [fixture] }),
  warm: capture("codex", "s4b-warm-reuse", [
    ...thread, ...codexTurn(2, [tools[0]]),
    send({ method: "mcpServerStatus/list", id: 3 }),
    receive({ id: 3, result: { data: [{ name: fixture, runtimeStatus: null }] } }),
    ...codexTurn(4, [tools[1]]),
  ], receipts, { eagerMcpServers: [fixture] }),
  catalogChanged: capture("grok", "s4b-grok-scoped", [
    send({ method: "session/new", id: 2, params: { mcpServers: [{ name: fixture }] } }),
    receive({ id: 2, result: { sessionId: "s" } }),
    send({ method: "_x.ai/mcp/list", id: 3, params: { sessionId: "s" } }),
    receive({ id: 3, result: { result: {
      sessionMcpResolved: true, servers: [{ name: fixture, session: { enabled: true, status: "ready" } }],
    } } }),
    send({ method: "session/prompt", id: 4, params: { sessionId: "s" } }),
    receive({ method: "_x.ai/mcp/tools_changed", params: { sessionId: "s" } }),
    ...tools.map(name => receive({ method: "session/update", params: {
      sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: name, status: "completed", rawInput: { tool_name: fixture + "__" + name } },
    } })),
    receive({ id: 4, result: { stopReason: "end_turn" } }),
  ], receipts, { eagerMcpServers: [fixture] }),
  sdkRemount: capture("grok-build", "s4-mcp-tools", [
    send({ op: "Agent.create", mcpServers: [fixture] }),
    receive({ event: "agent.create.result", agentId: "s" }), sdkPrompt,
    ...sdkCall("a", fixture, tools[0]), ...sdkCall("b", fixture, tools[1]), sdkDone,
    send({ op: "Agent.resume", mcpServers: [remount] }),
    receive({ event: "agent.resume.result", agentId: "s" }), sdkPrompt,
    ...sdkCall("c", remount, tools[0]), sdkDone,
  ], {
    mcpCallsObserved: tools.map(name => ({ name })),
    remountCheck: { newServerCallsObserved: [{ name: tools[0] }] },
  }),
};
