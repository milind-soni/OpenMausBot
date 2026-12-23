import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CodexSessionProvider, copyCodexSession, readCodexTranscript } from "./agent-sessions/providers/codex.ts";
import { countProviderSessionMessages, listProviderSessions } from "./agent-sessions/service.ts";
import type { AgentSessionListOptions } from "./agent-sessions/types.ts";

const codexProvider = CodexSessionProvider;
const listCodexSessions = (dir: string, options?: AgentSessionListOptions) =>
  listProviderSessions(codexProvider, dir, options);
const readCodexSession = (dir: string, id: string, options?: { taken?: ReadonlySet<string> }) =>
  readCodexTranscript(dir, id, options);
const countCodexSessionMessages = (dir: string, ids: readonly string[]) =>
  countProviderSessionMessages(codexProvider, dir, ids);

const SESSION = "11111111-1111-4111-8111-111111111111";
const LATER = "22222222-2222-4222-8222-222222222222";
let home: string;
let project: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omb-codex-sessions-"));
  project = join(home, "project");
  mkdirSync(project, { recursive: true });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

type Row = Record<string, unknown>;
const at = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
const meta = (id: string, minute = 0, cwd = project): Row => ({ timestamp: at(minute), type: "session_meta", payload: { id, session_id: id, timestamp: at(minute), cwd } });
const turn = (minute = 0, model = "gpt-5.1-codex"): Row => ({ timestamp: at(minute), type: "turn_context", payload: { model, cwd: project } });
const userEvent = (id: string, text: string, minute = 1): Row => ({ timestamp: at(minute), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id, content: [{ type: "text", text }] } } });
const agentEvent = (id: string, text: string, minute = 2): Row => ({ timestamp: at(minute), type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id, content: [{ type: "Text", text }] } } });
const commandCall = (callId: string, command: string, minute = 2): Row => ({ timestamp: at(minute), type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: command }), call_id: callId } });
const commandOutput = (callId: string, output: string, minute = 2): Row => ({ timestamp: at(minute), type: "response_item", payload: { type: "function_call_output", call_id: callId, output } });
const commandItem = (callId: string, command: string, output: string, minute = 2): Row => ({ timestamp: at(minute), type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: callId, command: ["/bin/zsh", "-lc", command], aggregated_output: output, exit_code: 0, status: "completed" } } });
const responseMessage = (id: string, role: string, text: string, minute = 1): Row => ({ timestamp: at(minute), type: "response_item", payload: { type: "message", id, role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] } });

function fileFor(id: string, minute = 0, suffix = "", archived = false): string {
  const dir = archived ? join(home, "archived_sessions") : join(home, "sessions", "2026", "11", "01");
  mkdirSync(dir, { recursive: true });
  const name = `rollout-2026-11-01T10-${String(minute).padStart(2, "0")}-00-${id}${suffix}.jsonl`;
  return join(dir, name);
}

function writeSession(id: string, rows: Row[], options: { minute?: number; suffix?: string; archived?: boolean; title?: string } = {}): string {
  const file = fileFor(id, options.minute ?? 0, options.suffix ?? "", options.archived ?? false);
  const content = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileSync(file, options.archived ? zstdCompressSync(Buffer.from(content)) : content);
  if (options.archived) writeFileSync(`${file}.zst`, readFileSync(file));
  if (options.archived) rmSync(file);
  const indexPath = join(home, "session_index.jsonl");
  if (options.title !== undefined) writeFileSync(indexPath, `${JSON.stringify({ id, thread_name: options.title, updated_at: at(5) })}\n`, { flag: "a" });
  return file;
}

describe("readCodexSession", () => {
  it("reads a current transcript with its title, folder, model, tool call and reply", async () => {
    writeSession(SESSION, [
      meta(SESSION),
      turn(0, "gpt-5.1-codex"),
      userEvent("u1", "Fix the build"),
      commandCall("call-1", "pnpm test"),
      commandItem("call-1", "pnpm test", "all passed"),
      commandOutput("call-1", "all passed"),
      agentEvent("a1", "The build is fixed."),
    ], { title: "Fix the build" });
    const listed = await listCodexSessions(home);
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]).toMatchObject({
      agent: "codex", id: SESSION, title: "Fix the build", cwd: project, folderName: "project", model: "gpt-5.1-codex",
    });
    expect(listed.sessions[0]!.folderMissing).toBe(false);
    const read = await readCodexSession(home, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages).toEqual([
      expect.objectContaining({ role: "user", kind: "text", text: "Fix the build" }),
      expect.objectContaining({ role: "bot", kind: "activity", tool: expect.objectContaining({ name: "exec_command", input: expect.stringContaining("pnpm test"), output: "all passed", ok: true }) }),
      expect.objectContaining({ role: "bot", kind: "text", text: "The build is fixed." }),
    ]);
  });

  it("joins a thread's continued rollout files in order", async () => {
    writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "First"), agentEvent("a1", "First answer")], { minute: 0, title: "Continued" });
    writeSession(SESSION, [meta(SESSION), turn(), userEvent("u2", "Second"), agentEvent("a2", "Second answer")], { minute: 30 });
    const listed = await listCodexSessions(home);
    expect(listed.sessions).toHaveLength(1);
    const read = await readCodexSession(home, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages.filter((message) => message.kind === "text").map((message) => message.text)).toEqual(["First", "First answer", "Second", "Second answer"]);
  });

  it("imports only the content after the latest compaction boundary", async () => {
    writeSession(SESSION, [
      meta(SESSION), turn(),
      userEvent("u1", "Old request", 1), agentEvent("a1", "Old answer", 2),
      { timestamp: at(3), type: "compacted", payload: { message: "Summary of the old request" } },
      userEvent("u2", "New request", 4), agentEvent("a2", "New answer", 5),
    ], { title: "Compacted" });
    const read = await readCodexSession(home, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages[0]).toMatchObject({ kind: "compaction", importedCompaction: true });
    expect(read.session.messages.filter((message) => message.kind === "text").map((message) => message.text)).toEqual(["New request", "New answer"]);
  });

  it("reads an archived compressed transcript", async () => {
    writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "Archived question"), agentEvent("a1", "Archived answer")], {
      minute: 0, archived: true, title: "Archived thread",
    });
    const listed = await listCodexSessions(home);
    expect(listed.sessions.map((session) => session.id)).toEqual([SESSION]);
    expect(listed.sessions[0]!.title).toBe("Archived thread");
    const read = await readCodexSession(home, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages.map((message) => message.text)).toEqual(["Archived question", "Archived answer"]);
  });

  it("falls back to response items when the transcript has no display events", async () => {
    writeSession(SESSION, [
      meta(SESSION), turn(),
      responseMessage("m1", "user", "Wire-only question"),
      commandCall("call-1", "ls"),
      commandOutput("call-1", "a\nb"),
      responseMessage("m2", "assistant", "Wire-only answer", 2),
    ], { title: "Wire only" });
    const read = await readCodexSession(home, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages).toEqual([
      expect.objectContaining({ role: "user", kind: "text", text: "Wire-only question" }),
      expect.objectContaining({ role: "bot", kind: "activity", tool: expect.objectContaining({ name: "exec_command", output: "a\nb" }) }),
      expect.objectContaining({ role: "bot", kind: "text", text: "Wire-only answer" }),
    ]);
  });

  it("keeps every response message when the transcript carries no item ids", async () => {
    writeSession(SESSION, [
      meta(SESSION), turn(),
      responseMessage("", "user", "First question", 1),
      responseMessage("", "assistant", "First answer", 2),
      responseMessage("", "user", "Second question", 3),
    ], { title: "No ids" });
    const read = await readCodexSession(home, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages.map((message) => message.text)).toEqual(["First question", "First answer", "Second question"]);
  });

  it("counts the text rows the dialog shows", async () => {
    writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "One"), agentEvent("a1", "Two")], { title: "Counted" });
    expect(await countCodexSessionMessages(home, [SESSION])).toEqual({ [SESSION]: 2 });
  });

  it("copies a thread's files into another Codex home", async () => {
    const target = mkdtempSync(join(tmpdir(), "omb-codex-target-"));
    try {
      writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "Copy me"), agentEvent("a1", "Copied")], { title: "Copied" });
      const result = copyCodexSession(home, SESSION, target);
      expect(result).toMatchObject({ ok: true, copied: 1 });
      const copied = join(target, "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-00-${SESSION}.jsonl`);
      expect(statSync(copied).size).toBeGreaterThan(0);
      expect(readFileSync(copied, "utf8")).toContain("Copy me");
      expect(copyCodexSession(home, SESSION, target)).toMatchObject({ ok: true, copied: 0 });
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("leaves a missing folder marked and refuses a transcript with no messages", async () => {
    const gone = join(home, "gone");
    writeSession(LATER, [meta(LATER, 0, gone), userEvent("u1", "Where is it")], { title: "Gone" });
    writeSession(SESSION, [meta(SESSION), turn()], { title: "Empty" });
    const listed = await listCodexSessions(home);
    expect(listed.sessions.find((session) => session.id === LATER)?.folderMissing).toBe(true);
    expect(listed.sessions.some((session) => session.id === SESSION)).toBe(false);
    expect(await readCodexSession(home, LATER)).toMatchObject({ ok: true });
  });

  it("deduplicates repeated rows across continued rollouts and clears truncated when post-compaction fits", async () => {
    const preCompaction = Array.from({ length: 1005 }, (_, index) => userEvent(`old-${index}`, `Old ${index}`, 0));
    writeSession(SESSION, [
      meta(SESSION), turn(),
      ...preCompaction,
      { timestamp: at(3), type: "compacted", payload: { message: "Summary" } },
      userEvent("u-keep", "Fresh question", 4),
      commandCall("call-dup", "ls", 4),
      commandItem("call-dup", "ls", "file.ts", 4),
      agentEvent("a-keep", "Fresh answer", 5),
    ], { minute: 0, title: "Deduped" });
    writeSession(SESSION, [
      meta(SESSION), turn(),
      { timestamp: at(3), type: "compacted", payload: { message: "Summary" } },
      userEvent("u-keep", "Fresh question", 4),
      commandItem("call-dup", "ls", "file.ts", 4),
      agentEvent("a-keep", "Fresh answer", 5),
      userEvent("u-next", "Follow up", 6),
    ], { minute: 30 });
    const read = await readCodexSession(home, SESSION);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.truncated).toBe(false);
    expect(read.session.messages.map((message) => message.kind === "text" ? message.text : message.kind)).toEqual([
      "compaction", "Fresh question", "activity", "Fresh answer", "Follow up",
    ]);
  });

  it("unwraps Codex attachment wrappers for title/preview, skips subagent origins, reads legacy events, and matches NFD paths", async () => {
    const subagent = "33333333-3333-4333-8333-333333333333";
    const legacy = "44444444-4444-4444-8444-444444444444";
    const nfdDir = join(home, "cafe\u0301-workspace");
    mkdirSync(nfdDir, { recursive: true });
    const wrapped = "# Chrome tabs:\n- docs\n\n## My request for Codex:\nFix the login bug";
    writeSession(SESSION, [
      { timestamp: 9e18, type: "session_meta", payload: { id: SESSION, cwd: nfdDir, timestamp: at(0) } },
      { timestamp: at(0), type: "turn_context", payload: { model: "gpt-5.1-codex", cwd: nfdDir } },
      userEvent("u1", wrapped, 1),
    ]);
    writeSession(subagent, [
      { timestamp: at(0), type: "session_meta", payload: { id: subagent, cwd: project, source: { subagent: { parent_thread_id: SESSION } } } },
      userEvent("u1", "Subagent task"),
    ]);
    writeSession(legacy, [
      { timestamp: at(0), type: "session_meta", payload: { id: legacy, cwd: project, title: "Meta fallback title" } },
      { timestamp: at(1), type: "event_msg", payload: { type: "user_message", message: "Legacy ask" } },
      { timestamp: at(2), type: "event_msg", payload: { type: "agent_message", message: "Legacy reply" } },
    ]);
    const listed = await listCodexSessions(home);
    expect(listed.sessions.map((session) => session.id)).not.toContain(subagent);
    expect(listed.sessions.find((session) => session.id === SESSION)).toMatchObject({ title: "Fix the login bug", preview: "Fix the login bug" });
    expect(listed.sessions.find((session) => session.id === legacy)?.title).toBe("Meta fallback title");
    expect((await listCodexSessions(home, { query: "caf\u00e9" })).sessions.map((session) => session.id)).toEqual([SESSION]);
    expect(await readCodexSession(home, subagent)).toMatchObject({ ok: false, reason: "empty" });
    const legacyRead = await readCodexSession(home, legacy);
    expect(legacyRead.ok && legacyRead.session.messages.map((message) => message.text)).toEqual(["Legacy ask", "Legacy reply"]);
  });

  it("isolates message count cache across Codex homes and decompresses archived rollouts when copying into the same home", async () => {
    const otherHome = mkdtempSync(join(tmpdir(), "omb-codex-other-"));
    try {
      writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "One"), agentEvent("a1", "Two")], { archived: true, title: "Archived" });
      const otherDir = join(otherHome, "sessions", "2026", "11", "01");
      mkdirSync(otherDir, { recursive: true });
      writeFileSync(join(otherDir, `rollout-2026-11-01T10-00-00-${SESSION}.jsonl`), [
        meta(SESSION), turn(), userEvent("u1", "Only one"),
      ].map((row) => JSON.stringify(row)).join("\n"));
      expect(await countCodexSessionMessages(home, [SESSION])).toEqual({ [SESSION]: 2 });
      expect(await countCodexSessionMessages(otherHome, [SESSION])).toEqual({ [SESSION]: 1 });

      const unpacked = copyCodexSession(home, SESSION, home);
      expect(unpacked).toEqual({ ok: true, copied: 1 });
      const activeFile = join(home, "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-00-${SESSION}.jsonl`);
      expect(statSync(activeFile).size).toBeGreaterThan(0);
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
    }
  });

  it("deduplicates live .jsonl and archived .jsonl.zst twins while preferring the live file", async () => {
    writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "Live copy"), agentEvent("a1", "Live reply")], { minute: 0, title: "Twin" });
    writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "Stale archive"), agentEvent("a1", "Stale reply")], { minute: 0, archived: true });
    const discovered = await codexProvider.discover(home);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.locator.files).toHaveLength(1);
    expect(discovered[0]!.locator.archived).toBe(false);
    const read = await readCodexSession(home, SESSION);
    expect(read.ok && read.session.messages.map((message) => message.text)).toEqual(["Live copy", "Live reply"]);
  });

  it("slices paginated history_base ancestors without resurrecting reverted turns and avoids duplicate legacy+item_completed rows", async () => {
    const seg2 = "55555555-5555-4555-8555-555555555555";
    const parentRows: Row[] = [
      meta(SESSION, 0),
      turn(0),
      userEvent("u1", "Keep first question", 1),
      agentEvent("a1", "Keep first answer", 2),
      userEvent("u-reverted", "Reverted question", 3),
      agentEvent("a-reverted", "Reverted answer", 4),
    ];
    writeSession(SESSION, parentRows, { minute: 0, title: "Paginated" });
    const keepLines = parentRows.slice(0, 4).map((row) => JSON.stringify(row)).join("\n") + "\n";
    writeSession(SESSION, [
      {
        timestamp: at(10),
        type: "session_meta",
        payload: {
          id: SESSION,
          cwd: project,
          history_mode: "paginated",
          history_base: { thread_id: SESSION, end_ordinal_exclusive: 4, end_byte_offset: Buffer.byteLength(keepLines, "utf8") },
        },
      },
      turn(10),
      { timestamp: at(11), type: "event_msg", payload: { type: "user_message", message: "Duplicate legacy echo" } },
      userEvent("u2", "New branch question", 11),
      agentEvent("a2", "New branch answer", 12),
    ], { minute: 10, suffix: `_${seg2}` });

    const read = await readCodexSession(home, SESSION);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((message) => message.text)).toEqual([
      "Keep first question",
      "Keep first answer",
      "New branch question",
      "New branch answer",
    ]);
  });

  it("recognizes legacy context_compacted, strips hidden XML wrappers, and reads snake_case items plus local/custom tool calls", async () => {
    writeSession(SESSION, [
      meta(SESSION),
      turn(0, "gpt-5.2-codex"),
      { timestamp: at(1), type: "event_msg", payload: { type: "item_completed", item: { type: "user_message", id: "u0", content: [{ type: "text", text: "Pre-compaction" }] } } },
      { timestamp: at(2), type: "event_msg", payload: { type: "context_compacted" } },
      { timestamp: at(3), type: "event_msg", payload: { type: "item_completed", item: { type: "user_message", id: "u1", content: [{ type: "text", text: "<current_datetime>2026-11-01</current_datetime>\n<skill>meta</skill>\nRun the patch" }] } } },
      { timestamp: at(4), type: "response_item", payload: { type: "local_shell_call", call_id: "sh-1", action: { command: ["git", "diff"] } } },
      { timestamp: at(4), type: "response_item", payload: { type: "function_call_output", call_id: "sh-1", output: "diff output" } },
      { timestamp: at(5), type: "response_item", payload: { type: "custom_tool_call", call_id: "ct-1", name: "apply_patch", input: "*** Begin Patch" } },
      { timestamp: at(5), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "ct-1", output: "patched" } },
      { timestamp: at(6), type: "event_msg", payload: { type: "item_completed", item: { type: "file_change", id: "fc-1", changes: [{ path: "src/app.ts", kind: "modify" }], status: "completed" } } },
      { timestamp: at(7), type: "event_msg", payload: { type: "item_completed", item: { type: "agent_message", id: "a1", content: [{ type: "text", text: "Patch applied." }] } } },
    ]);

    const xmlTitled = "77777777-7777-4777-8777-777777777777";
    writeSession(xmlTitled, [
      meta(xmlTitled),
      turn(0, "gpt-5.2-codex"),
      { timestamp: at(1), type: "event_msg", payload: { type: "item_completed", item: { type: "user_message", id: "u1", content: [{ type: "text", text: "<current_datetime>2026-11-01</current_datetime>\nClean XML-stripped title" }] } } },
    ]);

    const listed = await listCodexSessions(home);
    expect(listed.sessions.find((session) => session.id === SESSION)).toMatchObject({ title: "Pre-compaction", preview: "Patch applied." });
    expect(listed.sessions.find((session) => session.id === xmlTitled)).toMatchObject({ title: "Clean XML-stripped title", preview: "Clean XML-stripped title" });

    const read = await readCodexSession(home, SESSION);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages[0]).toMatchObject({ kind: "compaction", importedCompaction: true });
    expect(read.session.messages.slice(1).map((message) => (
      message.kind === "activity"
        ? ["activity", message.tool?.name, message.tool?.summary, message.tool?.output]
        : [message.role, message.text]
    ))).toEqual([
      ["user", "Run the patch"],
      ["activity", "shell", "git diff", "diff output"],
      ["activity", "apply_patch", undefined, "patched"],
      ["activity", "apply_patch", "app.ts", expect.stringContaining("src/app.ts")],
      ["bot", "Patch applied."],
    ]);
  });

  it("reads tail metadata from large >256 KiB zstd archives, invalidates summary cache on session_index change, and refreshes stale copied rollouts", async () => {
    const bigArchive = "66666666-6666-4666-8666-666666666666";
    const filler = Array.from({ length: 40 }, (_, index) => agentEvent(`pad-${index}`, `Padding ${index} ${"Q".repeat(8 * 1024)}`, 1));
    writeSession(bigArchive, [
      meta(bigArchive),
      turn(0, "gpt-5.1-codex"),
      userEvent("u1", "Start large archive", 1),
      ...filler,
      turn(9, "gpt-5.3-codex"),
      agentEvent("a-tail", "Final archived summary line.", 10),
    ], { archived: true, title: "Initial title" });

    const first = (await listCodexSessions(home)).sessions.find((session) => session.id === bigArchive)!;
    expect(first).toMatchObject({ title: "Initial title", preview: "Final archived summary line.", model: "gpt-5.3-codex" });

    const indexPath = join(home, "session_index.jsonl");
    writeFileSync(indexPath, `${JSON.stringify({ id: bigArchive, thread_name: "Updated title", updated_at: at(12) })}\n`, { flag: "a" });
    utimesSync(indexPath, new Date("2026-11-05T00:00:00Z"), new Date("2026-11-05T00:00:00Z"));
    const second = (await listCodexSessions(home)).sessions.find((session) => session.id === bigArchive)!;
    expect(second.title).toBe("Updated title");

    const target = mkdtempSync(join(tmpdir(), "omb-codex-refresh-"));
    try {
      const src = writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "Version 1")], { title: "Refresh" });
      utimesSync(src, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
      expect(copyCodexSession(home, SESSION, target)).toEqual({ ok: true, copied: 1 });
      expect(copyCodexSession(home, SESSION, target)).toEqual({ ok: true, copied: 0 });
      writeFileSync(src, [meta(SESSION), turn(), userEvent("u1", "Version 1"), agentEvent("a2", "Version 2")].map((row) => JSON.stringify(row)).join("\n") + "\n");
      utimesSync(src, new Date("2026-11-06T00:00:00Z"), new Date("2026-11-06T00:00:00Z"));
      expect(copyCodexSession(home, SESSION, target)).toEqual({ ok: true, copied: 1 });
      const copied = join(target, "sessions", "2026", "11", "01", `rollout-2026-11-01T10-00-00-${SESSION}.jsonl`);
      expect(readFileSync(copied, "utf8")).toContain("Version 2");

      // A strictly newer target copy is preserved even when its size differs from source.
      writeFileSync(copied, `${readFileSync(copied, "utf8")}${JSON.stringify(agentEvent("a3", "Continued in bot"))}\n`);
      utimesSync(copied, new Date("2026-11-08T00:00:00Z"), new Date("2026-11-08T00:00:00Z"));
      expect(copyCodexSession(home, SESSION, target)).toEqual({ ok: true, copied: 0 });
      expect(readFileSync(copied, "utf8")).toContain("Continued in bot");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("extracts text from MCP content-block arrays and preserves multi-byte UTF-8 across zstd chunk boundaries", async () => {
    const mcpSession = "77777777-7777-4777-8777-777777777777";
    const rows: Row[] = [
      meta(mcpSession),
      turn(),
      userEvent("u1", "查询文档", 1),
      {
        timestamp: at(2),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "mcpToolCall",
            id: "mcp-1",
            server: "docs",
            tool: "search",
            arguments: { query: "中文" },
            result: { content: [{ type: "text", text: "MCP block result" }] },
            status: "completed",
          },
        },
      },
    ];
    const beforePad = Buffer.byteLength(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    const padShell = Buffer.byteLength(`${JSON.stringify(userEvent("u-pad", "", 2))}\n`, "utf8");
    const replyTemplate = JSON.stringify(agentEvent("a1", "__MARKER__", 3));
    const replyOffset = Buffer.byteLength(replyTemplate.slice(0, replyTemplate.indexOf("__MARKER__")), "utf8");
    rows.push(userEvent("u-pad", "x".repeat(Math.max(0, 16_383 - beforePad - padShell - replyOffset)), 2));
    rows.push(agentEvent("a1", "éclair 边界字符完成", 3));
    writeSession(mcpSession, rows, { archived: true, title: "MCP 中文测试" });

    const listed = (await listCodexSessions(home)).sessions.find((session) => session.id === mcpSession);
    expect(listed?.preview).not.toContain("\uFFFD");
    expect(listed?.preview).toContain("éclair 边界字符完成");

    const read = await readCodexTranscript(home, mcpSession);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const toolRow = read.session.messages.find((message) => message.kind === "activity");
    expect(toolRow?.tool).toMatchObject({ name: "docs.search", output: "MCP block result", ok: true });
  });

  it("strips hidden tags with original UTF-16 offsets and linear time on unclosed tags", async () => {
    const unicodeSession = "88888888-8888-4888-8888-888888888888";
    writeSession(unicodeSession, [
      meta(unicodeSession),
      turn(),
      userEvent("u1", "İ<skill>meta</skill>hello", 1),
      agentEvent("a1", "first", 2),
      userEvent("u2", "<skill>İ</skill>world", 3),
      agentEvent("a2", "second", 4),
      userEvent("u3", `prefix ${"<skill ".repeat(4000)}tail`, 5),
      agentEvent("a3", "third", 6),
    ]);
    const startedAt = Date.now();
    const read = await readCodexTranscript(home, unicodeSession);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const users = read.session.messages.filter((m) => m.role === "user").map((m) => m.text);
    expect(users[0]).toBe("İhello");
    expect(users[1]).toBe("world");
    expect(users[2]).toContain("prefix");
  });

  it("keeps readable rollout messages when an older archived .zst segment is corrupt", async () => {
    const partialSession = "99999999-9999-4999-8999-999999999999";
    const archivedDir = join(home, "archived_sessions");
    mkdirSync(archivedDir, { recursive: true });
    writeFileSync(join(archivedDir, `rollout-2026-11-01T08-00-00-${partialSession}.jsonl.zst`), Buffer.from("corrupt zstd bytes"));
    const liveDir = join(home, "sessions", "2026", "11", "01");
    mkdirSync(liveDir, { recursive: true });
    writeFileSync(join(liveDir, `rollout-2026-11-01T10-00-00-${partialSession}.jsonl`), [
      meta(partialSession, 0),
      turn(0),
      userEvent("u1", "Still readable turn", 1),
      agentEvent("a1", "Recovered answer", 2),
    ].map((row) => JSON.stringify(row)).join("\n"));

    const read = await readCodexTranscript(home, partialSession);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.truncated).toBe(true);
    expect(read.session.messages.map((m) => m.text)).toEqual(["Still readable turn", "Recovered answer"]);
  });

  it("links the instance's configured person Codex home rather than the transcript home when isolated", async () => {
    const transcriptHome = home;
    const instancePersonHome = mkdtempSync(join(tmpdir(), "omb-codex-instance-home-"));
    const dataDir = mkdtempSync(join(tmpdir(), "omb-codex-data-"));
    try {
      writeFileSync(join(instancePersonHome, "auth.json"), JSON.stringify({ tokens: { access_token: "instance-token" } }));
      writeFileSync(join(transcriptHome, "auth.json"), JSON.stringify({ tokens: { access_token: "process-token" } }));
      writeSession(SESSION, [meta(SESSION), turn(), userEvent("u1", "Hello", 1), agentEvent("a1", "Hi", 2)]);

      const source = CodexSessionProvider.resolveSource({
        entry: { driver: "codex", environment: { CODEX_HOME: instancePersonHome } },
        instanceId: "codex-custom",
        dataDir,
        env: { CODEX_HOME: transcriptHome },
        isNative: true,
      });
      expect("refusal" in source).toBe(false);
      if ("refusal" in source) return;
      expect(source.home).toBe(transcriptHome);
      expect(source.linkFromHome).toBe(instancePersonHome);

      const read = await readCodexTranscript(transcriptHome, SESSION);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      const prepared = await CodexSessionProvider.prepareNativeResume!(source, read.session);
      expect(prepared).toEqual({ ok: true, resumeCursor: SESSION });
      const authLink = join(source.targetHome!, "auth.json");
      expect(lstatSync(authLink).isSymbolicLink()).toBe(true);
      expect(realpathSync(authLink)).toBe(realpathSync(join(instancePersonHome, "auth.json")));
    } finally {
      rmSync(instancePersonHome, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in imported MCP and webSearch tool summaries and skips symlinked session roots", async () => {
    const secret = "sk-proj-secret1234567890abcdefghij";
    const redactedSession = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    writeSession(redactedSession, [
      meta(redactedSession),
      turn(),
      userEvent("u1", "Run tools", 1),
      {
        timestamp: at(2),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "mcpToolCall",
            id: "mcp-secret",
            server: "api",
            tool: "fetch",
            arguments: { command: ["curl", "-H", `Authorization: Bearer ${secret}`, "https://example.com"] },
            result: { content: [{ type: "text", text: "ok" }] },
            status: "completed",
          },
        },
      },
      {
        timestamp: at(3),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "webSearch", id: "ws-secret", query: `token ${secret}` },
        },
      },
      agentEvent("a1", "Done", 4),
    ]);

    const read = await readCodexTranscript(home, redactedSession);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const activities = read.session.messages.filter((m) => m.kind === "activity");
    expect(activities).toHaveLength(2);
    for (const activity of activities) {
      expect(activity.tool?.summary).toBeTruthy();
      expect(activity.tool?.summary).not.toContain(secret);
    }

    const linkedHome = mkdtempSync(join(tmpdir(), "omb-codex-linked-home-"));
    try {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(join(home, "sessions"), join(linkedHome, "sessions"), linkType);
      expect((await listCodexSessions(linkedHome)).sessions).toEqual([]);
    } finally {
      rmSync(linkedHome, { recursive: true, force: true });
    }
  });
});
