import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ClaudeSessionProvider, readClaudeTranscriptSync } from "./agent-sessions/providers/claude.ts";
import { countProviderSessionMessages, listProviderSessions } from "./agent-sessions/service.ts";
import { parseAgentSessionCursor, type AgentSessionListOptions } from "./agent-sessions/types.ts";

const claudeProvider = ClaudeSessionProvider;
const listClaudeSessions = (dir: string, options?: AgentSessionListOptions) =>
  listProviderSessions(claudeProvider, dir, options);
const readClaudeSession = (dir: string, id: string, options?: { taken?: ReadonlySet<string> }) =>
  readClaudeTranscriptSync(dir, id, options);
const countClaudeSessionMessages = (dir: string, ids: readonly string[]) =>
  countProviderSessionMessages(claudeProvider, dir, ids);
const parseClaudeSessionCursor = parseAgentSessionCursor;

const SESSION = "11111111-1111-4111-8111-111111111111";
let configDir: string;
let project: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "omb-claude-sessions-"));
  project = join(configDir, "projects", "-tmp-project");
  mkdirSync(project, { recursive: true });
});

afterEach(() => rmSync(configDir, { recursive: true, force: true }));

interface Row {
  uuid?: string;
  parentUuid?: string | null;
  type: string;
  cwd?: string | null;
  timestamp?: string;
  message?: unknown;
  [key: string]: unknown;
}

const user = (uuid: string, parent: string | null, text: string, extra: Record<string, unknown> = {}): Row =>
  ({ uuid, parentUuid: parent, type: "user", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: text }, ...extra });
const assistant = (uuid: string, parent: string | null, content: unknown[], extra: Record<string, unknown> = {}): Row =>
  ({ uuid, parentUuid: parent, type: "assistant", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:01.000Z", message: { role: "assistant", content }, ...extra });
const text = (value: string) => ({ type: "text", text: value });

function writeSession(id: string, rows: Row[], folder = project, name = `${id}.jsonl`): string {
  const file = join(folder, name);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return file;
}

describe("readClaudeSession", () => {
  it("keeps the active branch and drops sidechain and meta noise, and names the session after its first line", () => {
    writeSession(SESSION, [
      user("u1", null, "Plan the launch checklist"),
      assistant("a1", "u1", [{ type: "thinking", thinking: "hmm" }, text("Here is the checklist.")]),
      { uuid: "u2", parentUuid: "a1", type: "user", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", content: "tool output" }] } },
      assistant("a2", "u2", [text("Two items are left.")]),
      user("u3", "a1", "Actually, start over"),
      assistant("a3", "u3", [text("Starting over.")]),
      user("side", "a3", "a subagent's brief", { isSidechain: true }),
      user("meta", "a3", "injected context", { isMeta: true }),
      assistant("err", "a3", [text("API error text")], { isApiErrorMessage: true }),
      { type: "last-prompt", leafUuid: "a3" },
    ]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.cwd).toBe("/tmp/project");
    expect(read.session.title).toBe("Plan the launch checklist");
    expect(read.session.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Plan the launch checklist"],
      ["bot", "Here is the checklist."],
      ["user", "Actually, start over"],
      ["bot", "Starting over."],
    ]);
    expect(read.session.truncated).toBe(false);
  });

  it("imports tool calls on the active branch with their input and result", () => {
    writeSession(SESSION, [
      user("u1", null, "List the files"),
      assistant("a1", "u1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la" } }, text("Done.")]),
      { uuid: "u2", parentUuid: "a1", type: "user", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a\nb" }] } },
      assistant("a2", "u2", [text("Here they are.")]),
      { type: "last-prompt", leafUuid: "a2" },
    ]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages).toEqual([
      expect.objectContaining({ role: "user", kind: "text", text: "List the files" }),
      expect.objectContaining({ role: "bot", kind: "activity", tool: expect.objectContaining({ name: "Bash", input: expect.stringContaining("ls -la"), output: "a\nb", ok: true }) }),
      expect.objectContaining({ role: "bot", kind: "text", text: "Done." }),
      expect.objectContaining({ role: "bot", kind: "text", text: "Here they are." }),
    ]);
  });

  it("leaves a session another tool opened only to name a conversation out of the list", async () => {
    const helper = "22222222-2222-4222-8222-222222222222";
    writeSession(helper, [
      user("u1", null, "Name this chat from the user's first request.\nWrite a short, specific title of at most 48 characters.\nThis is a naming-only task."),
      assistant("a1", "u1", [text("A short title")]),
      { type: "last-prompt", leafUuid: "a1" },
    ]);
    writeSession(SESSION, [user("u2", null, "Real work"), { type: "last-prompt", leafUuid: "u2" }]);
    expect((await listClaudeSessions(configDir)).sessions.map((session) => session.id)).toEqual([SESSION]);
  });

  it("imports the content after a compaction boundary and marks the boundary", () => {
    writeSession(SESSION, [
      user("u0", null, "Old request"),
      assistant("a0", "u0", [text("Old reply")]),
      { uuid: "b1", parentUuid: null, logicalParentUuid: "a0", type: "system", subtype: "compact_boundary", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:03.000Z" },
      { uuid: "s1", parentUuid: "b1", type: "user", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:04.000Z", isCompactSummary: true, message: { role: "user", content: "Summary of the old conversation" } },
      user("u1", "s1", "New request"),
      assistant("a1", "u1", [text("New reply")]),
      { type: "last-prompt", leafUuid: "a1" },
    ]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read).toMatchObject({ ok: true });
    if (!read.ok) return;
    expect(read.session.messages).toEqual([
      expect.objectContaining({ role: "bot", kind: "compaction", importedCompaction: true }),
      expect.objectContaining({ role: "user", kind: "text", text: "New request" }),
      expect.objectContaining({ role: "bot", kind: "text", text: "New reply" }),
    ]);
  });

  it("accepts a transcript written as plain strings and falls back to file order without last-prompt", () => {
    const file = writeSession(SESSION, []);
    writeFileSync(file, [
      JSON.stringify({ type: "user", sessionId: SESSION, cwd: "/tmp/project", message: "first" }),
      JSON.stringify({ type: "assistant", sessionId: SESSION, cwd: "/tmp/project", message: "second" }),
    ].join("\n"));
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.messages.map((message) => message.text)).toEqual(["first", "second"]);
  });

  it("refuses a session whose folder is unknown, an unknown id, and a taken session", () => {
    writeSession(SESSION, [{ type: "last-prompt", leafUuid: "u1" }, user("u1", null, "hi", { cwd: undefined })]);
    expect(readClaudeSession(configDir, SESSION)).toMatchObject({ ok: false });
    expect(readClaudeSession(configDir, "22222222-2222-4222-8222-222222222222")).toMatchObject({ ok: false, error: expect.stringContaining("No Claude Code session") });
    expect(readClaudeSession(configDir, "../x")).toMatchObject({ ok: false });
    writeSession(SESSION, [user("u1", null, "hi")]);
    expect(readClaudeSession(configDir, SESSION, { taken: new Set([SESSION]) })).toMatchObject({ ok: false, error: expect.stringContaining("already open") });
  });

  it("refuses invalid JSON lines and a transcript with nothing to show", () => {
    const file = writeSession(SESSION, [user("u1", null, "hi")]);
    writeFileSync(file, "{not json}\n");
    expect(readClaudeSession(configDir, SESSION)).toMatchObject({ ok: false, error: expect.stringContaining("no messages") });
  });

  it("marks a branch longer than the import cap as truncated and keeps the newest lines", () => {
    const rows: Row[] = [];
    let parent: string | null = null;
    for (let index = 0; index < 1005; index += 1) {
      const uuid = `u${index}`;
      rows.push(user(uuid, parent, `line ${index}`));
      parent = uuid;
    }
    rows.push({ type: "last-prompt", leafUuid: parent! });
    writeSession(SESSION, rows);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.truncated).toBe(true);
    expect(read.ok && read.session.messages.length).toBe(1000);
    expect(read.ok && read.session.messages[0]!.text).toBe("line 5");
  });

  it("never starts the branch on a trailing metadata row", () => {
    writeSession(SESSION, [
      user("u1", null, "One"),
      assistant("a1", "u1", [text("Two")]),
      { type: "custom-title", customTitle: "Renamed", uuid: "c1", parentUuid: "" },
    ]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.messages.map((message) => message.text)).toEqual(["One", "Two"]);
  });

  it("falls back to a branch with text when the checkpoint names an empty chain", () => {
    writeSession(SESSION, [
      user("u1", null, "One"),
      assistant("a1", "u1", [text("Two")]),
      { type: "system", subtype: "compact_boundary", uuid: "s1", parentUuid: null },
      { type: "system", subtype: "turn_duration", uuid: "s2", parentUuid: "s1" },
      { type: "last-prompt", leafUuid: "s2" },
    ]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.messages.map((message) => message.text)).toEqual(["One", "Two"]);
  });

  it("treats an explicit empty checkpoint as cleared, and honours cutUuid after a rewind", () => {
    writeSession(SESSION, [user("u1", null, "One"), assistant("a1", "u1", [text("Two")]), { type: "last-prompt", leafUuid: null, explicit: true }]);
    expect(readClaudeSession(configDir, SESSION)).toMatchObject({ ok: false, reason: "empty" });
    writeSession(SESSION, [
      user("u1", null, "One"),
      assistant("a1", "u1", [text("Two")]),
      user("u2", "a1", "Three"),
      assistant("a2", "u2", [text("Four")]),
      { type: "last-prompt", leafUuid: "a2", rewound: true, cutUuid: "a1" },
    ]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.messages.map((message) => message.text)).toEqual(["One", "Two"]);
  });

  it("follows the CLI's title order, including a late rename, agent-name fallback, and sidecar invalidation", async () => {
    writeSession(SESSION, [
      user("u1", null, "<command-name>/rename</command-name>"),
      assistant("a1", "u1", [text("ok")]),
      { type: "agent-name", agentName: "Agent title", uuid: "n1" },
      user("u2", "a1", "A real first prompt"),
      { type: "custom-title", customTitle: "Custom title", uuid: "c1" },
    ]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.title).toBe("Custom title");
    expect((await listClaudeSessions(configDir)).sessions[0]!.title).toBe("Custom title");

    const agentOnly = "22222222-2222-4222-8222-222222222222";
    writeSession(agentOnly, [
      user("u1", null, "<command-name>/status</command-name>"),
      assistant("a1", "u1", [text("All good")]),
      { type: "agent-name", agentName: "Agent fallback", uuid: "n1" },
    ]);
    expect((await listClaudeSessions(configDir)).sessions.find((session) => session.id === agentOnly)?.title).toBe("Agent fallback");
    const agentOnlyRead = readClaudeSession(configDir, agentOnly);
    expect(agentOnlyRead.ok && agentOnlyRead.session.title).toBe("Agent fallback");

    const other = "33333333-3333-4333-8333-333333333333";
    writeSession(other, [user("u1", null, "First words")]);
    mkdirSync(join(project, other), { recursive: true });
    const sidecarPath = join(project, other, "custom-title.json");
    writeFileSync(sidecarPath, JSON.stringify({ customTitle: "Sidecar title" }));
    expect((await listClaudeSessions(configDir)).sessions.find((session) => session.id === other)?.title).toBe("Sidecar title");
    const sidecar = readClaudeSession(configDir, other);
    expect(sidecar.ok && sidecar.session.title).toBe("Sidecar title");

    writeFileSync(sidecarPath, JSON.stringify({ customTitle: "Renamed sidecar title" }));
    utimesSync(sidecarPath, new Date("2026-11-05T00:00:00Z"), new Date("2026-11-05T00:00:00Z"));
    expect((await listClaudeSessions(configDir)).sessions.find((session) => session.id === other)?.title).toBe("Renamed sidecar title");
  });

  it("reads a rename written after the head window from the tail", async () => {
    writeSession(SESSION, [
      user("u1", null, "Start"),
      assistant("a1", "u1", [text("x".repeat(300 * 1024))]),
      { type: "ai-title", aiTitle: "Late title", uuid: "t1" },
    ]);
    expect((await listClaudeSessions(configDir)).sessions[0]!.title).toBe("Late title");
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.title).toBe("Late title");
  });

  it("shows the last reply and model, says when the folder is gone, and counts messages", async () => {
    const workspace = join(configDir, "workspace");
    mkdirSync(workspace);
    writeSession(SESSION, [
      user("u1", null, "First question", { cwd: workspace }),
      assistant("a1", "u1", [text("First answer")], { cwd: workspace }),
      { uuid: "u2", parentUuid: "a1", type: "user", cwd: workspace, timestamp: "2026-11-01T10:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", content: "tool output" }] } },
      assistant("a2", "u2", [], { cwd: workspace, message: { role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "The last reply   words." }] } }),
      { type: "last-prompt", leafUuid: "a2" },
    ]);
    const listed = (await listClaudeSessions(configDir)).sessions.find((session) => session.id === SESSION)!;
    expect(listed).toMatchObject({ preview: "The last reply words.", previewRole: "bot", model: "claude-sonnet-5-5", folderName: "workspace", folderMissing: false });
    expect(await countClaudeSessionMessages(configDir, [SESSION])).toEqual({ [SESSION]: 3 });
    const gone = "77777777-7777-4777-8777-777777777777";
    writeSession(gone, [user("u1", null, "One", { cwd: join(configDir, "deleted"), timestamp: "2026-11-01T10:00:05.000Z" })]);
    expect((await listClaudeSessions(configDir)).sessions.find((session) => session.id === gone)?.folderMissing).toBe(true);
    expect(await countClaudeSessionMessages(configDir, ["88888888-8888-4888-8888-888888888888"])).toEqual({ "88888888-8888-4888-8888-888888888888": null });
  });

  it("continues a session in its relocated folder, and keeps the recorded one when that is gone", () => {
    const moved = join(configDir, "moved");
    mkdirSync(moved);
    writeSession(SESSION, [user("u1", null, "One"), { type: "relocated", sessionId: SESSION, relocatedCwd: moved }]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.cwd).toBe(moved);
    writeSession(SESSION, [user("u1", null, "One"), { type: "relocated", sessionId: SESSION, relocatedCwd: join(configDir, "gone") }]);
    const fallback = readClaudeSession(configDir, SESSION);
    expect(fallback.ok && fallback.session.cwd).toBe("/tmp/project");
  });
  it("filters harness-injected user turns, parent_tool_use_id rows, pairs meta tool_results, decodes queued prompts, and preserves interleaved block order", async () => {
    const emptyHarness = "22222222-2222-4222-8222-222222222222";
    writeSession(emptyHarness, [
      user("h1", null, "<system-reminder>Internal</system-reminder>"),
      user("h2", "h1", "<local-command-caveat>Caveat</local-command-caveat>"),
      user("h3", "h2", "[Request interrupted by user]"),
    ]);
    expect(readClaudeSession(configDir, emptyHarness)).toMatchObject({ ok: false, reason: "empty" });

    writeSession(SESSION, [
      user("u0", null, "<system-reminder>Injected prelude</system-reminder>"),
      user("u1", "u0", "Investigate the failure"),
      assistant("a1", "u1", [
        text("Checking first."),
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "git status" } },
        text("Waiting on status."),
      ]),
      user("sub1", "a1", "Subagent nested prompt", { parent_tool_use_id: "t1" }),
      assistant("sub2", "sub1", [text("Subagent nested reply")], { parent_tool_use_id: "t1" }),
      { uuid: "m1", parentUuid: "a1", type: "user", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:02.000Z", isMeta: true, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "clean tree" }] } },
      { uuid: "q1", parentUuid: "m1", type: "attachment", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:03.000Z", attachment: { type: "queued_command", commandMode: "prompt", prompt: "Also run lint" } },
      assistant("a2", "q1", [text("Lint is green.")]),
      { type: "last-prompt", leafUuid: "a2" },
    ]);

    expect((await listClaudeSessions(configDir)).sessions.map((session) => session.id)).toEqual([SESSION]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.session.messages.map((message) => (
      message.kind === "activity" ? ["activity", message.tool?.name, message.tool?.output, message.tool?.ok] : [message.role, message.text]
    ))).toEqual([
      ["user", "Investigate the failure"],
      ["bot", "Checking first."],
      ["activity", "Bash", "clean tree", true],
      ["bot", "Waiting on status."],
      ["user", "Also run lint"],
      ["bot", "Lint is green."],
    ]);
  });

  it("keeps multi-turn sessions starting with a title-like prompt, handles oversized lines, and keeps newest UUID-less messages", async () => {
    const multiTurn = "22222222-2222-4222-8222-222222222222";
    writeSession(multiTurn, [
      user("u1", null, "Name this chat from the user's first request.\nReply with only a short title."),
      assistant("a1", "u1", [text("Release prep")]),
      user("u2", "a1", "Now help me draft the release notes."),
      assistant("a2", "u2", [text("Here are the release notes.")]),
      { type: "last-prompt", leafUuid: "a2" },
    ]);
    const bigLine = "33333333-3333-4333-8333-333333333333";
    writeSession(bigLine, [
      user("u1", null, `Start ${"A".repeat(300 * 1024)}`),
      assistant("a1", "u1", [text("Handled giant prompt.")]),
      { type: "last-prompt", leafUuid: "a1" },
    ]);

    const listedIds = (await listClaudeSessions(configDir)).sessions.map((session) => session.id);
    expect(listedIds).toContain(multiTurn);
    expect(listedIds).toContain(bigLine);

    const fileOrder = "44444444-4444-4444-8444-444444444444";
    const rows = Array.from({ length: 1005 }, (_, index) => ({
      type: "user", cwd: "/tmp/project", timestamp: "2026-11-01T10:00:00.000Z",
      message: { role: "user", content: `flat ${index}` },
    }));
    writeSession(fileOrder, rows);
    const read = readClaudeSession(configDir, fileOrder);
    expect(read.ok && read.session.truncated).toBe(true);
    expect(read.ok && read.session.messages.length).toBe(1000);
    expect(read.ok && read.session.messages[0]!.text).toBe("flat 5");
    expect(read.ok && read.session.messages.at(-1)!.text).toBe("flat 1004");
  });
});

describe("listClaudeSessions", () => {
  const other = "33333333-3333-4333-8333-333333333333";

  it("lists newest first, skips links and names that are not session ids, and honours taken and the limit", async () => {
    const older = writeSession(SESSION, [user("u1", null, "older")]);
    const newer = writeSession(other, [user("u2", null, "newer"), { type: "last-prompt", leafUuid: "u2" }], project, "33333333-3333-4333-8333-333333333333.jsonl");
    utimesSync(older, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
    utimesSync(newer, new Date("2026-11-02T00:00:00Z"), new Date("2026-11-02T00:00:00Z"));
    writeSession("notes", [user("u3", null, "not a session")], project, "notes.jsonl");
    symlinkSync(older, join(project, "44444444-4444-4444-8444-444444444444.jsonl"));

    const list = await listClaudeSessions(configDir);
    expect(list.sessions.map((session) => session.id)).toEqual([other, SESSION]);
    expect(list.sessions[0]).toMatchObject({ title: "newer", cwd: "/tmp/project" });
    expect(list.sessions[0]).toMatchObject({
      preview: "newer", previewRole: "user", model: null,
      folderName: "project", projectKey: project, projectSessions: 2,
    });
    expect(list.more).toBe(false);
    expect(list.nextCursor).toBeNull();
    expect(list.total).toBe(2);
    expect((await listClaudeSessions(configDir, { taken: new Set([other]) })).sessions.map((session) => session.id)).toEqual([SESSION]);
    expect(await listClaudeSessions(configDir, { limit: 1 })).toMatchObject({ sessions: [{ id: other }], more: true, total: 2 });
  });

  it("pages through every session, newest first, and searches by title, folder and id", async () => {
    const third = "44444444-4444-4444-8444-444444444444";
    const files = [
      writeSession(SESSION, [user("u1", null, "Alpha")]),
      writeSession(other, [user("u2", null, "Bravo", { cwd: "/tmp/elsewhere" })]),
      writeSession(third, [user("u3", null, "Charlie")]),
    ];
    const times = ["2026-11-03T00:00:00Z", "2026-11-02T00:00:00Z", "2026-11-01T00:00:00Z"];
    files.forEach((file, index) => utimesSync(file, new Date(times[index]!), new Date(times[index]!)));

    const first = await listClaudeSessions(configDir, { limit: 2 });
    expect(first.sessions.map((session) => session.title)).toEqual(["Alpha", "Bravo"]);
    expect(first.more).toBe(true);
    expect(first.total).toBe(3);
    const next = await listClaudeSessions(configDir, { limit: 2, cursor: parseClaudeSessionCursor(first.nextCursor!)! });
    expect(next.sessions.map((session) => session.title)).toEqual(["Charlie"]);
    expect(next).toMatchObject({ more: false, nextCursor: null, total: 3 });
    expect((await listClaudeSessions(configDir, { query: "bravo" })).sessions.map((session) => session.id)).toEqual([other]);
    expect((await listClaudeSessions(configDir, { query: "elsewhere" })).sessions.map((session) => session.id)).toEqual([other]);
    expect((await listClaudeSessions(configDir, { query: other.slice(0, 8) })).sessions.map((session) => session.id)).toEqual([other]);
  });

  it("searches the last reply and model, not only the title and folder", async () => {
    writeSession(SESSION, [
      user("u1", null, "Alpha"),
      assistant("a1", "u1", [], { message: { role: "assistant", model: "claude-sonnet-5-5", content: [text("Zebra crossing")] } }),
      { type: "last-prompt", leafUuid: "a1" },
    ]);
    expect((await listClaudeSessions(configDir, { query: "zebra" })).sessions.map((session) => session.id)).toEqual([SESSION]);
    expect((await listClaudeSessions(configDir, { query: "sonnet" })).sessions.map((session) => session.id)).toEqual([SESSION]);
  });

  it("sorts by when each session started and pages on that key", async () => {
    const files = [
      writeSession(SESSION, [user("u1", null, "Alpha", { timestamp: "2026-11-01T10:00:00.000Z" })]),
      writeSession(other, [user("u2", null, "Bravo", { timestamp: "2026-11-03T10:00:00.000Z" })]),
      writeSession("44444444-4444-4444-8444-444444444444", [user("u3", null, "Charlie", { timestamp: "2026-11-02T10:00:00.000Z" })]),
    ];
    const updated = ["2026-11-05T00:00:00Z", "2026-11-03T00:00:00Z", "2026-11-04T00:00:00Z"];
    files.forEach((file, index) => utimesSync(file, new Date(updated[index]!), new Date(updated[index]!)));

    expect((await listClaudeSessions(configDir)).sessions.map((session) => session.title)).toEqual(["Alpha", "Charlie", "Bravo"]);
    const created = await listClaudeSessions(configDir, { sort: "created" });
    expect(created.sessions.map((session) => session.title)).toEqual(["Bravo", "Charlie", "Alpha"]);
    expect(created.sessions.map((session) => session.createdAt)).toEqual([
      Date.parse("2026-11-03T10:00:00.000Z"),
      Date.parse("2026-11-02T10:00:00.000Z"),
      Date.parse("2026-11-01T10:00:00.000Z"),
    ]);

    const first = await listClaudeSessions(configDir, { sort: "created", limit: 1 });
    expect(first.sessions.map((session) => session.title)).toEqual(["Bravo"]);
    expect(first.more).toBe(true);
    const next = await listClaudeSessions(configDir, { sort: "created", limit: 1, cursor: parseClaudeSessionCursor(first.nextCursor!)! });
    expect(next.sessions.map((session) => session.title)).toEqual(["Charlie"]);
    expect(next.total).toBe(3);
  });

  it("lists one row per id from its newest copy, and leaves out empty and metadata-only files", async () => {
    const older = writeSession(SESSION, [user("u1", null, "Old copy")]);
    const second = join(configDir, "projects", "-other");
    mkdirSync(second);
    const newer = writeSession(SESSION, [user("u2", null, "New copy")], second);
    utimesSync(older, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
    utimesSync(newer, new Date("2026-11-02T00:00:00Z"), new Date("2026-11-02T00:00:00Z"));
    const zero = "55555555-5555-4555-8555-555555555555";
    const meta = "66666666-6666-4666-8666-666666666666";
    writeFileSync(join(project, `${zero}.jsonl`), "");
    writeSession(meta, [{ type: "custom-title", customTitle: "Only a name" }]);
    const list = await listClaudeSessions(configDir);
    expect(list.sessions.map((session) => [session.id, session.title])).toEqual([[SESSION, "New copy"]]);
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.title).toBe("New copy");
    expect(readClaudeSession(configDir, zero)).toMatchObject({ ok: false, reason: "not-found" });
    expect(readClaudeSession(configDir, meta)).toMatchObject({ ok: false, reason: "empty" });
  });

  it("reads sessions from every project folder and tolerates a missing projects directory", async () => {
    const second = join(configDir, "projects", "-tmp-other");
    mkdirSync(second);
    writeSession(other, [user("u1", null, "elsewhere", { cwd: "/tmp/other" })], second, `${other}.jsonl`);
    expect((await listClaudeSessions(configDir)).sessions.map((session) => [session.id, session.cwd])).toEqual([[other, "/tmp/other"]]);
    expect((await listClaudeSessions(join(configDir, "missing"))).sessions).toEqual([]);
  });

  it("hides synthetic no-response repair rows and never adopts <synthetic> as the session model", async () => {
    writeSession(SESSION, [
      user("u1", null, "Build the release"),
      assistant("a1", "u1", [], { message: { role: "assistant", model: "claude-sonnet-5-5", content: [text("Release ready.")] } }),
      assistant("a2", "a1", [], { message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 }, content: [text("No response requested.")] } }),
      assistant("a3", "a2", [], { is_api_error_message: true, message: { role: "assistant", model: "claude-sonnet-5-5", content: [text("API failed")] } }),
      { type: "last-prompt", leafUuid: "a3" },
    ]);
    const listed = (await listClaudeSessions(configDir)).sessions.find((session) => session.id === SESSION)!;
    expect(listed).toMatchObject({ preview: "Release ready.", previewRole: "bot", model: "claude-sonnet-5-5" });
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.model).toBe("claude-sonnet-5-5");
    expect(read.ok && read.session.messages.map((message) => message.text)).toEqual(["Build the release", "Release ready."]);
  });

  it("skips expanded harness-injected turns when naming a session and matches NFD folder names with NFC queries", async () => {
    const nfdFolder = "/tmp/cafe\u0301-project";
    writeSession(SESSION, [
      user("u0", null, "<system-reminder>Internal reminder</system-reminder>", { cwd: nfdFolder }),
      user("u1", "u0", "[Request interrupted by user]", { cwd: nfdFolder }),
      user("u2", "u1", "Ship the real feature", { cwd: nfdFolder }),
      assistant("a1", "u2", [text("On it.")], { cwd: nfdFolder }),
      { type: "last-prompt", leafUuid: "a1" },
    ]);
    const matched = (await listClaudeSessions(configDir, { query: "caf\u00e9" })).sessions;
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({ id: SESSION, title: "Ship the real feature" });
  });

  it("matches the project bucket after /cd relocation, falls back to head preview on metadata-heavy tails, and counts active post-compaction messages", async () => {
    const movedBucket = join(configDir, "projects", "-repo-app");
    mkdirSync(movedBucket, { recursive: true });
    writeSession(SESSION, [
      user("u0", null, "Old before compaction", { cwd: "/old/start", timestamp: 9e18 }),
      { uuid: "b1", parentUuid: null, type: "system", subtype: "compact_boundary", cwd: "/repo/app", timestamp: "2026-11-01T10:00:00.000Z" },
      user("u1", "b1", "Work inside repo/app", { cwd: "/repo/app", timestamp: "2026-11-01T10:00:01.000Z" }),
      assistant("a1", "u1", [], { cwd: "/repo/app", message: { role: "assistant", model: "claude-opus-4-6", content: [text("Important head answer.")] } }),
      user("u2", "a1", "Later shell cd", { cwd: "/repo-app", timestamp: "2026-11-01T10:00:02.000Z" }),
      { uuid: "u3", parentUuid: "u2", type: "user", cwd: "/repo-app", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "z".repeat(300 * 1024) }] } },
      { type: "last-prompt", leafUuid: "u3" },
    ], movedBucket);
    const listed = (await listClaudeSessions(configDir)).sessions.find((session) => session.id === SESSION)!;
    expect(listed.cwd).toBe("/repo/app");
    expect(listed.preview).toBe("Important head answer.");
    expect(listed.model).toBe("claude-opus-4-6");
    expect(await countClaudeSessionMessages(configDir, [SESSION])).toEqual({ [SESSION]: 3 });
    const read = readClaudeSession(configDir, SESSION);
    expect(read.ok && read.session.cwd).toBe("/repo/app");
  });

  it("skips a symlinked projects root directory", async () => {
    writeSession(SESSION, [
      user("u1", null, "Inside real projects"),
      assistant("a1", "u1", [text("Reply")]),
      { type: "last-prompt", leafUuid: "a1" },
    ]);
    const linkedConfig = mkdtempSync(join(tmpdir(), "omb-claude-linked-"));
    try {
      symlinkSync(join(configDir, "projects"), join(linkedConfig, "projects"), process.platform === "win32" ? "junction" : "dir");
      expect((await listClaudeSessions(linkedConfig)).sessions).toEqual([]);
    } finally {
      rmSync(linkedConfig, { recursive: true, force: true });
    }
  });
});
