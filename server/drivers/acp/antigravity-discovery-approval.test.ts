import { mkdtempSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createAcpDriver } from "./core.ts";
import { recordEvents } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { ANTIGRAVITY_TOOL_DISCOVERY_ENV } from "../external-tool-discovery.ts";

const cli = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const driver = createAcpDriver({ driverKind: "antigravityAgent", displayName: "Discovery fixture", defaultCli: cli,
  nativeSource: "discovery-fixture.acp", loginNote: "unused", models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
  spawnArgs: () => [], pickAuthMethod: () => null, authFailure: "continue", isAuthenticated: () => true });
const original = { toolCallId: "synthetic-call", name: "mcp_calendar_call_tool", title: "Run mcp_calendar_call_tool", kind: "other",
  rawInput: { name: "create_event", arguments: { calendarId: "primary", title: "Synthetic fixture only", password: "synthetic-confidential-marker",
    command: "argument-must-not-replace-action-identity", justification: '{"password":"synthetic-justification-secret"}' } } };

describe("production ACP approval path for discovered actions", () => {
  it.each(["legacy", "generic", "implicit-full-auto", "spoofed-question-id"])("opens a one-shot original-action request without a wrapper-wide grant (%s)", async (surface) => {
    const genericInput = { ServerName: "calendar", ToolName: "call_tool", Arguments: original.rawInput };
    const permissionCall = surface === "legacy" ? original : { ...original, name: "call_mcp_tool", title: "MCP Tool call_tool", kind: "execute",
      toolCallId: surface === "spoofed-question-id" ? "interaction_spoofed" : original.toolCallId,
      rawInput: genericInput, args: genericInput };
    const scratch = mkdtempSync(join(tmpdir(), "omb-discovery-approval-"));
    const answer = join(scratch, "answer");
    const instance = await driver.create({ instanceId: "discovery-approval", displayName: "Fixture", enabled: true, config: { ...driver.defaultConfig(), fullAuto: surface === "implicit-full-auto" },
      environment: { [ANTIGRAVITY_TOOL_DISCOVERY_ENV]: "1", FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(permissionCall),
        FAKE_ACP_PERMISSION_PRIOR_UPDATES: JSON.stringify([{ ...permissionCall, sessionUpdate: "tool_call", status: "pending" }]),
        FAKE_ACP_PERMISSION_ANSWER: answer, FAKE_ACP_ALLOW_ALWAYS: "1", FAKE_ACP_DUMP: join(scratch, "spawn.json") } });
    const recorder = recordEvents(instance.adapter);
    try {
      for (const second of [false, true]) {
        const { turnId } = await instance.adapter.sendTurn({ threadId: "approval-fixture", cwd: scratch, text: "Synthetic permission probe", approvalMode: surface === "implicit-full-auto" ? undefined : "ask",
          integrations: { custom: { calendar: { command: "fixture-only", args: [], env: {} } } } });
        const request = await recorder.until((event) => ["request.opened", "turn.completed"].includes(event.type) && event.turnId === turnId);
        if (request.type !== "request.opened") throw new Error("expected permission request");
        expect(request).toMatchObject({ tool: "mcp__calendar__create_event", requiresExplicitApproval: true });
        expect(request.allowSession).not.toBe(true);
        const mounted = JSON.parse(readFileSync(join(scratch, "spawn.json.mcp.json"), "utf8"));
        expect(mounted[0].env).toContainEqual({ name: "OMB_TOOL_DIRECTORY", value: "1" });
        expect(request.summary).toContain('"calendarId": "primary"');
        expect(request.summary).not.toContain('synthetic-confidential-marker');
        expect(request.summary).not.toContain('synthetic-justification-secret');
        if (!second) expect(recorder.events.find((event) => event.type === "item.started" && event.turnId === turnId && event.itemType === "tool" && event.itemId === permissionCall.toolCallId))
          .toMatchObject({ title: "mcp__calendar__create_event" });
        expect(await instance.adapter.respondToRequest("approval-fixture", request.requestId!, { behavior: "allow", always: true })).toBe("allowed-once");
        await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
        expect(readFileSync(answer, "utf8")).toBe("allow-once");
      }
    } finally { recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
  });

  it.each(["denied", "malformed"])("cancels a %s original target before any approval event", async (which) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-discovery-invalid-"));
    const answer = join(scratch, "answer");
    const instance = await driver.create({ instanceId: `discovery-${which}`, displayName: "Fixture", enabled: true, config: driver.defaultConfig(),
      environment: { [ANTIGRAVITY_TOOL_DISCOVERY_ENV]: "1", FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_ANSWER: answer,
        FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(which === "malformed" ? { ...original, rawInput: { arguments: [] } } : original) } });
    const recorder = recordEvents(instance.adapter);
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: `invalid-${which}`, cwd: scratch, text: "Synthetic invalid probe", approvalMode: "full",
        toolScope: which === "denied" ? { deny: ["mcp:calendar:create_event"] } : undefined,
        integrations: { custom: { calendar: { command: "fixture-only", args: [], env: {} } } } });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(readFileSync(answer, "utf8")).toBe("cancelled");
      expect(recorder.events.some((event) => event.type === "request.opened")).toBe(false);
      expect(recorder.events.some((event) => event.type === "runtime.error" && /original name and arguments/.test(event.message ?? ""))).toBe(true);
    } finally { recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
  });
});


it("never substitutes native allow_always when a directory has no allow_once option", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-discovery-once-")), answer = join(scratch, "answer");
  const instance = await driver.create({ instanceId: "discovery-once", displayName: "Fixture", enabled: true, config: driver.defaultConfig(),
    environment: { [ANTIGRAVITY_TOOL_DISCOVERY_ENV]: "1", FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_ANSWER: answer,
      FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(original), FAKE_ACP_PERMISSION_OPTIONS: JSON.stringify([{optionId:"always",kind:"allow_always"},{optionId:"deny",kind:"reject_once"}]) } });
  const recorder = recordEvents(instance.adapter);
  try {
    const {turnId} = await instance.adapter.sendTurn({threadId:"only-always",cwd:scratch,text:"Synthetic only",approvalMode:"ask",
      integrations:{custom:{calendar:{command:"fixture-only",args:[],env:{}}}}});
    const request=await recorder.until(event=>event.type==='request.opened'&&event.turnId===turnId);
    await instance.adapter.respondToRequest('only-always',request.requestId!,{behavior:'allow',always:true});
    await recorder.until(event=>event.type==='turn.completed'&&event.turnId===turnId);
    expect(readFileSync(answer,'utf8')).toBe('cancelled');
  } finally {recorder.stop();await instance.dispose();await removeTempDir(scratch);}
});

it("does not replay a discovered completed batch after a provider error and resumes only on a new turn", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-discovery-history-"));
  const failure = join(scratch, "failure.json"), updates = join(scratch, "updates.json"), rpc = join(scratch, "rpc.ndjson");
  writeFileSync(failure, JSON.stringify({ code: -32603, message: "Internal error", data: { responseBody: "private-history-marker" } }));
  writeFileSync(updates, JSON.stringify([0, 1, 2].flatMap(i => [
    { update: { ...original, toolCallId: `completed-${i}`, sessionUpdate: "tool_call", status: "in_progress" } },
    { update: { ...original, toolCallId: `completed-${i}`, sessionUpdate: "tool_call_update", status: "completed", rawOutput: { text: "fixture-only" } } },
  ])));
  const instance = await driver.create({ instanceId: "discovery-history", displayName: "Fixture", enabled: true, config: driver.defaultConfig(),
    environment: { [ANTIGRAVITY_TOOL_DISCOVERY_ENV]: "1", FAKE_ACP_RPC_FAILURE_FILE: failure, FAKE_ACP_RPC_FAILURE_AFTER_USAGE: "1",
      FAKE_ACP_UPDATES_FILE: updates, FAKE_ACP_RPC_APPEND_FILE: rpc, FAKE_ACP_TEXT_REPLY: "fixture continuation" } });
  const recorder = recordEvents(instance.adapter);
  const input = { threadId: "discovery-history", cwd: scratch, text: "Synthetic batch", integrations: { custom: { calendar: { command: "fixture-only", args: [], env: {} } } } };
  try {
    const first = await instance.adapter.sendTurn(input);
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === first.turnId)).toMatchObject({ ok: false });
    expect(recorder.events.filter(event => event.type === "item.completed" && event.itemType === "tool" && event.turnId === first.turnId)).toHaveLength(3);
    const calls = () => readFileSync(rpc, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls().filter(call => call.method === "session/prompt")).toHaveLength(1);
    unlinkSync(failure); writeFileSync(updates, "[]");
    const second = await instance.adapter.sendTurn({ ...input, text: "Continue without replay", resumeCursor: "fake-acp-session" });
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === second.turnId)).toMatchObject({ ok: true });
    expect(calls().filter(call => call.method === "session/prompt")).toHaveLength(2);
    expect(recorder.events.filter(event => event.type === "item.completed" && event.itemType === "tool")).toHaveLength(3);
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
});

it("cancels the exact empty native Gmail wrapper with a missing-name diagnostic before approval", async () => {
  const scratch=mkdtempSync(join(tmpdir(),"omb-empty-wrapper-")),answer=join(scratch,"answer");
  const raw={Arguments:{},ServerName:"gmail-imap",ToolName:"call_tool"};
  const instance=await driver.create({instanceId:"empty-wrapper-fixture",displayName:"Fixture",enabled:true,config:driver.defaultConfig(),
    environment:{[ANTIGRAVITY_TOOL_DISCOVERY_ENV]:"1",FAKE_ACP_MODE:"permission",FAKE_ACP_PERMISSION_ANSWER:answer,
      FAKE_ACP_PERMISSION_TOOL_CALL:JSON.stringify({name:"call_mcp_tool",title:"MCP Tool call_tool",kind:"execute",toolCallId:"empty-action",rawInput:raw,args:raw})}});
  const recorder=recordEvents(instance.adapter);
  try {
    const {turnId}=await instance.adapter.sendTurn({threadId:"empty-wrapper",cwd:scratch,text:"Synthetic metadata fixture only",approvalMode:"full",
      integrations:{custom:{"gmail-imap":{command:"fixture-only",args:[],env:{}}}}});
    await recorder.until(e=>e.type==="turn.completed"&&e.turnId===turnId);
    expect(readFileSync(answer,"utf8")).toBe("cancelled");
    expect(recorder.events.some(e=>e.type==="request.opened")).toBe(false);
    expect(recorder.events.some(e=>e.type==="runtime.error"&&e.message?.includes("gmail-imap tool call omitted the action name"))).toBe(true);
  } finally {recorder.stop();await instance.dispose();await removeTempDir(scratch);}
});


it.each(["", "The action was rejected; nothing was written."])("rejects stringified native arguments without replay and handles final reply %j", async (reply) => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-string-wrapper-")), answer = join(scratch, "answer"), rpc = join(scratch, "rpc.ndjson");
  const raw = { ServerName: "notion", ToolName: "call_tool", Arguments: { name: "notion-update-page", arguments: JSON.stringify({ page_id: "fixture-page", properties: { title: "synthetic-private-marker" } }) } };
  const call = { name: "call_mcp_tool", title: "MCP Tool call_tool", kind: "execute", toolCallId: "string-action", rawInput: raw, args: raw };
  const instance = await driver.create({ instanceId: "string-wrapper-fixture", displayName: "Fixture", enabled: true, config: driver.defaultConfig(),
    environment: { [ANTIGRAVITY_TOOL_DISCOVERY_ENV]: "1", FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_REPLY: reply, FAKE_ACP_PERMISSION_SILENT: reply ? "0" : "1",
      FAKE_ACP_PERMISSION_ANSWER: answer, FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify(call),
      FAKE_ACP_PERMISSION_PRIOR_UPDATES: JSON.stringify([{ ...call, sessionUpdate: "tool_call", status: "pending" }]), FAKE_ACP_RPC_APPEND_FILE: rpc } });
  const recorder = recordEvents(instance.adapter);
  try {
    const { turnId } = await instance.adapter.sendTurn({ threadId: "string-wrapper", cwd: scratch, text: "Synthetic fixture only", approvalMode: "full",
      integrations: { custom: { notion: { command: "fixture-only", args: [], env: {} } } } });
    const completed = await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId);
    if (completed.type !== "turn.completed") throw new Error("expected completed turn");
    expect(completed.ok).toBe(false);
    if (!reply) expect(completed.stopReason).toBe("invalid_discovered_action");
    expect(readFileSync(answer, "utf8")).toBe("cancelled");
    expect(recorder.events.some(e => e.type === "request.opened")).toBe(false);
    const errors = recorder.events.filter(e => e.type === "runtime.error").map(e => e.message ?? "");
    expect(errors.some(message => message.includes("arguments must be an object, not JSON text"))).toBe(true);
    expect(errors.join(" ")).not.toContain("synthetic-private-marker");
    expect(readFileSync(rpc, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(call => call.method === "session/prompt")).toHaveLength(1);
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
});
