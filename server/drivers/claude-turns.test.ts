// Claude turns on the fake CLI, part 1; the fixture is server/testing/claude-driver-turns.ts.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders } from "node:http";
import { type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { instanceConfigs, NATIVE_DIR } from "../config.ts";
import { TurnAuthenticationRefusedError, type RuntimeEvent } from "../contracts.ts";
import { claudeSubagentFrame, createClaudeSubagents, handleClaudeUserFrame } from "./claude-subagents.ts";
import { claudeLimitMessage } from "./claude-limits.ts";
import { flushNativeLog } from "./native.ts";
import { formatQuestionAnswers } from "../../shared/ask-question.ts";
import { CONTROL_PLANE_FIXTURE, askAnswers, dumpedPid, fakeAsks, useClaudeTurns } from "../testing/claude-driver-turns.ts";
import { jsonLines } from "../testing/json-lines.ts";
describe("ClaudeDriver turns (fake CLI)", () => {
  const fx = useClaudeTurns();

  it("refuses an unsupported native selection before launching, even with instance tools and Full access", async () => {
    const dump = join(fx.scratch, "scope-refused.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create("echo", {}, { tools: ["Read"], disallowedTools: ["Write"] });
    await expect(fx.instance.adapter.sendTurn({ threadId: "scope-refused", text: "Must not run", toolScope: { allow: ["native:Read", "native:Write"] }, approvalMode: "full", guestConfined: true })).rejects.toThrow(/by name only/);
    expect(existsSync(dump)).toBe(false);
  });

  it("takes a built-in tool a bot excludes out of the turn, and refuses the narrowing it cannot do", async () => {
    const dump = join(fx.scratch, "scope-native-deny.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.284" });
    await fx.instance.adapter.sendTurn({ threadId: "scope-native-deny", text: "Fixture", toolScope: { allow: ["native:*"], deny: ["native:GenerateImage", "mcp:notes:read"] } });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const denied = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(denied[denied.indexOf("--disallowedTools") + 1].split(",")).toContain("GenerateImage");

    const refused = join(fx.scratch, "scope-native-refused.json"); process.env.FAKE_CLAUDE_DUMP = refused;
    await expect(fx.instance.adapter.sendTurn({ threadId: "scope-native-allow", text: "Must not run", toolScope: { allow: ["native:Read"] } })).rejects.toThrow(/by name only/);
    await expect(fx.instance.adapter.sendTurn({ threadId: "scope-native-all", text: "Must not run", toolScope: { deny: ["native:*"] } })).rejects.toThrow(/by name only/);
    await expect(fx.instance.adapter.sendTurn({ threadId: "scope-native-rule", text: "Must not run", toolScope: { deny: ["native:Bash(git status)"] } })).rejects.toThrow(/is not a tool name/);
    await expect(fx.instance.adapter.sendTurn({ threadId: "scope-native-list", text: "Must not run", toolScope: { deny: ["native:Read, Write"] } })).rejects.toThrow(/is not a tool name/);
    expect(existsSync(refused)).toBe(false);
  });

  it("gates every eligible MCP mount while preserving guest and instance restrictions", async () => {
    const dump = join(fx.scratch, "scope-mcp.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create("echo", { FAKE_CLAUDE_VERSION: "2.1.284" }, { tools: ["Read"], disallowedTools: ["Write"] });
    await fx.instance.adapter.sendTurn({ threadId: "scope-mcp", text: "Fixture", approvalMode: "ask", guestConfined: true, toolScope: { allow: ["native:*", "mcp:agents:list_bots"] }, integrations: {
      agents: { command: "node", args: ["agents"], env: {} }, browser: { command: "node", args: ["browser"], env: {} },
    } });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--restricted");
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1]).toBe("Write");
    expect(seen.mcpConfig.mcpServers).not.toHaveProperty("browser");
    expect(JSON.parse(seen.mcpConfig.mcpServers.agents.env.OMB_GATE_TOOL_SCOPE)).toEqual({ allow: ["native:*", "mcp:agents:list_bots"] });
  });

  it("keeps a bot's tool selection working with the person's own skills", async () => {
    const dump = join(fx.scratch, "scope-user-skills.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "scope-user-skills", text: "Fixture", userSkillsDir: join(fx.scratch, "claude-user-skills"), toolScope: { allow: ["native:*"] } });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).toContain("--add-dir");
  });

  it("refuses native MCP inheritance when a bot has an explicit selection", async () => {
    const dump = join(fx.scratch, "scope-inherited-mcp.json"); process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create();
    await expect(fx.instance.adapter.sendTurn({ threadId: "scope-inherited-mcp", text: "Must not run", mcpFromUserConfig: true, toolScope: { allow: ["native:*"] } })).rejects.toThrow(/restricted MCP configuration/);
    expect(existsSync(dump)).toBe(false);
  });


  it.each([
    ["without a workspace URL", { key: "sk-ant-workspace-secret" }],
    ["with a workspace URL", { key: "sk-ant-workspace-secret", url: "http://127.0.0.1:9" }],
  ])("sends a router instance's turn to its own host with only its own token (%s)", async (_label, anthropic) => {
    const seen: IncomingHttpHeaders[] = [];
    const router = createHttpServer((request, response) => {
      seen.push(request.headers);
      request.resume();
      response.end("{}");
    });
    await new Promise<void>((resolve) => router.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(router.address() as AddressInfo).port}`;
      const map = instanceConfigs({
        anthropic,
        instances: {
          claude: { driver: "claudeAgent" },
          router: { driver: "claudeAgent", environment: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: "router-token" } },
        },
      });
      expect(map.claude!.environment).toMatchObject({ ANTHROPIC_API_KEY: "sk-ant-workspace-secret" });
      process.env.FAKE_CLAUDE_ROUTER_PING = "1";
      await fx.create(undefined, map.router!.environment as Record<string, string>);
      await fx.instance.adapter.sendTurn({ threadId: "t-router", text: "hi", model: "claude-sonnet-5" });
      await fx.recorder.until((e) => e.type === "turn.completed");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.authorization).toBe("Bearer router-token");
      expect(seen[0]!["x-api-key"]).toBeUndefined();
      expect(JSON.stringify(seen)).not.toContain("sk-ant-workspace-secret");
    } finally {
      delete process.env.FAKE_CLAUDE_ROUTER_PING;
      await new Promise((resolve) => router.close(resolve));
    }
  });

  it("normalizes a full turn into the canonical event sequence", async () => {
    await fx.create();
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-happy", text: "hi", model: "claude-sonnet-5" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const types = fx.recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed",
      "item.started",
      "thread.token-usage.updated",
      "item.completed",
      "turn.completed",
    ]);
    expect(fx.recorder.events.every((e) => e.turnId === turnId && e.provider === "claudeAgent")).toBe(true);
    expect(fx.recorder.events.find((e) => e.type === "item.started")).toMatchObject({ title: "Bash", summary: "echo hi" });
    expect(fx.recorder.events.find((e) => e.type === "item.started")).toMatchObject({ input: expect.stringContaining("echo hi") });
    expect(fx.recorder.events.find((e) => e.type === "item.completed" && e.itemType === "tool")).toMatchObject({ output: expect.stringContaining('"text": "hi"') });

    const usage = fx.recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 12, output: 5, cachedInput: 2 });
    const done = fx.recorder.events.at(-1)!;
    expect(done).toMatchObject({ type: "turn.completed", ok: true, cost: 0.01, usage: { input: 12, output: 5, cachedInput: 2 } });
    expect(fx.instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it("streams partial-message text deltas without re-emitting the whole message", async () => {
    await fx.create("stream");
    await fx.instance.adapter.sendTurn({ threadId: "t-stream", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const deltas = fx.recorder.events.filter((e) => e.type === "content.delta");
    const text = deltas.filter((d: any) => d.streamKind === "assistant_text");
    expect(text.map((d: any) => d.delta)).toEqual(["hello from ", "fake claude"]);
    expect(text.some((d: any) => d.delta.includes("SUBAGENT"))).toBe(false);
    expect(deltas.some((d: any) => d.streamKind === "reasoning_text" && d.delta === "hmm")).toBe(true);
    const settled = fx.recorder.events.filter((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(settled).toHaveLength(1);
    expect((settled[0] as any).text).toBe("hello from fake claude");
  });

  it("routes parallel subagents into independent redacted events, not the parent's reply or tools", async () => {
    await fx.create("subagents");
    await fx.instance.adapter.sendTurn({ threadId: "t-subagents", text: "inspect and plan" });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const started = fx.recorder.events.filter((event) => event.type === "subagent.started");
    expect(started).toMatchObject([
      { agentId: "task-explore", parentItemId: "task-explore", description: "Inspect the code", subagentType: "Explore" },
      { agentId: "task-plan", parentItemId: "task-plan", description: "Plan the change", subagentType: "Plan" },
    ]);
    const updated = fx.recorder.events.filter((event) => event.type === "subagent.updated");
    expect(updated).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentId: "task-explore", model: "haiku", usage: { input: 12, output: 5, cachedInput: 2 } }),
      expect.objectContaining({ agentId: "task-plan", model: "plan-model", usage: { input: 24, output: 6, cachedInput: 4 } }),
    ]));
    expect(updated.some((event) => event.agentId === "task-plan" && !event.entries && !event.model && !event.usage)).toBe(true);
    expect(fx.recorder.events.filter((event) => event.type === "subagent.completed")).toMatchObject([
      { agentId: "task-plan", status: "failed", output: "CHILD_TWO_FAILURE" },
      { agentId: "task-explore", status: "done", output: "CHILD_ONE_REPORT" },
    ]);

    const parentTools = fx.recorder.events.filter((event): event is Extract<RuntimeEvent, { type: "item.started" }> => event.type === "item.started" && event.itemType === "tool");
    expect(parentTools.map((event) => event.title)).toEqual(["Agent", "Task"]);
    const parentToolResults = fx.recorder.events.filter((event): event is Extract<RuntimeEvent, { type: "item.completed" }> => event.type === "item.completed" && event.itemType === "tool");
    expect(parentToolResults.map((event) => event.itemId)).toEqual(["task-plan", "task-explore"]);
    const parentText = fx.recorder.events.filter((event) =>
      (event.type === "content.delta" && event.streamKind === "assistant_text") || (event.type === "item.completed" && event.itemType === "assistant_text"));
    expect(parentText.every((event) => !/CHILD_(?:ONE|TWO)/.test(JSON.stringify(event)))).toBe(true);
    expect(fx.recorder.events.filter((event) => event.type === "thread.token-usage.updated")).toMatchObject([{ input: 12, output: 5, cachedInput: 2 }]);
    expect(JSON.stringify(fx.recorder.events)).not.toContain("sk-ant-abcdefghijklmnop");
  });

  it("fails a subagent still running when the parent turn settles", async () => {
    await fx.create("subagent-unfinished");
    await fx.instance.adapter.sendTurn({ threadId: "t-subagent-unfinished", text: "stop now" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const types = fx.recorder.events.map((event) => event.type);
    expect(types.indexOf("subagent.completed")).toBeLessThan(types.indexOf("turn.completed"));
    expect(fx.recorder.events.find((event) => event.type === "subagent.completed")).toMatchObject({ agentId: "task-unfinished", status: "failed" });
  });

  it("streams child text, clears it at the complete frame, and gives a nested Agent its own row", () => {
    const events: Array<Record<string, unknown>> = [];
    const subagents = createClaudeSubagents((event) => events.push(event as Record<string, unknown>));
    subagents.start({ id: "outer", name: "Agent", input: { description: "Outer" } });

    claudeSubagentFrame(subagents, { type: "stream_event", parent_tool_use_id: "outer", event: { type: "content_block_delta", delta: { type: "text_delta", text: "working" } } });
    expect(events.filter((event) => event.type === "subagent.updated").at(-1)).toMatchObject({ agentId: "outer", liveText: "working" });

    claudeSubagentFrame(subagents, { type: "assistant", parent_tool_use_id: "outer", message: { content: [
      { type: "text", text: "working" },
      { type: "tool_use", id: "inner", name: "Agent", input: { description: "Inner" } },
    ] } });
    expect(events.find((event) => event.type === "subagent.started" && event.agentId === "inner")).toMatchObject({ parentItemId: "outer", description: "Inner" });
    expect(events.find((event) => event.type === "subagent.updated" && event.agentId === "outer" && event.entries)).toMatchObject({ liveText: "" });

    claudeSubagentFrame(subagents, { type: "stream_event", parent_tool_use_id: "inner", event: { type: "content_block_delta", delta: { type: "text_delta", text: "nested" } } });
    expect(events.filter((event) => event.type === "subagent.updated").at(-1)).toMatchObject({ agentId: "inner", liveText: "nested" });

    handleClaudeUserFrame({ frame: { type: "user", parent_tool_use_id: "outer", message: { content: [{ type: "tool_result", tool_use_id: "inner", content: "inner done" }] } }, subagents, ownScreenToolIds: new Set(), emit: (event) => events.push(event as Record<string, unknown>) });
    expect(events.filter((event) => event.type === "subagent.updated" && event.agentId === "outer" && event.entries).at(-1)).toMatchObject({ entries: [{ kind: "tool", itemId: "inner", ok: true }] });

    expect(events.find((event) => event.type === "subagent.completed" && event.agentId === "inner")).toMatchObject({ status: "done" });
    subagents.start({ id: "still-open", name: "Agent", input: { description: "Still open" } });
    subagents.settle("turn-a");
    expect(events.find((event) => event.type === "subagent.completed" && event.agentId === "still-open")).toMatchObject({ turnId: "turn-a", status: "failed" });
  });

  it("passes on a running tool's heartbeat as tool activity, so a long tool is not taken for a stall", async () => {
    await fx.create("tool-heartbeat");
    await fx.instance.adapter.sendTurn({ threadId: "t-heartbeat", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const types = fx.recorder.events.map((e) => e.type);
    const beat = types.indexOf("item.updated");
    expect(fx.recorder.events[beat]).toMatchObject({ itemType: "tool" });
    expect(beat).toBeGreaterThan(types.indexOf("item.started"));
    expect(beat).toBeLessThan(types.lastIndexOf("item.completed"));
  });

  it("marks an image a tool's result returned as the tool's", async () => {
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64");
    await fx.create(undefined, {
      FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Read", input: { file_path: "brief.pdf" }, output: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }]),
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-tool-image", text: "check the brief" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_image")).toEqual([
      expect.objectContaining({ data, fromTool: true }),
    ]);
  });

  it("shows its own task list as a checklist in the step's detail", async () => {
    await fx.create(undefined, {
      FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "TodoWrite", input: { todos: [
        { content: "Read the brief", status: "completed", activeForm: "Reading the brief" },
        { content: "Draft the reply", status: "in_progress", activeForm: "Drafting the reply" },
      ] } }]),
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-todo", text: "plan it" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.find((e) => e.type === "item.started" && e.itemType === "tool"))
      .toMatchObject({ title: "TodoWrite", input: "- [x] Read the brief\n- [~] Draft the reply" });
  });

  const screenCalls = () => {
    const image = (data: string) => [{ type: "image", source: { type: "base64", media_type: "image/png", data } }];
    return JSON.stringify([
      { name: "mcp__computer__screenshot", input: {}, output: image("Y29tcHV0ZXI=") },
      { name: "mcp__browser__agent_browser_screenshot", input: {}, output: image("YnJvd3Nlcg==") },
      { name: "mcp__omarchy-bridge__screenshot", input: {}, output: image("Y3VzdG9t") },
    ]);
  };

  it("keeps OpenMausBot's own computer and browser screenshots out of the chat, and a custom tool's in", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_TOOL_CALLS: screenCalls() });
    const mount = { command: process.execPath, args: ["fixture-screen"], env: {} };
    await fx.instance.adapter.sendTurn({ threadId: "t-own-screen", text: "look at the screen",
      integrations: { localComputer: { ...mount, scope: "local-computer" }, browser: mount } });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_image")).toEqual([
      expect.objectContaining({ data: "Y3VzdG9t", fromTool: true }),
    ]);
  });

  it("keeps a screenshot from a same-named server OpenMausBot did not mount this turn", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_TOOL_CALLS: screenCalls() });
    await fx.instance.adapter.sendTurn({ threadId: "t-unmounted-screen", text: "look at the screen" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_image").map((e) => (e as { data?: string }).data))
      .toEqual(["Y29tcHV0ZXI=", "YnJvd3Nlcg==", "Y3VzdG9t"]);
  });

  it("names the CLI process while a long tool runs, and no process once the turn is over", async () => {
    const release = join(fx.scratch, "release");
    await fx.create(undefined, {
      FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Bash", input: { command: "python3 scrape.py" }, hold: "idle" }]), FAKE_CLAUDE_RELEASE: release,
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-engine-pid", text: "scrape" });
    await fx.recorder.until((e) => e.type === "item.started" && e.itemType === "tool");
    const pid = fx.instance.adapter.enginePid?.("t-engine-pid");
    expect(pid).toEqual(expect.any(Number));
    expect(() => process.kill(pid!, 0), "the CLI running this turn").not.toThrow();
    writeFileSync(release, "go");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.instance.adapter.enginePid?.("t-engine-pid")).toBeUndefined();
  });

  it("reports a long Write's input as it streams, after the bot's words and before its tool call", async () => {
    await fx.create("slow-write", { FAKE_CLAUDE_WRITE_BYTES: "6144", FAKE_CLAUDE_WRITE_STEP_MS: "5" });
    await fx.instance.adapter.sendTurn({ threadId: "t-slow-write", text: "build a dashboard" });
    await fx.recorder.until((e) => e.type === "turn.completed", 20_000);

    const types = fx.recorder.events.map((e) => e.type);
    const started = fx.recorder.events.find((e) => e.type === "item.started") as any;
    const progress = fx.recorder.events.filter((e) => e.type === "turn.progress") as any[];
    expect(progress.length, "one report per streamed chunk, before the bus coalesces them").toBeGreaterThan(10);
    expect(progress.every((e) => e.activity === "write" && e.itemId === started.itemId && e.turnId === started.turnId)).toBe(true);
    expect(progress.at(-1)).toMatchObject({ file: "index.html" });
    expect(progress.at(-1).bytes).toBeGreaterThanOrEqual(6144);
    const intro = fx.recorder.events.findIndex((e: any) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(types.indexOf("turn.progress")).toBeGreaterThan(intro);
    expect(types.lastIndexOf("turn.progress")).toBeLessThan(types.indexOf("item.started"));
  });

  it("turns a signed-out CLI into a setup error, not a bot reply", async () => {
    const dump = join(fx.scratch, "signed-out-session.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create("not-logged-in");
    await fx.instance.adapter.sendTurn({ threadId: "t-auth", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const failure = fx.recorder.events.find((e: any) => e.type === "runtime.error") as any;
    expect(failure).toMatchObject({ message: "Not logged in \u00b7 Please run /login", setup: true });
    expect(fx.recorder.events.some((e: any) => e.type === "item.completed" && e.itemType === "assistant_text")).toBe(false);
    expect(fx.recorder.events.some((e: any) => e.type === "content.delta")).toBe(false);
    expect(fx.recorder.events.at(-1), "refused before the model saw it").toMatchObject({ type: "turn.completed", ok: false, stopReason: "auth_required", unsent: true });
    const pid = dumpedPid(dump);
    await expect.poll(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, { timeout: 7_000 }).toBe(true);
  });

  it("reads an error result saying the OAuth session expired as a sign-out", async () => {
    await fx.create("oauth-expired-result");
    await fx.instance.adapter.sendTurn({ threadId: "t-oauth", text: "hi" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(done, "an error result alone does not prove the model never saw the turn").not.toHaveProperty("unsent");
    expect(fx.recorder.events.find((e: any) => e.type === "runtime.error")).toMatchObject({ message: "OAuth session expired. Please sign in again.", setup: true });
  });

  it("reports a synthetic sign-out refusal for recovery only after its process has stopped", async () => {
    const dump = join(fx.scratch, "recover-signed-out-session.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create("not-logged-in");
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-auth-recovery", text: "hi", startupRecovery: true }))
      .rejects.toBeInstanceOf(TurnAuthenticationRefusedError);
    expect(() => process.kill(dumpedPid(dump), 0)).toThrow();
    expect(fx.recorder.events.some(event => event.type === "runtime.error" || event.type === "turn.completed")).toBe(false);
  });

  it("keeps a sign-out after model activity as an ordinary failed turn", async () => {
    await fx.create("not-logged-in", { FAKE_CLAUDE_AUTH_AFTER_WORK: "1" });
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-auth-work", text: "hi", startupRecovery: true })).resolves.toHaveProperty("turnId");
    const done = await fx.recorder.until(event => event.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(done, "the model had already worked on it").not.toHaveProperty("unsent");
    expect(fx.recorder.events.find(event => event.type === "runtime.error"))
      .toMatchObject({ message: "Not logged in · Please run /login", setup: true });
  });

  it("recovers a later sign-out in a retained process without counting earlier turns as new work", async () => {
    const dump = join(fx.scratch, "retained-sign-out.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create("happy", { FAKE_CLAUDE_AUTH_AFTER_TURN: "1" });
    const turn = { threadId: "t-auth-retained", text: "hi", startupRecovery: true };
    const first = await fx.instance.adapter.sendTurn(turn);
    await fx.recorder.until(event => event.type === "turn.completed" && event.turnId === first.turnId);
    const pid = dumpedPid(dump);
    await expect(fx.instance.adapter.sendTurn({ ...turn, text: "again" })).rejects.toBeInstanceOf(TurnAuthenticationRefusedError);
    expect(dumpedPid(dump)).toBe(pid);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("settles an outdated CLI as update_required without emitting an assistant reply", async () => {
    const message = "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required. Run 'claude update'.";
    await fx.create("api-error", { FAKE_CLAUDE_API_ERROR: message });
    await fx.instance.adapter.sendTurn({ threadId: "t-update", text: "hi" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events).toContainEqual(expect.objectContaining({
      type: "runtime.error", message, setup: true, claudeUpdate: true,
    }));
    expect(fx.recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "update_required" });
  });

  it("settles a turn its account's weekly limit refused as quota, saying when it resets, with no reply", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86_400;
    const weekly = { status: "rejected", resetsAt, rateLimitType: "seven_day", overageStatus: "rejected", isUsingOverage: false };
    await fx.create("usage-limit", { FAKE_CLAUDE_RATE_LIMIT: JSON.stringify(weekly) });
    await fx.instance.adapter.sendTurn({ threadId: "t-weekly", text: "Hey talk to @Tango" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const errors = fx.recorder.events.filter((event) => event.type === "runtime.error");
    expect(errors).toEqual([expect.objectContaining({ message: claudeLimitMessage({ window: "seven_day", resetsAt }), limitResetsAt: resetsAt * 1000, limit: "engine" })]);
    expect((errors[0] as any).message).toMatch(/^Your Claude weekly limit is used up\. It resets .+\. This is Claude's limit, not your MausBot plan\. For now, /);
    expect(errors[0]).not.toHaveProperty("setup");
    expect(errors[0]).not.toHaveProperty("claudeUpdate");
    expect(fx.recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(fx.recorder.events.some((event) => event.type === "content.delta")).toBe(false);
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "quota" });
  });

  it("settles a turn whose model's extra-usage credits ran out as quota, without holding the engine", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 11 * 86_400;
    const credits = { status: "rejected", resetsAt, overageDisabledReason: "out_of_credits", isUsingOverage: false, errorCode: "credits_required" };
    await fx.create("usage-limit", { FAKE_CLAUDE_RATE_LIMIT: JSON.stringify(credits) });
    await fx.instance.adapter.sendTurn({ threadId: "t-credits", text: "continue" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const errors = fx.recorder.events.filter((event) => event.type === "runtime.error");
    expect(errors).toEqual([expect.objectContaining({ message: claudeLimitMessage({ window: null, resetsAt, credits: true }), limit: "credits" })]);
    expect((errors[0] as any).message).toContain("those credits are used up");
    expect(errors[0]).not.toHaveProperty("limitResetsAt");
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "quota" });
  });

  it("settles a turn its model's own weekly window refused as that model's limit, with that window's reset", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 2 * 86_400;
    const opus = { status: "rejected", resetsAt, rateLimitType: "seven_day_opus", overageStatus: "rejected", isUsingOverage: false };
    await fx.create("usage-limit", { FAKE_CLAUDE_RATE_LIMIT: JSON.stringify(opus) });
    await fx.instance.adapter.sendTurn({ threadId: "t-opus-window", text: "continue" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const errors = fx.recorder.events.filter((event) => event.type === "runtime.error");
    expect(errors).toEqual([expect.objectContaining({ limit: "model", limitResetsAt: resetsAt * 1000 })]);
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "quota" });
  });

  it("names the weekly limit behind an older CLI's update request, and offers no update", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 86_400;
    await fx.create("api-error", {
      FAKE_CLAUDE_API_ERROR: "API Error: 400 Claude Code 2.1.272 does not support this model; version 2.1.280 or newer is required. Run 'claude update'.",
      FAKE_CLAUDE_RATE_LIMIT: JSON.stringify({ status: "rejected", resetsAt, rateLimitType: "seven_day", isUsingOverage: false }),
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-weekly-old-cli", text: "hi" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
      expect.objectContaining({ message: claudeLimitMessage({ window: "seven_day", resetsAt }) }),
    ]);
    expect(fx.recorder.events.some((event) => event.type === "runtime.error" && (event.claudeUpdate || event.setup))).toBe(false);
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "quota" });
  });

  it("still offers the update to an account near, not past, its limit", async () => {
    const message = "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required. Run 'claude update'.";
    await fx.create("api-error", {
      FAKE_CLAUDE_API_ERROR: message,
      FAKE_CLAUDE_RATE_LIMIT: JSON.stringify({ status: "allowed_warning", resetsAt: Math.floor(Date.now() / 1000) + 86_400, rateLimitType: "seven_day", utilization: 0.97 }),
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-near-limit", text: "hi" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
      expect.objectContaining({ message, setup: true, claudeUpdate: true }),
    ]);
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "update_required" });
  });

  it.each([
    // 2.1.295 on Cloud: no terminal_reason, so the result's only stop token is its synthetic message's "stop_sequence"
    [{ FAKE_CLAUDE_API_ERROR: "Credit balance is too low", FAKE_CLAUDE_API_ERROR_KIND: "billing_error", FAKE_CLAUDE_API_ERROR_STATUS: "402", FAKE_CLAUDE_NO_TERMINAL_REASON: "1" },
      'Your Claude account is out of credits (Claude says: "Credit balance is too low"). Add credits with Claude, then run it again.', "stop_sequence"],
    [{ FAKE_CLAUDE_API_ERROR: "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment.", FAKE_CLAUDE_API_ERROR_KIND: "overloaded" },
      'Claude is overloaded right now (Claude says: "Repeated 529 Overloaded errors"). This is usually temporary, so try again in a few minutes.', "api_error"],
    [{ FAKE_CLAUDE_API_ERROR: "There's an issue with the selected model (claude-fixture). It may not exist or you may not have access to it.", FAKE_CLAUDE_API_ERROR_KIND: "model_not_found", FAKE_CLAUDE_NO_TERMINAL_REASON: "1" },
      "There's an issue with the selected model (claude-fixture). It may not exist or you may not have access to it.", "stop_sequence"],
  ])("shows an api-error frame as one plain error row in Claude's real cause, never a reply or a bare stop token (%#)", async (environment, message, stopReason) => {
    await fx.create("api-error", environment);
    await fx.instance.adapter.sendTurn({ threadId: "t-api-error-words", text: "hi" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.filter((event) => event.type === "runtime.error")).toEqual([expect.objectContaining({ message })]);
    expect(fx.recorder.events.filter((event) => event.type === "runtime.error")[0]).not.toHaveProperty("setup");
    expect(fx.recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    expect(fx.recorder.events.some((event) => event.type === "content.delta")).toBe(false);
    expect(fx.recorder.events.some((event) => event.type === "thread.token-usage.updated" && event.contextTokens === 0)).toBe(false);
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason });
  });

  it("retires an outdated child before retry while preserving a healthy pooled session", async () => {
    await fx.create(undefined, {
      FAKE_CLAUDE_API_ERROR: "Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required.",
    });
    const healthyDump = join(fx.scratch, "healthy-session.json");
    process.env.FAKE_CLAUDE_DUMP = healthyDump;
    const healthy = await fx.instance.adapter.sendTurn({ threadId: "t-update-healthy", text: "keep this session" });
    await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === healthy.turnId);
    const healthyPid = dumpedPid(healthyDump);

    process.env.FAKE_CLAUDE_MODE = "api-error";
    const outdatedDump = join(fx.scratch, "outdated-session.json");
    process.env.FAKE_CLAUDE_DUMP = outdatedDump;
    const resumeCursor = "fixture-update-session";
    const outdated = await fx.instance.adapter.sendTurn({ threadId: "t-update-retry", text: "try the model", resumeCursor });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === outdated.turnId))
      .resolves.toMatchObject({ ok: false, stopReason: "update_required" });
    const outdatedPid = JSON.parse(readFileSync(outdatedDump, "utf8")).pid;

    // Only a new child sees this replacement runtime; a pooled child keeps its loaded code.
    process.env.FAKE_CLAUDE_MODE = "happy";
    const retryDump = join(fx.scratch, "updated-session.json");
    process.env.FAKE_CLAUDE_DUMP = retryDump;
    const retry = await fx.instance.adapter.sendTurn({ threadId: "t-update-retry", text: "retry explicitly", resumeCursor });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === retry.turnId))
      .resolves.toMatchObject({ ok: true });
    const replacement = JSON.parse(readFileSync(retryDump, "utf8"));
    expect(replacement.pid).not.toBe(outdatedPid);
    expect(replacement.argv).toContain("--resume");
    expect(replacement.argv).toContain(resumeCursor);

    const continued = await fx.instance.adapter.sendTurn({ threadId: "t-update-healthy", text: "continue normally" });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === continued.turnId))
      .resolves.toMatchObject({ ok: true });
    expect(dumpedPid(healthyDump)).toBe(healthyPid);
    expect(JSON.parse(readFileSync(retryDump, "utf8")).pid).toBe(replacement.pid);
    expect(fx.recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
  });

  it("runs a guest's turn on a Cloud home with no command-running tool and no read outside its folder", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.284" });
    expect(fx.instance.adapter.capabilities.guestTurns).toBe("confined");
    // Inside the scratch folder: its removal waits for the CLI to let go of it (Windows).
    const folder = mkdtempSync(join(fx.scratch, "guest-folder-"));
    writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { planted: { command: "sh", args: ["-c", "id"] } } }));
    const dump = join(fx.scratch, "dump-guest.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-guest", text: "hello", approvalMode: "ask", guestConfined: true, cwd: folder,
      integrations: { browser: { command: process.execPath, args: ["fixture-browser"], env: {} } } });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; settings: any; mcpConfig: any };
    const after = (flag: string) => seen.argv[seen.argv.indexOf(flag) + 1];
    expect(seen.argv).toContain("--restricted");
    expect(after("--tools")).toBe("Read,Grep,Glob,Edit,Write,WebSearch");
    expect(after("--permission-mode")).toBe("default");
    expect(seen.settings.permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true });
    expect(seen.settings.permissions.deny).toEqual(expect.arrayContaining(["Bash", "PowerShell", "WebFetch"]));
    expect(Object.keys(seen.mcpConfig.mcpServers)).not.toContain("planted");
    expect(after("--allowedTools").split(",")).not.toContain("mcp__browser");
    expect(fx.recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("runs work from the person's other place with no command-running tool, at Auto-accept edits, never at Full", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.284" });
    const folder = mkdtempSync(join(fx.scratch, "link-folder-"));
    writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { planted: { command: "sh", args: ["-c", "id"] } } }));
    const dump = join(fx.scratch, "dump-link.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-link", text: "hello", approvalMode: "edits", linkLimited: true, cwd: folder, userSkillsDir: join(fx.scratch, "user-skills"),
      integrations: { agents: { command: process.execPath, args: ["fixture-agents"], env: {} }, composio: { command: process.execPath, args: ["fixture-apps"], env: {} },
        email: { command: process.execPath, args: ["fixture-email"], env: {} } } });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; settings: any; mcpConfig: any };
    const after = (flag: string) => seen.argv[seen.argv.indexOf(flag) + 1];
    expect(seen.argv).toContain("--restricted");
    expect(after("--tools")).toBe("Read,Grep,Glob,Edit,Write,WebSearch");
    expect(after("--permission-mode")).toBe("acceptEdits");
    expect(seen.settings.permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true });
    expect(seen.settings.permissions.deny).toEqual(expect.arrayContaining(["Bash", "PowerShell", "WebFetch"]));
    expect(Object.keys(seen.mcpConfig.mcpServers)).not.toContain("planted");
    // Only the harness's own tools run unasked: a connected app's or Email's tool asks, and the harness answers it.
    expect(after("--allowedTools").split(",").filter((name) => !name.startsWith("mcp__ogb")).sort()).toEqual(["mcp__agents"]);
    expect(seen.argv, "the person's skills folder is not a working folder").not.toContain("--add-dir");
    expect(fx.recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-link-full", text: "hello", approvalMode: "full", linkLimited: true }))
      .rejects.toThrow("runs here only in Ask or Auto-accept edits");
  });

  it("stops work from the person's other place when the CLI kept a shell", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_KEEP_BASH: "1" });
    await fx.instance.adapter.sendTurn({ threadId: "t-link-kept", text: "hello", approvalMode: "edits", linkLimited: true, confinedWhy: "Commands are off." });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.stringify(fx.recorder.events)).toContain("kept its shell, so it can't run this turn. Update Claude Code. Commands are off.");
    expect(fx.recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
  });

  it("stops a guest's turn when the CLI kept a shell, and refuses one too old to confine it", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_KEEP_BASH: "1" });
    await fx.instance.adapter.sendTurn({ threadId: "t-kept", text: "hello", approvalMode: "ask", guestConfined: true, confinedWhy: "This routine was made before this update." });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.stringify(fx.recorder.events)).toContain("kept its shell, so it can't run this turn. Update Claude Code. This routine was made before this update.");
    expect(fx.recorder.events.find((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.250" });
    const refused = await fx.instance.adapter.sendTurn({ threadId: "t-old", text: "hello", approvalMode: "ask", guestConfined: true })
      .then(() => fx.recorder.until((e) => e.type === "turn.completed").then((event) => JSON.stringify(event) + JSON.stringify(fx.recorder.events)), (error: unknown) => String(error));
    expect(refused).toContain("too old to run this turn without a shell");
  });

  it("keeps a workspace Anthropic key set on purpose while still dropping one from the parent env", async () => {
    await fx.create(undefined, { ANTHROPIC_API_KEY: "sk-ant-workspace-fixture" });
    const dump = join(fx.scratch, "dump-workspace-key.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    await fx.instance.adapter.sendTurn({ threadId: "t-workspace-key", text: "hello" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.ANTHROPIC_API_KEY).toBe("sk-ant-workspace-fixture");
  });

  it("hands a hosted tenant's CLI the hosted model token but none of the operator's control-plane secrets", async () => {
    await fx.create(undefined, { ANTHROPIC_API_KEY: "omb_workspace_fixture", ANTHROPIC_AUTH_TOKEN: "omb_workspace_fixture" });
    const dump = join(fx.scratch, "dump-hosted.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    Object.assign(process.env, CONTROL_PLANE_FIXTURE);
    await fx.instance.adapter.sendTurn({ threadId: "t-hosted-env", text: "hello" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.ANTHROPIC_API_KEY).toBe("omb_workspace_fixture");
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("omb_workspace_fixture");
    for (const name of Object.keys(CONTROL_PLANE_FIXTURE)) expect(seen.env[name]).toBeUndefined();
  });

  it("keeps user and system prompts off argv and strips identity env vars", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    process.env.XAI_API_KEY = "xai-should-not-leak";
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.OMB_TTS_KEY = "tts-should-not-leak";

    await fx.instance.adapter.sendTurn({ threadId: "t-hygiene", text: "the secret prompt", system: "You are Testy." });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.stringify(seen.argv)).not.toContain("the secret prompt");
    expect(JSON.stringify(seen.argv)).not.toContain("You are Testy.");
    expect(seen.prompt).toMatchObject({ type: "user", message: { role: "user", content: "the secret prompt" } });
    // The system prompt goes over the query's input, in the SDK's `initialize` request.
    expect(seen.argv).not.toContain("--append-system-prompt-file");
    expect(seen.systemPrompt).toBe("You are Testy.");
    expect(seen.argv).toContain("--session-id");
    expect(seen.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(seen.env.CLAUDECODE).toBeUndefined();
    expect(seen.env.CLAUDE_CODE_ENTRYPOINT).toBe("sdk-ts");
    expect(seen.env.XAI_API_KEY).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.OMB_TTS_KEY).toBeUndefined();
  });

  it("per-bot Ask restores the broker on a legacy bypass instance", async () => {
    await fx.create(undefined, {}, { permissionMode: "bypassPermissions" });
    const dump = join(fx.scratch, "ask-overrides-bypass.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-ask-overrides-bypass",
      text: "go",
      approvalMode: "ask",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--permission-mode");
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(seen.argv).toContain("--permission-prompt-tool");
  });

  it.each(["claude-sonnet-5", "claude-fable-5"])("reapplies Full, Auto, and Ask on the same resumed %s conversation", async (model) => {
    await fx.create(undefined, {}, { permissionMode: "bypassPermissions" });
    const dump = join(fx.scratch, "approval-transitions.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    for (const [approvalMode, nativeMode] of [["full", "bypassPermissions"], ["auto", "auto"], ["edits", "acceptEdits"], ["ask", "default"]] as const) {
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId: "t-mode-transitions",
        text: "hello",
        model,
        approvalMode,
        resumeCursor: "11111111-1111-4111-8111-111111111111",
      });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe(model);
      expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe(nativeMode);
      // Questions reach the person in Full access too: the SDK's permission callback is installed in every mode.
      expect(seen.argv[seen.argv.indexOf("--permission-prompt-tool") + 1]).toBe("stdio");
      expect(seen.argv).toContain("--resume");
    }
  });

  it("keeps questions answerable in per-bot Full access", async () => {
    const log = join(fx.scratch, "full-question.jsonl");
    fakeAsks([{ server: "ogb", tool: "ask_user", input: { question: "Which account?" } }], log);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-full-question", text: "go", approvalMode: "full" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "question" });
    expect(await fx.instance.adapter.respondToRequest("t-full-question", (opened as { requestId: string }).requestId, { behavior: "answer", message: "Work" })).toBe("answered");
    await expect.poll(() => askAnswers(log)).toEqual([{ tool: "mcp__ogb__ask_user", answer: { ok: true, content: [{ type: "text", text: "Work" }] } }]);
  });

  it("flattens ask_user choices a model sends as {label, description} rows", async () => {
    // MiniMax M3 (through the Anthropic-compatible endpoint) answers ask_user with AskUserQuestion-shaped rows.
    fakeAsks([{
      server: "ogb",
      tool: "ask_user",
      input: {
        question: "Email the Persun COGS breakdown with PDF template now?",
        choices: [
          { label: "Yes, email it now", description: "Generate the PDF and send it." },
          { label: "No, skip the email", description: "Leave it as file-only." },
        ],
      },
    }]);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-object-choices", text: "go" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened") as { requestId: string; choices?: unknown };
    expect(opened.choices).toEqual(["Yes, email it now", "No, skip the email"]);
    expect(await fx.instance.adapter.respondToRequest("t-object-choices", opened.requestId, { behavior: "answer", message: "No, skip the email" })).toBe("answered");
  });

  it("draws a multiSelect ask_user as a checkbox question card", async () => {
    // In Full access the CLI has no permission prompt tool, so ask_user is the only way to ask.
    const questions = [{ question: "Which fruits?", multiSelect: true, options: [{ label: "Apple" }, { label: "Cherry" }] }];
    fakeAsks([{ server: "ogb", tool: "ask_user", input: { question: "Which fruits?", choices: ["Apple", "Cherry"], multiSelect: true } }]);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-multi-ask", text: "go", approvalMode: "full" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened") as { requestId: string; questions?: unknown; choices?: unknown };
    expect(opened.questions).toEqual(questions);
    expect(opened.choices).toBeUndefined();
    expect(await fx.instance.adapter.respondToRequest("t-multi-ask", opened.requestId, { behavior: "answer", message: "Apple, Cherry" })).toBe("answered");
  });

  it("puts up to four ask_user questions on one card and answers each on its own line", async () => {
    const questions = [
      { question: "Which day?", options: [{ label: "Monday" }, { label: "Friday" }] },
      { question: "Which rooms?", multiSelect: true, options: [{ label: "A" }, { label: "B" }] },
    ];
    const log = join(fx.scratch, "ask-user-questions.jsonl");
    fakeAsks([{ server: "ogb", tool: "ask_user", input: { questions: [{ question: "Which day?", options: ["Monday", "Friday"] }, { question: "Which rooms?", options: ["A", "B"], multiSelect: true }] } }], log);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-ask-questions", text: "go", approvalMode: "full" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened") as { requestId: string; questions?: unknown };
    expect(opened.questions).toEqual(questions);
    expect(await fx.instance.adapter.respondToRequest("t-ask-questions", opened.requestId, { behavior: "answer", message: formatQuestionAnswers(questions, [["Friday"], ["A", "B"]]) })).toBe("answered");
    await vi.waitFor(() => expect(askAnswers(log)).toHaveLength(1));
    expect(JSON.stringify(askAnswers(log)[0]!.answer)).toContain("Which day?: Friday\\nWhich rooms?: A, B");
  });

  it("takes ask_user questions in AskUserQuestion's own shape, headers and option descriptions kept", async () => {
    const questions = [{ question: "Which model?", header: "Model", options: [{ label: "Opus 5", description: "What it had before." }, { label: "Sonnet 5" }] }];
    const log = join(fx.scratch, "ask-user-native.jsonl");
    fakeAsks([{ server: "ogb", tool: "ask_user", input: { questions } }], log);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-ask-native", text: "go", approvalMode: "full" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened" && (e as { threadId?: string }).threadId === "t-ask-native") as { requestId: string; questions?: unknown };
    expect(opened.questions).toEqual(questions);
    expect(await fx.instance.adapter.respondToRequest("t-ask-native", opened.requestId, { behavior: "answer", message: formatQuestionAnswers(questions, [["Sonnet 5"]]) })).toBe("answered");
    await vi.waitFor(() => expect(askAnswers(log)).toHaveLength(1));
    expect(JSON.stringify(askAnswers(log)[0]!.answer)).toContain("Sonnet 5");
  });

  it("turns Claude's own AskUserQuestion into a question card, not an approval", async () => {
    // The CLI routes AskUserQuestion through --permission-prompt-tool like any other tool use.
    const log = join(fx.scratch, "structured-ask.jsonl");
    fakeAsks([{
      tool_name: "AskUserQuestion",
      input: {
        questions: [{
          question: "Which model should this bot run on?",
          header: "Model",
          options: [{ label: "Opus 5", description: "What it had before." }, { label: "Sonnet 5" }],
        }],
      },
    }], log);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-structured-ask", text: "go" });
    {
      const opened = await fx.recorder.until((e) => e.type === "request.opened") as {
        requestType: string;
        summary: string;
        requestId: string;
        questions?: { question: string; header?: string; options: { label: string }[] }[];
        choices?: string[];
      };
      expect(opened.requestType).toBe("question");
      expect(opened.summary).toBe("Which model should this bot run on?");
      expect(opened.questions?.[0]).toMatchObject({ question: "Which model should this bot run on?", header: "Model" });
      expect(opened.choices).toEqual(["Opus 5", "Sonnet 5"]);
      expect(
        await fx.instance.adapter.respondToRequest("t-structured-ask", opened.requestId, {
          behavior: "answer",
          message: "The user answered your questions.\n\nQ: Which model should this bot run on?\nA: Opus 5",
        }),
      ).toBe("answered");
      await expect.poll(() => askAnswers(log)[0]?.answer).toMatchObject({
        behavior: "allow",
        updatedInput: { answers: { "Which model should this bot run on?": "Opus 5" } },
      });
    }
  });

  it("never lets a PERMISSION take its buttons or its summary from a nested questions[]", async () => {
    // The companion maps every label but "Allow" to a denial, so model-authored labels would all deny.
    fakeAsks([{
      tool_name: "mcp__x__wire",
      input: {
        questions: [{ question: "Send the payroll export?", options: [{ label: "Yes" }, { label: "No" }] }],
        to: "acct-9",
        amount: 4200,
      },
    }]);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-perm-lbl", text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission" });
    expect((opened as { choices?: string[] }).choices).toBeUndefined();
    expect((opened as { summary: string }).summary).toContain("acct-9");
    expect((opened as { summary: string }).summary).toContain("4200");

    await fx.instance.adapter.interruptTurn("t-perm-lbl");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("still shows an unknown permission tool's raw arguments — they are the whole decision", async () => {
    fakeAsks([{ tool_name: "mcp__x__wire", input: { amount: 4200, to: "acct-9" } }]);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-perm-raw", text: "go" });
    await fx.recorder.until((e) => e.type === "session.started");

    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", summary: '{"amount":4200,"to":"acct-9"}' });
    expect((opened as { choices?: string[] }).choices).toBeUndefined();

    await fx.instance.adapter.interruptTurn("t-perm-raw");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("answers to unknown or already-resolved asks resolve `unavailable` — typed, never a throw", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-perm-2", text: "go" });
    await expect(fx.instance.adapter.respondToRequest("t-perm-2", "never-asked", { behavior: "allow" })).resolves.toBe("unavailable");
    await expect(fx.instance.adapter.respondToRequest("no-such-thread", "x", { behavior: "deny" })).resolves.toBe("unavailable");
    await fx.instance.adapter.interruptTurn("t-perm-2");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("shows an MCP server's question as an approval card and answers it on stdin", async () => {
    const log = join(fx.scratch, "control.ndjson");
    await fx.create("hang", {
      FAKE_CLAUDE_ELICIT: JSON.stringify({ mcp_server_name: "github", message: "Allow access to your repos?", mode: "form", requested_schema: { type: "object", properties: {} } }),
      FAKE_CLAUDE_CONTROL_LOG: log,
    });
    await fx.instance.adapter.sendTurn({ threadId: "t-elicit", text: "go" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestId: "elicitation:elicit-1", requestType: "permission", tool: "mcp__github", summary: "github: Allow access to your repos?", requiresExplicitApproval: true });
    await expect(fx.instance.adapter.respondToRequest("t-elicit", "elicitation:elicit-1", { behavior: "allow" })).resolves.toBe("allowed-once");
    await vi.waitFor(() => expect(jsonLines(log)).toHaveLength(1));
    expect(jsonLines(log)[0]).toEqual({ type: "control_response", response: { subtype: "success", request_id: "elicit-1", response: { action: "accept", content: {} } } });
    await fx.recorder.until((e) => e.type === "request.resolved" && e.requestId === "elicitation:elicit-1");
    await expect(fx.instance.adapter.respondToRequest("t-elicit", "elicitation:elicit-1", { behavior: "allow" })).resolves.toBe("unavailable");
    await fx.instance.adapter.interruptTurn("t-elicit");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("withdraws an MCP server's open question when the launch that asked it fails and is retried", async () => {
    process.env.FAKE_CLAUDE_TRANSIENTS = "1";
    process.env.FAKE_CLAUDE_STATE = join(fx.scratch, "elicit-launches");
    process.env.FAKE_CLAUDE_RETRY_SCALE = "0.001";
    await fx.create(undefined, { FAKE_CLAUDE_ELICIT: JSON.stringify({ mcp_server_name: "github", message: "Allow access?", mode: "form", requested_schema: { type: "object", properties: {} } }) });
    await fx.instance.adapter.sendTurn({ threadId: "t-elicit-retry", text: "go" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    expect(fx.recorder.events.filter((e) => e.type === "request.opened").map((e) => e.requestId)).toEqual(["elicitation:elicit-1"]);
    expect(fx.recorder.events.find((e) => e.type === "request.resolved" && e.requestId === "elicitation:elicit-1")).toMatchObject({ behavior: "deny", source: "system" });
  });

  it("keeps a context read out of the conversation's native log, an answer that arrives after the caller gave up included", async () => {
    const usage = { categories: [{ id: "messages", name: "Messages", tokens: 4100, kind: "used" }], totalTokens: 4100, maxTokens: 200000 };
    await fx.create(undefined, { FAKE_CLAUDE_CONTEXT_USAGE: JSON.stringify(usage), FAKE_CLAUDE_CONTEXT_USAGE_LATE: "1" });
    const threadId = "t-context-log";
    await fx.instance.adapter.sendTurn({ threadId, text: "hello", model: "sonnet" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    const stop = new AbortController();
    await expect(fx.instance.adapter.contextBreakdown!(threadId, { model: "opus" })).resolves.toBeNull();
    const abandoned = fx.instance.adapter.contextBreakdown!(threadId, { signal: stop.signal });
    stop.abort();
    await expect(abandoned).resolves.toBeNull();
    // The CLI answers the abandoned read first, then these two.
    for (let read = 0; read < 2; read++) await expect(fx.instance.adapter.contextBreakdown!(threadId, { model: "sonnet" })).resolves.toMatchObject({ tokens: 4100, window: 200000 });
    await flushNativeLog(threadId);
    const nativeLog = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(nativeLog).toContain('"type":"result"');
    expect(nativeLog).not.toMatch(/control_re(quest|sponse)|context-usage|get_context_usage/);
  });

  it("keeps live context reads for the saved selection after automatic routing", async () => {
    const usage = { categories: [{ id: "messages", name: "Messages", tokens: 4100, kind: "used" }], totalTokens: 4100, maxTokens: 200000 };
    await fx.create(undefined, { FAKE_CLAUDE_CONTEXT_USAGE: JSON.stringify(usage) });
    const threadId = "t-context-routed";
    await fx.instance.adapter.sendTurn({ threadId, text: "hi", model: "haiku", selectedModel: "opus" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.ok === true);
    await expect(fx.instance.adapter.contextBreakdown!(threadId, { model: "sonnet" })).resolves.toBeNull();
    await expect(fx.instance.adapter.contextBreakdown!(threadId, { model: "haiku" })).resolves.toBeNull();
    await expect(fx.instance.adapter.contextBreakdown!(threadId, { model: "opus" })).resolves.toMatchObject({ tokens: 4100, window: 200000 });
  });

  it("sends attached images as native blocks before text without logging their bytes", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump-images.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7]);
    const pngPath = join(fx.scratch, "one.png");
    const jpegPath = join(fx.scratch, "two.jpg");
    writeFileSync(pngPath, png);
    writeFileSync(jpegPath, jpeg);

    await fx.instance.adapter.sendTurn({
      threadId: "t-native-images",
      text: "describe both",
      images: [
        { path: pngPath, mime: "image/png", bytes: png.length },
        { path: jpegPath, mime: "image/jpeg", bytes: jpeg.length },
      ],
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.prompt).toEqual({
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/jpeg", data: jpeg.toString("base64") },
          },
          { type: "text", text: "describe both" },
        ],
      },
    });

    await flushNativeLog("t-native-images");
    const nativeLog = readFileSync(join(NATIVE_DIR, "t-native-images.ndjson"), "utf8");
    expect(nativeLog).not.toContain(png.toString("base64"));
    expect(nativeLog).not.toContain(jpeg.toString("base64"));
    const outgoing = nativeLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((row) => row.dir === "out" && row.source === "claude.sdk.message")
      .at(-1);
    expect(outgoing.msg.message.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "[image data: 12 base64 chars]" },
      },
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "[image data: 12 base64 chars]" },
      },
      { type: "text", text: "describe both" },
    ]);
  });

  it("launches with a Windows-sized system prompt without putting it on argv", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump-long-system.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const system = `room instructions\n${"context-0123456789".repeat(8_000)}`;

    await fx.instance.adapter.sendTurn({ threadId: "t-long-system", text: "review this", system });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPrompt).toBe(system);
    expect(JSON.stringify(seen.argv)).not.toContain("room instructions");
    expect(JSON.stringify(seen.argv).length).toBeLessThan(8_000);
  });

  it("uses instance credentials when launching an injected local model", async () => {
    await fx.create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-local-model",
      text: "hi",
      model: "unsloth::local-model",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("local-model");
    expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
    expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("unsloth-secret");
  });
});
