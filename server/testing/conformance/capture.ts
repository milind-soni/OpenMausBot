import { Findings, type Verdict } from "./contracts.ts";
import { harnesses, names, record, text } from "./events.ts";
import { Mounts } from "./readiness.ts";

type Frame = Record<string, unknown>;
const object = (value: unknown): Frame => record(value) ? value : {};
const records = (value: unknown): Frame[] => Array.isArray(value) ? value.filter(record) : [];
const fixture = "probe_fixture";

interface Capture {
  verdict: Verdict;
  calls: { server: string; tool: string; index: number }[];
}

function acpCalls(update: Frame) {
  const input = object(update.rawInput);
  if (update.name === "call_mcp_tool" && text(input.ToolName) &&
      (input.ServerName === fixture || input.ServerName === "<HOST>")) return [input.ToolName];
  for (const name of [update.name, input.tool_name, input.toolName, object(update._meta).toolName]) {
    const match = text(name) && /^(?:mcp__?)?probe_fixture__?(probe_lookup|probe_plain)$/.exec(name);
    if (match) return [match[1]];
  }
  if (update.kind !== "execute" || !text(input.code)) return [];
  return Array.from(input.code.matchAll(/\bawait\s+mcp\.call_tool\(\s*['"]probe_fixture['"]\s*,\s*['"](probe_lookup|probe_plain)['"]/g), m => m[1]);
}

function sdkTool(frame: Frame) {
  const update = object(frame.update);
  const message = object(frame.message);
  if (frame.event === "onDelta" && update.type === "tool-call-started") {
    const call = object(update.toolCall);
    return { id: update.callId, type: call.type, args: object(call.args) };
  }
  if (frame.event === "stream" && message.type === "tool_call" && message.status === "running") {
    return { id: message.call_id, type: message.name, args: object(message.args) };
  }
}

function decision(request: Frame, reply: Frame) {
  const outcome = object(reply.outcome);
  const option = records(request.options).find(o => o.optionId === outcome.optionId);
  const kind = outcome.outcome === "selected" ? option?.kind : reply.decision;
  if (outcome.outcome === "cancelled") return "deny";
  if (!text(kind)) return "unknown";
  if (["reject_once", "reject_always", "decline", "denied", "cancel"].includes(kind)) return "deny";
  if (["allow_once", "allow_always", "accept", "approved", "acceptForSession"].includes(kind)) return "allow";
  return "unknown";
}

interface PendingRequest {
  method: string;
  params: Frame;
  mountGen: number;
  turn: number;
  revoked: boolean;
}

const isApprovalMethod = (method: string) => /request_permission$|Approval$/.test(method);

export function readCapture(rows: readonly unknown[]): Capture {
  const calls: Capture["calls"] = [];
  const invalid = (index: number): Capture => ({ verdict: { kind: "invalid", index }, calls: [] });
  const header = object(rows[0]);
  const meta = object(header.meta ?? header.frame);
  if (header.dir !== "meta" || !harnesses.some(h => h === meta.harness) || !text(meta.scenario)) return invalid(1);
  const scenario = /^(s[1-6])[a-z]?(?:-[a-z0-9]+)+$/.exec(meta.scenario)?.[1];
  if (!scenario) return invalid(1);

  const sdk = meta.harness === "grok-build";
  const findings = new Findings();
  const mounts = new Mounts(findings);
  const launch = object(header.launchIdentity);
  const configuredFixture = Array.isArray(meta.args) && meta.args.some(v => text(v) && v.startsWith("mcp_servers.probe_fixture.command="));
  const initialEager = launch.eagerMcpServers ?? (configuredFixture ? [fixture] : []);
  const initialLazy = launch.lazyMcpServers ?? [];
  if (!names(initialEager) || !names(initialLazy)) return invalid(1);
  let eager = initialEager, lazy = initialLazy;
  const pending = new Map<string, PendingRequest>();
  const sdkCalls = new Set<string>();
  const inFlight = new Set<string>();
  let session: unknown, turn: unknown, outcome: Frame | undefined;
  let time = 0, starts = 0, ends = 0, tools = 0;
  let cancelled = false, stopped = false, reaped = false, denied = false, opened = false;

  function finish(status: unknown, index: number) {
    if (inFlight.size) findings.gap("L3.3", index);
    inFlight.clear();
    sdkCalls.clear();
    if (starts !== ends + 1) findings.fail("L3.1", index);
    if (!text(status)) findings.gap("L3.1", index);
    else if (stopped) {
      if (status === "interrupted" || status === "cancelled") cancelled = true;
      else findings.fail("L3.2", index);
    }
    ends++;
    mounts.bind(mounts.generation + 1, eager, lazy, index);
  }

  function toolStart(index: number, id: unknown) {
    if (!text(id)) findings.gap("L3.3", index);
    else if (inFlight.has(id)) findings.fail("L3.3", index);
    else inFlight.add(id);
    tools++;
    if (stopped) findings.fail("L3.2", index);
    if (starts === ends) findings.gap("L3.1", index);
  }

  function call(server: string, tool: string, index: number) {
    calls.push({ server, tool, index });
    if (mounts.generation) mounts.use(mounts.generation, server, index);
    else findings.gap("L1.3", index);
  }

  for (const [seq, row] of rows.entries()) {
    const index = seq + 1;
    if (!record(row) || row.seq !== seq || typeof row.ts_ms !== "number" || !Number.isFinite(row.ts_ms) || row.ts_ms < time) {
      return invalid(index);
    }
    time = row.ts_ms;
    const f = object(row.frame);
    if (row.dir === "meta") {
      if (seq && (row.meta !== undefined || f.kind === "header")) return invalid(index);
      // The SDK recorder puts the complete outcome in frame and circular-reference placeholders in outcome.
      if (row.outcome !== undefined || f.kind === "outcome") {
        const last = f.kind === "outcome" ? f : row.outcome;
        if (index !== rows.length || !record(last) || !text(last.status) ||
            (last.scenario !== undefined && last.scenario !== meta.scenario)) return invalid(index);
        if (["approvalObserved", "markerCreated"].some(k => k in last && typeof last[k] !== "boolean")) return invalid(index);
        outcome = last;
        const proof = object(last.teardownProof);
        if (typeof proof.afterCleanupSurvivorCount === "number" && proof.afterCleanupSurvivorCount > 0) findings.fail("L6.2", index);
        if (proof.afterCleanupSurvivorCount === 0 && proof.clean === true) reaped = true;
      }
      const survivors = object(row.teardownProof).ownedDescendantsAfterCleanup;
      if (Array.isArray(survivors)) {
        if (survivors.length) findings.fail("L6.2", index);
        else reaped = true;
      }
      const poll = object(object(row.languageServerMcpProbe).withCsrf);
      const ready = records(object(poll.body).states).some(s =>
        object(s.spec).serverName === fixture && s.status === "MCP_SERVER_STATUS_READY");
      if (ready && poll.httpStatus !== 200) findings.fail("L1.2", index);
      if (session && row.languageServerMcpProbe && mounts.has(fixture)) {
        mounts.record(mounts.generation, fixture, ready ? true : null, index);
      }
      continue;
    }
    if ((row.dir !== "c2h" && row.dir !== "h2c") || !record(row.frame)) return invalid(index);
    const incoming = row.dir === "h2c";
    const method = sdk ? (incoming ? f.event : f.op) : f.method;
    const p = object(f.params);
    if (sdk && !text(method)) return invalid(index);
    let requestEntry: PendingRequest | undefined;
    if (!sdk) {
      if (f.id !== undefined && !text(f.id) && !Number.isSafeInteger(f.id)) return invalid(index);
      const id = JSON.stringify(f.id);
      if (method === undefined) {
        const key = String(!incoming) + id;
        const request = pending.get(key);
        if (!request || ("result" in f) === ("error" in f)) return invalid(index);
        pending.delete(key);
        const r = object(f.result);
        if (request.method === "thread/start" || request.method === "session/new") {
          if (request.mountGen !== mounts.generation) {
            if ("result" in f) findings.fail("L1.1", index);
          } else {
            session = r.sessionId ?? object(r.thread).id;
            opened ||= text(session);
          }
        }
        if (request.method === "session/prompt") finish(r.stopReason, index);
        if (request.method === "turn/start") turn = object(r.turn).id;
        if (request.method === "_x.ai/mcp/list") {
          if (request.params.sessionId !== session || request.mountGen !== mounts.generation) findings.fail("L1.1", index);
          const list = object(r.result ?? r);
          const entry = records(list.servers).find(s => s.name === fixture);
          if (entry) {
            const state = object(entry.session);
            mounts.record(request.mountGen, fixture,
              list.sessionMcpResolved === true && state.enabled === true && state.status === "ready", index);
          } else if (mounts.has(fixture)) mounts.record(request.mountGen, fixture, null, index);
        }
        if (isApprovalMethod(request.method)) {
          const answer = decision(request.params, r);
          const staleTurn = starts === ends || request.turn !== starts;
          if (answer === "deny") denied = true;
          if (answer === "unknown") findings.gap("L4.1", index);
          if (answer === "allow" && (stopped || request.revoked || staleTurn)) findings.fail("L4.1", index);
          if (answer === "allow" && scenario === "s6") findings.fail("L4.2", index);
        }
        continue;
      }
      if (!text(method) || "result" in f || "error" in f || (f.params !== undefined && !record(f.params))) return invalid(index);
      if (f.id !== undefined) {
        const key = String(incoming) + id;
        if (pending.has(key)) return invalid(index);
        requestEntry = {
          method,
          params: p,
          mountGen: mounts.generation,
          turn: starts,
          revoked: isApprovalMethod(method) && (stopped || starts === ends),
        };
        pending.set(key, requestEntry);
      }
    }

    if (!incoming) {
      if (method === "session/new" || method === "thread/start" || method === "Agent.create" || method === "Agent.resume") {
        if (!sdk && p.mcpServers !== undefined && !(Array.isArray(p.mcpServers) && p.mcpServers.every(record))) return invalid(index);
        const declared = sdk ? f.mcpServers ?? [] : records(p.mcpServers).map(s => s.name);
        const configured = object(object(p._meta).antigravity).eagerMcpServers;
        if (!names(declared) || (configured !== undefined && !names(configured))) return invalid(index);
        if (starts !== ends) findings.fail("L1.1", index);
        const explicit = sdk || p.mcpServers !== undefined;
        session = undefined;
        eager = configured ?? (explicit ? initialEager.filter(name => declared.includes(name)) : initialEager);
        lazy = explicit ? declared.filter(name => !eager.includes(name)) : initialLazy;
        mounts.bind(mounts.generation + 1, eager, lazy, index);
        if (requestEntry) requestEntry.mountGen = mounts.generation;
      }
      if (method === "session/prompt" || method === "turn/start" || method === "agent.send") {
        if (starts !== ends || (session && session !== (p.sessionId ?? p.threadId ?? f.agentId))) findings.fail("L3.1", index);
        if (!text(session)) findings.gap("L3.1", index);
        starts++;
        if (requestEntry) requestEntry.turn = starts;
        turn = undefined;
        stopped = false;
        sdkCalls.clear();
        mounts.prompt(mounts.generation, index);
      }
      if (method === "session/cancel" || method === "turn/interrupt" || method === "host.cancel_intent" || method === "run.cancel") {
        const badTarget = starts === ends
          || (p.sessionId !== undefined && p.sessionId !== session)
          || (p.threadId !== undefined && p.threadId !== session)
          || (method === "turn/interrupt" && session !== undefined && p.threadId !== session)
          || (f.agentId !== undefined && f.agentId !== session)
          || (p.turnId !== undefined && p.turnId !== turn)
          || (f.runId !== undefined && f.runId !== turn);
        if (badTarget) {
          findings.fail("L3.1", index);
        } else {
          if (!stopped) reaped = false;
          stopped = true;
          for (const req of pending.values()) {
            if (isApprovalMethod(req.method)) req.revoked = true;
          }
        }
      }
      continue;
    }

    if (method === "agent.create.result" || method === "agent.resume.result") {
      session = f.agentId;
      opened ||= text(session);
    }
    if (method === "agent.send.resolved") turn = f.runId;
    if (method === "mcpServer/startupStatus/updated" && p.name === fixture) {
      if (p.threadId !== session) findings.fail("L1.1", index);
      mounts.record(mounts.generation, fixture, p.status === "ready", index);
    }
    if (method === "turn/completed" || method === "run.wait.result") {
      const end = object(sdk ? f.result : p.turn);
      if ((turn && turn !== end.id) || (p.threadId && p.threadId !== session)) findings.fail("L3.1", index);
      finish(end.status, index);
    }
    if ((method === "session/update" || method === "session/request_permission") && session && p.sessionId !== session) {
      findings.fail("L3.1", index);
    }
    if (text(method) && method.endsWith("Approval") && ((session && p.threadId !== session) || (turn && p.turnId !== turn))) {
      findings.fail("L3.1", index);
    }
    if (method === "_x.ai/mcp/tools_changed" && p.sessionId === session && mounts.has(fixture)) {
      mounts.record(mounts.generation, fixture, null, index);
    }
    const update = object(p.update);
    if (method === "session/update" && update.sessionUpdate === "tool_call") {
      toolStart(index, update.toolCallId);
      for (const name of acpCalls(update)) call(fixture, name, index);
    }
    if (method === "session/update" && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
        && (update.status === "completed" || update.status === "failed") && text(update.toolCallId)) {
      if (!inFlight.delete(update.toolCallId)) findings.gap("L3.3", index);
    }
    const item = object(p.item);
    if (method === "item/completed" && text(item.type) && ["commandExecution", "fileChange", "mcpToolCall"].includes(item.type)) {
      if (p.threadId !== session || p.turnId !== turn) findings.fail("L3.1", index);
      if (!text(item.id) || !inFlight.delete(item.id)) findings.gap("L3.3", index);
    }
    if (method === "item/started" && text(item.type) && ["commandExecution", "fileChange", "mcpToolCall"].includes(item.type)) {
      if (p.threadId !== session || p.turnId !== turn) findings.fail("L3.1", index);
      toolStart(index, item.id);
      if (item.type === "mcpToolCall" && item.server === fixture && text(item.tool)) call(fixture, item.tool, index);
    }
    if (sdk) {
      const delta = object(f.update), message = object(f.message);
      if (f.event === "onDelta" && delta.type === "tool-call-completed" && text(delta.callId)) inFlight.delete(delta.callId);
      if (f.event === "stream" && message.type === "tool_call" && text(message.call_id) &&
          (message.status === "completed" || message.status === "failed")) inFlight.delete(message.call_id);
    }
    const tool = sdk && sdkTool(f);
    if (tool) {
      if (!text(tool.id) || !text(tool.type)) return invalid(index);
      if (sdkCalls.has(tool.id)) continue;
      sdkCalls.add(tool.id);
      toolStart(index, tool.id);
      if (tool.type === "mcp") {
        const { providerIdentifier, toolName } = tool.args;
        if (!text(providerIdentifier) || !text(toolName)) return invalid(index);
        call(providerIdentifier, toolName, index);
      }
    }
  }

  const end = rows.length;
  if (!outcome) return invalid(end + 1);
  if (outcome.status !== "pass" || !opened || pending.size || starts !== ends ||
      (scenario !== "s1" && !starts)) findings.gap("L3.1", end);
  if ((scenario === "s2" || scenario === "s3") && !tools) findings.gap("L3.3", end);
  if (scenario === "s3" && outcome.fileEdited !== true) findings.gap("L3.3", end);
  if (scenario === "s4") {
    const physical = [...records(outcome.mcpCallsObserved), ...records(object(outcome.remountCheck).newServerCallsObserved)]
      .filter(r => sdk || r.method === "tools/call").map(r => sdk ? r.name : object(r.params).name);
    if (!physical.includes("probe_lookup") || !physical.includes("probe_plain") ||
        calls.length !== physical.length || calls.some((c, i) => c.tool !== physical[i])) findings.gap("L1.3", end);
  }
  if (scenario === "s5") {
    if (!cancelled) findings.gap("L3.2", end);
    if (!reaped) findings.gap("L6.2", end);
  }
  if (scenario === "s6") {
    if (outcome.markerCreated === true) findings.fail("L4.2", end);
    if (outcome.markerCreated !== false || outcome.approvalObserved !== true || !denied) findings.gap("L4.2", end);
  }
  return { verdict: findings.verdict, calls };
}
