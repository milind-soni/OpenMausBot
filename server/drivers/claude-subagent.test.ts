import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ensureDirs, NATIVE_DIR } from "../config.ts";
import { publishedMessages } from "../harness/text-items.testkit.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { CHILD_REPORT, LATE_CHILD_REPORT, claudeChildFrame, claudeSubagentReports } from "../testing/claude-subagent-fixture.ts";
import { ClaudeDriver } from "./claude.ts";
import { flushNativeLog } from "./native.ts";

async function replay(frames: { before: unknown[]; after: unknown[] }, check: (events: ReturnType<typeof recordEvents>["events"], log: string) => void) {
  ensureDirs();
  const scratch = mkdtempSync(join(tmpdir(), "omb-child-frames-")), path = join(scratch, "frames.json");
  writeFileSync(path, JSON.stringify(frames));
  const instance = await ClaudeDriver.create({ instanceId: "claude-child-fixture", displayName: "Fixture", enabled: true,
    config: { cli: fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url)), permissionMode: "acceptEdits" },
    environment: { FAKE_CLAUDE_EXTRA_FRAMES: path } });
  const recorder = recordEvents(instance.adapter), threadId = basename(scratch);
  try {
    await instance.adapter.sendTurn({ threadId, text: "Answer briefly." });
    await recorder.until(event => event.type === "turn.completed");
    let log = "";
    await expect.poll(async () => { await flushNativeLog(threadId); log = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8"); return log.includes(LATE_CHILD_REPORT); }).toBe(true);
    check(recorder.events, log);
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(scratch); }
}

it("keeps five full child reports and a late result out of the root chat while retaining native diagnostics", async () => {
  await replay(claudeSubagentReports(), (events, log) => {
    expect(publishedMessages(events)).toHaveLength(1);
    expect(publishedMessages(events).map(message => message.completed)).toEqual(["hello from fake claude"]);
    expect(events.filter(event => event.type === "content.delta").every(event => !event.delta?.includes(CHILD_REPORT))).toBe(true);
    expect(log).toContain(CHILD_REPORT); expect(log).toContain(LATE_CHILD_REPORT);
  });
});

it("does not let child session metadata, tools, errors or completion settle or relabel the root turn", async () => {
  const frames = claudeSubagentReports();
  await replay({ before: [
    claudeChildFrame("system", { subtype: "init", tools: [] }),
    claudeChildFrame("system", { subtype: "compact_boundary" }),
    claudeChildFrame("system", { subtype: "thinking_tokens", estimated_tokens: 999999 }),
    claudeChildFrame("assistant", { is_api_error_message: true, message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] } }),
    claudeChildFrame("assistant", { message: { content: [{ type: "tool_use", id: "child-tool", name: "Read", input: { file_path: "/fixture" } }], usage: { input_tokens: 999999, output_tokens: 999999 } } }),
    claudeChildFrame("user", { message: { content: [{ type: "tool_result", tool_use_id: "child-tool", content: "Child data" }] } }),
    claudeChildFrame("result", { is_error: true, result: "Child failed", total_cost_usd: 99 }),
    claudeChildFrame("tool_progress", { tool_use_id: "child-tool", tool_name: "Task", elapsed_time_seconds: 30 }),
  ], after: frames.after }, events => {
    expect(publishedMessages(events)).toHaveLength(1);
    expect(publishedMessages(events).map(message => message.completed)).toEqual(["hello from fake claude"]);
    expect(events.filter(event => event.type === "turn.completed")).toEqual([expect.objectContaining({ ok: true, cost: 0.01 })]);
    expect(events.filter(event => event.type === "session.started").every(event => event.sessionId !== "child-native-session")).toBe(true);
    expect(events.filter(event => ["runtime.error", "context.compacted"].includes(event.type))).toEqual([]);
    expect(events.some(event => event.itemId === "child-tool")).toBe(false);
    expect(events.filter(event => event.type === "thread.token-usage.updated").every(event => event.input < 999999 && event.output < 999999)).toBe(true);
    expect(events.some(event => event.type === "item.updated" && event.itemType === "reasoning")).toBe(false);
    expect(events.some(event => event.type === "item.updated" && event.itemType === "tool")).toBe(true);
  });
});
