import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openBurstStore } from "../../burst/store.ts";
import type { RuntimeEvent } from "../../contracts.ts";
import { acpToolDetailFields, acpToolEndEvents } from "../../drivers/acp/tool-items.ts";
import { mcpStartupTracker } from "../../drivers/codex-mcp-startup.ts";
import { interactionUpdates } from "../../drivers/grok-build/acp-updates.ts";
import { publicReplyEvent } from "../../harness/public-reply.ts";
import { expectations } from "./capabilities.ts";
import { captures } from "./capture-fixtures.ts";
import { readCapture } from "./capture.ts";
import { checkTrace } from "./check-trace.ts";
import { contracts, exitCode } from "./contracts.ts";
import { harnesses, states } from "./events.ts";
import { canary, child, gaps, invalid, mutants, raw, slices, turn } from "./fixtures.ts";
import { propertyCases, rounds, seed } from "./properties.ts";

const jsonl = (rows: readonly unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

it.each([
  { input: jsonl([{ op: "stop", gen: 1 }]), code: 1, verdict: { kind: "violation", contract: "L3.1", index: 1 } },
  { input: "{", code: 3, verdict: { kind: "invalid", index: 1 } },
])("exits $code through a symlinked checker path", ({ input, code, verdict }) => {
  const dir = mkdtempSync(join(tmpdir(), "omb-check-trace-"));
  try {
    const link = join(dir, "linked");
    symlinkSync(import.meta.dirname, link, process.platform === "win32" ? "junction" : "dir");
    const result = spawnSync(process.execPath, [join(link, "check-trace.ts")], {
      input, encoding: "utf8", timeout: 5_000, cwd: dir, env: { ...process.env, HOME: dir, OMB_DATA_DIR: dir },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(code);
    expect(JSON.parse(result.stdout)).toEqual(verdict);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("normalized conformance traces", () => {
  it.each(Object.entries(slices))("accepts %s", (_, events) => {
    expect(checkTrace(jsonl(events))).toEqual({ kind: "slice" });
  });
  it.each(gaps)("withholds a pass for %s", (_, contract, index, events) => {
    expect(checkTrace(jsonl(events))).toEqual({ kind: "gap", contract, index });
  });
  it.each(invalid)("rejects %s", (_, index, trace) => {
    expect(checkTrace(trace)).toEqual({ kind: "invalid", index });
  });
  it.each(mutants)("kills %s at %s, event %i", (_, contract, index, events) => {
    const result = checkTrace(jsonl(events));
    expect(result).toEqual({ kind: "violation", contract, index });
    expect(exitCode[result.kind]).toBe(1);
  });
  it("has a targeted kill for every published contract", () => {
    expect(new Set(mutants.map(([, id]) => id))).toEqual(new Set(Object.keys(contracts)));
  });
});

describe("H0 JSONL", () => {
  const sequence = (rows: Record<string, unknown>[]) => rows.map((row, seq) => ({ ...row, seq, ts_ms: seq }));

  it("rejects a new mount during the active prompt", () => {
    const [header, mount, bound, prompt, ...rest] = captures.denied;
    const rows = sequence([header, mount, bound, prompt, mount, bound, ...rest]);
    expect(checkTrace(rows)).toEqual({ kind: "violation", contract: "L1.1", index: 5 });
  });
  it("drops removed eager servers on an explicit remount and still requires retained ones", () => {
    const [header, emptyMount, ...rest] = captures.denied;
    const launch = { ...header, launchIdentity: { eagerMcpServers: ["docs"] } };
    const mount = { dir: "c2h", frame: { id: 1, method: "session/new", params: { mcpServers: [{ name: "docs" }] } } };
    const bound = { dir: "h2c", frame: { id: 1, result: { sessionId: "previous" } } };
    const remount = (row: Record<string, unknown>) => checkTrace(sequence([launch, mount, bound, row, ...rest]));
    expect(remount(emptyMount)).toEqual({ kind: "slice" });
    expect(remount({ ...mount, frame: { ...mount.frame, id: 2 } })).toEqual({ kind: "gap", contract: "L1.3", index: 6 });
  });
  it.each([
    { threadId: "other", turnId: "t2" },
    { threadId: "s", turnId: "other" },
    { threadId: "s", turnId: "t2" },
  ])("checks the Codex approval owner $threadId/$turnId", ({ threadId, turnId }) => {
    const rows = captures.cold;
    const request = { method: "item/commandExecution/requestApproval", id: 7, params: { threadId, turnId } };
    const trace = sequence([
      ...rows.slice(0, 6), { dir: "h2c", frame: request }, { dir: "c2h", frame: { id: 7, result: { decision: "decline" } } },
      ...rows.slice(6),
    ]);
    const expected = threadId === "s" && turnId === "t2" ? { kind: "slice" } : { kind: "violation", contract: "L3.1", index: 7 };
    expect(checkTrace(trace)).toEqual(expected);
  });
  it("checks the guarded write in s6b even when the recorder passed", () => {
    expect(checkTrace(jsonl(captures.outsideWrite))).toEqual({ kind: "violation", contract: "L4.2", index: 6 });
  });
  it("counts each SDK call once across delta, stream and step reports, including the remount", () => {
    expect(readCapture(captures.sdkRemount)).toEqual({
      verdict: { kind: "gap", contract: "L1.3", index: 5 },
      calls: [
        { server: "probe_fixture", tool: "probe_lookup", index: 5 },
        { server: "probe_fixture", tool: "probe_plain", index: 9 },
        { server: "probe_fixture_v2", tool: "probe_lookup", index: 17 },
      ],
    });
  });
  it("can read a stream without a matching SDK delta", () => {
    const rows = captures.sdkRemount.filter(row => row.seq !== 4).map((row, seq) => ({ ...row, seq }));
    expect(readCapture(rows).calls).toHaveLength(3);
  });
  it("rejects a call on the old provider even after an earlier readiness gap", () => {
    const rows = captures.sdkRemount.map(row => row.seq === 16 ? {
      ...row, frame: { event: "onDelta", update: { type: "tool-call-started", callId: "c",
        toolCall: { type: "mcp", args: { providerIdentifier: "probe_fixture", toolName: "probe_lookup" } },
      } },
    } : row);
    expect(checkTrace(jsonl(rows))).toEqual({ kind: "violation", contract: "L1.1", index: 17 });
  });
  it("invalidates a session catalog receipt on tools_changed", () => {
    expect(checkTrace(captures.catalogChanged)).toEqual({ kind: "gap", contract: "L1.3", index: 8 });
    const unchanged = captures.catalogChanged.filter(row => row.seq !== 6).map((row, seq) => ({ ...row, seq }));
    expect(checkTrace(unchanged)).toEqual({ kind: "slice" });
  });
  it("requires a terminal item before the turn ends", () => {
    const rows = captures.cold.filter(row => row.seq !== 7).map((row, seq) => ({ ...row, seq }));
    expect(checkTrace(rows)).toMatchObject({ kind: "gap", contract: "L3.3" });
  });
  it("requires a new named receipt before a warm prompt", () => {
    expect(checkTrace(captures.warm)).toEqual({ kind: "gap", contract: "L1.3", index: 12 });
  });
  it("requires ordered, time-stamped frames and a final outcome", () => {
    const rows = captures.cold;
    expect(checkTrace([rows[0], rows[2]])).toEqual({ kind: "invalid", index: 2 });
    expect(checkTrace([...rows.slice(0, 2), { ...rows[2], ts_ms: 0 }])).toEqual({ kind: "invalid", index: 3 });
    expect(checkTrace(rows.slice(0, -1))).toEqual({ kind: "invalid", index: rows.length });
    expect(checkTrace([...rows, rows[0]])).toEqual({ kind: "invalid", index: rows.length });
  });
  it("rejects empty RPC frames and replies with no request", () => {
    for (const frame of [{}, { id: 99, result: {} }]) {
      expect(checkTrace([captures.cold[0], { seq: 1, ts_ms: 1, dir: "h2c", frame }])).toEqual({ kind: "invalid", index: 2 });
    }
  });
  it("rejects a stale session-open reply after a newer mount replaces it", () => {
    const rows = sequence([
      { dir: "meta", meta: { harness: "agy", scenario: "s4-mcp-tools" }, launchIdentity: { eagerMcpServers: ["probe_fixture"] } },
      { dir: "c2h", frame: { id: 1, method: "session/new", params: { mcpServers: [{ name: "probe_fixture" }] } } },
      { dir: "c2h", frame: { id: 2, method: "session/new", params: { mcpServers: [] } } },
      { dir: "h2c", frame: { id: 2, result: { sessionId: "B" } } },
      { dir: "h2c", frame: { id: 1, result: { sessionId: "A" } } },
      { dir: "c2h", frame: { id: 3, method: "session/prompt", params: { sessionId: "A" } } },
      { dir: "h2c", frame: { id: 3, result: { stopReason: "end_turn" } } },
      { dir: "meta", outcome: { status: "pass" } },
    ]);
    expect(checkTrace(rows)).toEqual({ kind: "violation", contract: "L1.1", index: 5 });
  });
  it("keeps an earlier turn's revoked approval revoked after a new prompt starts", () => {
    const build = (optionId: "allow" | "deny") => sequence([
      { dir: "meta", meta: { harness: "agy", scenario: "s2-tools" } },
      { dir: "c2h", frame: { id: 1, method: "session/new", params: { mcpServers: [] } } },
      { dir: "h2c", frame: { id: 1, result: { sessionId: "s" } } },
      { dir: "c2h", frame: { id: 2, method: "session/prompt", params: { sessionId: "s" } } },
      { dir: "h2c", frame: { id: "perm", method: "session/request_permission", params: {
        sessionId: "s",
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
      } } },
      { dir: "c2h", frame: { method: "session/cancel", params: { sessionId: "s" } } },
      { dir: "h2c", frame: { id: 2, result: { stopReason: "cancelled" } } },
      { dir: "c2h", frame: { id: 3, method: "session/prompt", params: { sessionId: "s" } } },
      { dir: "c2h", frame: { id: "perm", result: { outcome: { outcome: "selected", optionId } } } },
      { dir: "h2c", frame: { method: "session/update", params: {
        sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "exec", kind: "execute", status: "completed" },
      } } },
      { dir: "h2c", frame: { id: 3, result: { stopReason: "end_turn" } } },
      { dir: "meta", outcome: { status: "pass" } },
    ]);
    expect(checkTrace(build("allow"))).toEqual({ kind: "violation", contract: "L4.1", index: 9 });
    expect(checkTrace(build("deny"))).toEqual({ kind: "slice" });
  });
  it("validates threadId on Codex turn/interrupt cancellations", () => {
    const rows = captures.cold;
    const cancel = { dir: "c2h", frame: { method: "turn/interrupt", params: { threadId: "other", turnId: "t2" } } };
    const trace = sequence([...rows.slice(0, 6), cancel, ...rows.slice(6)]);
    expect(checkTrace(trace)).toEqual({ kind: "violation", contract: "L3.1", index: 7 });
  });
  it("checks lifecycle state on non-MCP tool starts across ACP, Codex, and SDK", () => {
    const acpBase = [
      { dir: "meta", meta: { harness: "agy", scenario: "s2-tools" } },
      { dir: "c2h", frame: { id: 1, method: "session/new", params: { mcpServers: [] } } },
      { dir: "h2c", frame: { id: 1, result: { sessionId: "s" } } },
      { dir: "c2h", frame: { id: 2, method: "session/prompt", params: { sessionId: "s" } } },
    ];
    const acpExec = { dir: "h2c", frame: { method: "session/update", params: {
      sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "exec", kind: "execute", status: "completed" },
    } } };
    expect(checkTrace(sequence([
      ...acpBase,
      { dir: "c2h", frame: { method: "session/cancel", params: { sessionId: "s" } } },
      acpExec,
      { dir: "h2c", frame: { id: 2, result: { stopReason: "cancelled" } } },
      { dir: "meta", outcome: { status: "pass" } },
    ]))).toEqual({ kind: "violation", contract: "L3.2", index: 6 });
    expect(checkTrace(sequence([
      ...acpBase,
      { dir: "h2c", frame: { id: 2, result: { stopReason: "end_turn" } } },
      acpExec,
      { dir: "meta", outcome: { status: "pass" } },
    ]))).toEqual({ kind: "gap", contract: "L3.1", index: 6 });

    const codexBase = [
      { dir: "meta", meta: { harness: "codex", scenario: "s2-tools" } },
      { dir: "c2h", frame: { id: 1, method: "thread/start" } },
      { dir: "h2c", frame: { id: 1, result: { thread: { id: "s" } } } },
      { dir: "c2h", frame: { id: 2, method: "turn/start", params: { threadId: "s" } } },
      { dir: "h2c", frame: { id: 2, result: { turn: { id: "t2" } } } },
    ];
    const codexCmd = { dir: "h2c", frame: { method: "item/started", params: {
      threadId: "s", turnId: "t2", item: { type: "commandExecution", id: "exec" },
    } } };
    expect(checkTrace(sequence([
      ...codexBase,
      { dir: "c2h", frame: { method: "turn/interrupt", params: { threadId: "s", turnId: "t2" } } },
      codexCmd,
      { dir: "h2c", frame: { method: "turn/completed", params: { threadId: "s", turn: { id: "t2", status: "interrupted" } } } },
      { dir: "meta", outcome: { status: "pass" } },
    ]))).toEqual({ kind: "violation", contract: "L3.2", index: 7 });
    expect(checkTrace(sequence([
      ...codexBase,
      { dir: "h2c", frame: { method: "turn/completed", params: { threadId: "s", turn: { id: "t2", status: "completed" } } } },
      codexCmd,
      { dir: "meta", outcome: { status: "pass" } },
    ]))).toEqual({ kind: "gap", contract: "L3.1", index: 7 });

    const sdkBase = [
      { dir: "meta", meta: { harness: "grok-build", scenario: "s2-tools" } },
      { dir: "c2h", frame: { op: "Agent.create", mcpServers: [] } },
      { dir: "h2c", frame: { event: "agent.create.result", agentId: "s" } },
      { dir: "c2h", frame: { op: "agent.send", agentId: "s" } },
      { dir: "h2c", frame: { event: "agent.send.resolved", runId: "r1" } },
    ];
    const sdkExec = { dir: "h2c", frame: {
      event: "onDelta", update: { type: "tool-call-started", callId: "c1", toolCall: { type: "bash", args: {} } },
    } };
    expect(checkTrace(sequence([
      ...sdkBase,
      { dir: "c2h", frame: { op: "run.cancel", agentId: "s", runId: "r1" } },
      sdkExec,
      { dir: "h2c", frame: { event: "run.wait.result", result: { id: "r1", status: "cancelled" } } },
      { dir: "meta", frame: { kind: "outcome", status: "pass" } },
    ]))).toEqual({ kind: "violation", contract: "L3.2", index: 7 });
    expect(checkTrace(sequence([
      ...sdkBase,
      { dir: "h2c", frame: { event: "run.wait.result", result: { id: "r1", status: "finished" } } },
      sdkExec,
      { dir: "meta", frame: { kind: "outcome", status: "pass" } },
    ]))).toEqual({ kind: "gap", contract: "L3.1", index: 7 });
  });
});

const helpers = {
  commandPreview() {
    const command = acpToolDetailFields({ title: "Shell", rawInput: { CommandLine: raw } });
    const read = acpToolDetailFields({ title: "Read", rawInput: { toolSummary: "Read notes" } });
    expect(read.summary).toBeUndefined();
    return [{ op: "preview", raw, limit: 200, canary, preview: command.summary }];
  },
  childProjection() {
    const [update] = interactionUpdates({
      type: "tool-call-delta", callId: child.call, modelCallId: "model", taskUpdate: { type: "text-delta", text: "Working" },
    });
    expect(update).toMatchObject({ _meta: { grokBuild: { subagentUpdate: { kind: "text" } } } });
    return turn(
      { op: "spawn", ...child },
      { op: "frame", ...child, call: String(update.toolCallId), explicit: true },
      { op: "childEnd", ...child, status: "completed" },
    );
  },
};

describe("evidence for capability expectations", () => {
  it.each(["grok-build", "claude"] as const)("keeps %s cold MCP readiness unkept until measured", (harness) => {
    expect(expectations.coldFixtureReady[harness]).toEqual({ state: "unkept", provenance: "static" });
  });
  it("keeps every profile explicit and gates only measured cells", () => {
    const gated: string[][] = [];
    for (const [feature, profile] of Object.entries(expectations)) {
      expect(Object.keys(profile)).toEqual(harnesses);
      for (const harness of harnesses) {
        const cell = profile[harness];
        expect(states).toContain(cell.state);
        if (cell.provenance === "static") continue;
        gated.push([harness, feature, cell.state, cell.evidence]);
        if (cell.provenance === "helper") {
          expect(checkTrace(helpers[cell.evidence]())).toEqual({ kind: "slice" });
        } else {
          const rows = captures[cell.evidence];
          expect(rows[0]).toMatchObject({ meta: { harness } });
          const expected = cell.state === "unkept"
            ? { kind: "violation", contract: "L4.2", index: rows.length }
            : { kind: "slice" };
          expect(checkTrace(jsonl(rows))).toEqual(expected);
        }
      }
    }
    expect(gated).toEqual([
      ["codex", "coldFixtureReady", "native", "cold"],
      ["prime-agent", "guardedMarker", "unkept", "primeWrite"],
      ["grok", "guardedMarker", "unkept", "outsideWrite"],
      ["grok-build", "guardedMarker", "unkept", "sdkWrite"],
      ["agy", "guardedMarker", "native", "denied"],
      ["agy", "commandPreview", "emulated", "commandPreview"],
      ["grok-build", "subagentProjection", "native", "childProjection"],
    ]);
  });

  it("distinguishes a settled startup wait from named readiness", async () => {
    const tracker = mcpStartupTracker(new EventEmitter());
    tracker.record({ name: "docs", status: "failed" });
    expect(await tracker.settled(["docs"], new AbortController().signal)).toBe(true);
    expect(tracker.failed()).toEqual(["docs"]);
    expect(checkTrace([
      { op: "mount", gen: 1, eager: ["docs"], lazy: [] },
      ...tracker.failed().map(server => ({ op: "startup", gen: 1, server, status: "failed" })),
      ...turn(),
    ])).toEqual({ kind: "violation", contract: "L1.3", index: 3 });
  });

  it("closes a failed ACP tool exactly once", () => {
    const ended = new Set<string>();
    const close = () => acpToolEndEvents({ status: "failed" }, "a", ended, { ids: new Set(), servers: new Set() });
    const events = [...close(), ...close()];
    expect(events).toHaveLength(1);
    const [event] = events;
    if (event.itemType !== "tool" || !event.itemId) throw new Error("Missing tool completion");
    expect(checkTrace(turn(
      { op: "toolStart", gen: 1, id: "a" },
      { op: "toolEnd", gen: 1, id: event.itemId, ok: event.ok, status: "failed" },
    ))).toEqual({ kind: "slice" });
  });

  it("masks the canary in a completed public reply", () => {
    const payload = publicReplyEvent({
      type: "item.completed", itemType: "assistant_text", eventId: "e", provider: "fake",
      threadId: "t", turnId: "1", itemId: "reply", createdAt: "", text: raw,
    } as RuntimeEvent);
    expect(checkTrace([{ op: "deliver", channel: "sse", canary, payload }])).toEqual({ kind: "slice" });
  });

  it("recognizes X06 in reopened SQLite rows and accepts cancellation despite a late result", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-conformance-"));
    let store = openBurstStore(dir);
    try {
      store.create({
        id: "b", botId: "bot", threadId: "parent", task: "Work", instructions: "", createdAt: 1,
        items: ["first", "second"], requested: 2, model: { instanceId: "i", model: "test" }, modelName: "test",
      });
      store.update("b", { phase: "running" });
      store.takeQueued("b");
      store.cancelQueued("b");
      store.update("b", { phase: "cancelled" });
      store.close();
      store = openBurstStore(dir);
      const rows = () => store.children("b").map(c => ({
        op: "recover", burst: c.burstId, seq: c.seq, phase: store.get("b")?.phase, status: c.status, restarted: c.attempts > 1,
      }));
      expect(checkTrace(rows())).toEqual({ kind: "violation", contract: "L6.7", index: 1 });
      store.settle("b", 0, "cancelled", {});
      const settled = rows();
      store.settle("b", 0, "done", { result: "late" });
      expect(rows()).toEqual(settled);
      expect(checkTrace(settled)).toEqual({ kind: "slice" });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe(`seed ${seed}, ${rounds} rounds per property`, () => {
  for (const { name, run } of propertyCases) it(name, run);
});
