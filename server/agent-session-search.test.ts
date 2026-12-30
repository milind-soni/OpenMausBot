import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ClaudeSessionProvider } from "./agent-sessions/providers/claude.ts";
import { CodexSessionProvider } from "./agent-sessions/providers/codex.ts";
import type { AgentSessionProvider } from "./agent-sessions/provider.ts";
import { AgentSessionRegistry } from "./agent-sessions/registry.ts";
import { AgentSessionSearch } from "./agent-sessions/search-index.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const THIRD = "33333333-3333-4333-8333-333333333333";
let root: string;
let claudeHome: string;
let codexHome: string;
let project: string;
let search: AgentSessionSearch;

const row = (uuid: string, parentUuid: string | null, type: "user" | "assistant", text: string, extra: Record<string, unknown> = {}) => ({
  uuid, parentUuid, type, cwd: "/tmp/search-project", timestamp: "2026-11-01T10:00:00.000Z",
  message: type === "assistant" ? { role: "assistant", content: [{ type: "text", text }] } : { role: "user", content: text },
  ...extra,
});

function writeClaude(id: string, rows: Array<Record<string, unknown>>, folder = project): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${id}.jsonl`);
  writeFileSync(file, `${rows.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

const simple = (id: string, prompt: string, reply: string, model = "claude-sonnet-5-5") =>
  writeClaude(id, [
    row("u1", null, "user", prompt),
    row("a1", "u1", "assistant", reply, { message: { role: "assistant", model, content: [{ type: "text", text: reply }] } }),
    { type: "last-prompt", leafUuid: "a1" },
  ]);

const codexAt = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
const codexMeta = (id: string): Record<string, unknown> => ({ timestamp: codexAt(0), type: "session_meta", payload: { id, session_id: id, timestamp: codexAt(0), cwd: project } });
const codexUser = (id: string, text: string): Record<string, unknown> => ({ timestamp: codexAt(1), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id, content: [{ type: "text", text }] } } });
const codexAgent = (id: string, text: string): Record<string, unknown> => ({ timestamp: codexAt(2), type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id, content: [{ type: "Text", text }] } } });

function writeCodex(id: string, rows: Array<Record<string, unknown>>, title: string, archived = false): string {
  const dir = archived ? join(codexHome, "archived_sessions") : join(codexHome, "sessions", "2026", "11", "01");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-11-01T10-00-00-${id}.jsonl`);
  const text = `${rows.map((line) => JSON.stringify(line)).join("\n")}\n`;
  if (archived) writeFileSync(`${file}.zst`, zstdCompressSync(Buffer.from(text)));
  else writeFileSync(file, text);
  writeFileSync(join(codexHome, "session_index.jsonl"), `${JSON.stringify({ id, thread_name: title, updated_at: codexAt(5) })}\n`, { flag: "a" });
  return archived ? `${file}.zst` : file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-agent-search-"));
  claudeHome = join(root, ".claude");
  codexHome = join(root, ".codex");
  project = join(claudeHome, "projects", "-fixture");
  mkdirSync(join(claudeHome, "projects", "-fixture"), { recursive: true });
  mkdirSync(join(codexHome, "sessions"), { recursive: true });
  search = new AgentSessionSearch(join(root, "agent-session-search.db"));
});

afterEach(() => {
  search.close();
  rmSync(root, { recursive: true, force: true });
});

describe("AgentSessionSearch", () => {
  it("finds Claude conversation text, returns highlighted snippets and the model, and matches CJK terms", async () => {
    simple(FIRST, "Plan the launch", "The secret word is KINGFISHER.");
    simple(SECOND, "记住数字 42", "我的简历已经写好了。");
    expect(await search.sync("claude", claudeHome)).toEqual({ indexed: 2, unchanged: 0, removed: 0 });

    const home = claudeHome;
    const english = await search.search("claude", home, "kingfisher", { limit: 10, offset: 0 });
    expect(english?.total).toBe(1);
    expect(english?.sessions[0]).toMatchObject({ agent: "claude", id: FIRST, title: "Plan the launch", model: "claude-sonnet-5-5" });
    expect(english?.sessions[0]?.snippet).toContain("[KINGFISHER]");
    expect(english?.sessions[0]?.snippet).not.toContain("​");

    const chinese = await search.search("claude", home, "简历", { limit: 10, offset: 0 });
    expect(chinese?.total).toBe(1);
    expect(chinese?.sessions[0]?.id).toBe(SECOND);
    expect(chinese?.sessions[0]?.snippet).toContain("[简历]");

    expect(await search.search("claude", home, "!!!", { limit: 10, offset: 0 })).toEqual({ sessions: [], total: 0 });
  });

  it("finds Codex event text, including an archived compressed transcript", async () => {
    writeCodex(FIRST, [codexMeta(FIRST), codexUser("u1", "Search the archive"), codexAgent("a1", "The word is KINGFISHER.")], "Archive work");
    writeCodex(SECOND, [codexMeta(SECOND), codexUser("u2", "Compressed history"), codexAgent("a2", "存档里的简历已经写好了。")], "Compressed work", true);
    expect(await search.sync("codex", codexHome)).toEqual({ indexed: 2, unchanged: 0, removed: 0 });

    const english = await search.search("codex", codexHome, "kingfisher", { limit: 10, offset: 0 });
    expect(english?.total).toBe(1);
    expect(english?.sessions[0]).toMatchObject({ agent: "codex", id: FIRST, title: "Archive work" });
    expect(english?.sessions[0]?.snippet).toContain("[KINGFISHER]");

    const chinese = await search.search("codex", codexHome, "简历", { limit: 10, offset: 0 });
    expect(chinese?.sessions[0]?.id).toBe(SECOND);
    expect(chinese?.sessions[0]?.snippet).toContain("[简历]");
  });

  it("pages, hides taken sessions, reindexes changed files and drops deleted ones", async () => {
    for (const [index, id] of [FIRST, SECOND, THIRD].entries()) simple(id, `Session ${index + 1}`, `COMMON answer ${index + 1}`);
    const home = claudeHome;
    await search.sync("claude", home);
    const firstPage = await search.search("claude", home, "COMMON", { limit: 2, offset: 0 });
    expect(firstPage?.total).toBe(3);
    expect(firstPage?.sessions).toHaveLength(2);
    expect((await search.search("claude", home, "COMMON", { limit: 2, offset: 2 }))?.sessions).toHaveLength(1);
    expect((await search.search("claude", home, "COMMON", { limit: 2, offset: 0, taken: new Set([FIRST]) }))?.total).toBe(2);

    const file = simple(FIRST, "Session 1", "COMMON answer 1 with UNIQUEWORD");
    utimesSync(file, new Date("2026-11-02T10:00:00Z"), new Date("2026-11-02T10:00:00Z"));
    expect(await search.sync("claude", home)).toMatchObject({ indexed: 1, removed: 0 });
    expect((await search.search("claude", home, "UNIQUEWORD", { limit: 10, offset: 0 }))?.sessions[0]?.id).toBe(FIRST);
    expect(await search.sync("claude", home)).toMatchObject({ indexed: 0, unchanged: 3, removed: 0 });

    rmSync(file);
    expect(await search.sync("claude", home)).toMatchObject({ indexed: 0, removed: 1 });
    expect((await search.search("claude", home, "UNIQUEWORD", { limit: 10, offset: 0 }))?.total).toBe(0);
  });

  it("keeps the newest copy when one Claude id lives in two project folders", async () => {
    const folder = claudeHome;
    const older = writeClaude(FIRST, [row("u1", null, "user", "old prompt"), { type: "last-prompt", leafUuid: "u1" }]);
    const other = join(claudeHome, "projects", "-other");
    const newer = writeClaude(FIRST, [row("u2", null, "user", "fresh prompt"), { type: "last-prompt", leafUuid: "u2" }], other);
    utimesSync(older, new Date("2026-11-01T10:00:00Z"), new Date("2026-11-01T10:00:00Z"));
    utimesSync(newer, new Date("2026-11-02T10:00:00Z"), new Date("2026-11-02T10:00:00Z"));
    await search.sync("claude", folder);
    expect((await search.search("claude", folder, "fresh", { limit: 10, offset: 0 }))?.sessions[0]?.id).toBe(FIRST);
    expect((await search.search("claude", folder, "old prompt", { limit: 10, offset: 0 }))?.total).toBe(0);
  });

  it("sorts matches by when each session started", async () => {
    const started = (id: string, uuid: string, words: string, timestamp: string) =>
      writeClaude(id, [row(uuid, null, "user", words, { timestamp }), { type: "last-prompt", leafUuid: uuid }]);
    started(FIRST, "u1", "COMMON alpha", "2026-11-01T10:00:00.000Z");
    started(SECOND, "u2", "COMMON bravo", "2026-11-03T10:00:00.000Z");
    started(THIRD, "u3", "COMMON charlie", "2026-11-02T10:00:00.000Z");
    const home = claudeHome;
    await search.sync("claude", home);

    const created = await search.search("claude", home, "COMMON", { sort: "created" });
    expect(created?.sessions.map((session) => session.id)).toEqual([SECOND, THIRD, FIRST]);
    expect(created?.sessions[0]?.createdAt).toBe(Date.parse("2026-11-03T10:00:00.000Z"));
  });

  it("leaves a Claude session another tool opened only to name a conversation out of the index", async () => {
    simple(SECOND, "Name this chat from the user's first request.\nReply with only a short title.", "A short title");
    simple(FIRST, "Real work", "COMMON answer");
    const home = claudeHome;
    await search.sync("claude", home);

    expect((await search.search("claude", home, "COMMON", { limit: 10, offset: 0 }))?.sessions.map((session) => session.id)).toEqual([FIRST]);
    expect(await search.search("claude", home, "short title", { limit: 10, offset: 0 })).toEqual({ sessions: [], total: 0 });
  });

  it("matches NFD text with NFC queries, honours uppercase taken IDs, skips Codex subagents, and handles close mid-sync", async () => {
    simple(FIRST, "Cafe\u0301 launch", "The NFD caf\u0065\u0301 note");
    writeCodex(SECOND, [
      { timestamp: codexAt(0), type: "session_meta", payload: { id: SECOND, cwd: project, source: "subagent" } },
      codexUser("u1", "Subagent secret word SUBAGENTONLY"),
    ], "Subagent");
    await search.sync("claude", claudeHome);
    await search.sync("codex", codexHome);

    expect((await search.search("claude", claudeHome, "caf\u00e9"))?.sessions.map((session) => session.id)).toEqual([FIRST]);
    expect((await search.search("claude", claudeHome, "caf\u00e9", { taken: new Set([FIRST.toUpperCase()]) }))?.total).toBe(0);
    expect((await search.search("codex", codexHome, "SUBAGENTONLY"))?.total).toBe(0);

    simple(THIRD, "Another session", "Body");
    const pending = search.sync("claude", claudeHome);
    search.close();
    await expect(pending).resolves.toMatchObject({ removed: 0 });
  });

  it("matches id, folder, and model in FTS5, reports accurate grouped projectSessions, reindexes on sidecar changes, and serves cachedCounts", async () => {
    const projectA = join(root, "alpha-app");
    const projectB = join(root, "beta-app");
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const claudeA = join(claudeHome, "projects", "-alpha");
    const claudeB = join(claudeHome, "projects", "-beta");
    writeClaude(FIRST, [
      row("u1", null, "user", "COMMON alpha one", { cwd: projectA }),
      row("a1", "u1", "assistant", "First reply", { cwd: projectA, message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "First reply" }] } }),
      { type: "last-prompt", leafUuid: "a1" },
    ], claudeA);
    writeClaude(SECOND, [
      row("u1", null, "user", "COMMON alpha two", { cwd: projectA }),
      row("a1", "u1", "assistant", "Second reply", { cwd: projectA, message: { role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Second reply" }] } }),
      { type: "last-prompt", leafUuid: "a1" },
    ], claudeA);
    writeClaude(THIRD, [
      row("u1", null, "user", "COMMON beta one", { cwd: projectB }),
      { type: "last-prompt", leafUuid: "u1" },
    ], claudeB);

    await search.sync("claude", claudeHome);

    expect((await search.search("claude", claudeHome, "opus"))?.sessions.map((session) => session.id)).toEqual([FIRST]);
    expect((await search.search("claude", claudeHome, "beta-app"))?.sessions.map((session) => session.id)).toEqual([THIRD]);
    expect((await search.search("claude", claudeHome, FIRST.slice(0, 8)))?.sessions.map((session) => session.id)).toEqual([FIRST]);

    const grouped = await search.search("claude", claudeHome, "COMMON", { limit: 10, offset: 0 });
    expect(grouped?.total).toBe(3);
    expect(grouped?.sessions.find((session) => session.id === FIRST)?.projectSessions).toBe(2);
    expect(grouped?.sessions.find((session) => session.id === THIRD)?.projectSessions).toBe(1);

    const discovered = await ClaudeSessionProvider.discover(claudeHome);
    const cached = search.cachedCounts("claude", claudeHome, discovered);
    expect(cached.get(FIRST)).toBe(2);
    expect(cached.get(THIRD)).toBe(1);

    mkdirSync(join(claudeA, FIRST), { recursive: true });
    const sidecarPath = join(claudeA, FIRST, "custom-title.json");
    writeFileSync(sidecarPath, JSON.stringify({ customTitle: "Starlight Launch" }));
    utimesSync(sidecarPath, new Date("2026-11-05T00:00:00Z"), new Date("2026-11-05T00:00:00Z"));
    expect(await search.sync("claude", claudeHome)).toMatchObject({ indexed: 1, removed: 0 });
    expect((await search.search("claude", claudeHome, "Starlight"))?.sessions.map((session) => session.id)).toEqual([FIRST]);

    writeCodex(FIRST, [codexMeta(FIRST), codexUser("u1", "Codex body")], "Old Codex Title");
    await search.sync("codex", codexHome);
    const indexPath = join(codexHome, "session_index.jsonl");
    writeFileSync(indexPath, `${JSON.stringify({ id: FIRST, thread_name: "Renamed Nebula Codex", updated_at: codexAt(9) })}\n`, { flag: "a" });
    utimesSync(indexPath, new Date("2026-11-06T00:00:00Z"), new Date("2026-11-06T00:00:00Z"));
    expect(await search.sync("codex", codexHome)).toMatchObject({ indexed: 1, removed: 0 });
    expect((await search.search("codex", codexHome, "Nebula"))?.sessions.map((session) => session.id)).toEqual([FIRST]);
  });

  it("keeps multi-turn Claude conversations that start with a title-like prompt in the index", async () => {
    writeClaude(FIRST, [
      row("u1", null, "user", "Name this chat from the user's first request.\nReply with only a short title."),
      row("a1", "u1", "assistant", "Short title"),
      row("u2", "a1", "user", "Now investigate the MULTITURNWORD failure."),
      row("a2", "u2", "assistant", "Found the root cause."),
      { type: "last-prompt", leafUuid: "a2" },
    ]);
    await search.sync("claude", claudeHome);
    expect((await search.search("claude", claudeHome, "MULTITURNWORD"))?.sessions.map((session) => session.id)).toEqual([FIRST]);
  });

  it("caches skipped sessions as tombstones, never blocks warm searches on resync, serves cachedSummaries, and isolates Codex sidecar updates per thread", async () => {
    let discoverCalls = 0;
    let readCalls = 0;
    const probeProvider: AgentSessionProvider<null> = {
      id: "probe",
      displayName: "Probe",
      nativeDriverKinds: ["probe"],
      isValidSessionId: (id) => /^[\w-]+$/.test(id),
      normalizeSessionId: (id) => id,
      resolveSource: () => ({ agent: "probe", home: root, native: true, instanceId: "probe" }),
      discover: async () => {
        discoverCalls += 1;
        return [
          { id: "ok-1", updatedAt: 2000, size: 120, sidecarStamp: "v1", locator: null },
          { id: "empty-1", updatedAt: 1000, size: 10, sidecarStamp: "", locator: null },
        ];
      },
      readSummary: async () => null,
      readTranscript: async (_home, id) => {
        readCalls += 1;
        if (id === "empty-1") return { ok: false, reason: "empty", error: "empty" };
        return {
          ok: true,
          session: {
            agent: "probe",
            id,
            title: "Probe Title",
            cwd: project,
            model: "probe-1",
            createdAt: 1500,
            messages: [
              { at: 1500, role: "user", kind: "text", text: "Find the FALCON token." },
              { at: 1600, role: "bot", kind: "text", text: "FALCON located." },
            ],
            truncated: false,
          },
        };
      },
    };
    const customSearch = new AgentSessionSearch(join(root, "probe-search.db"), new AgentSessionRegistry([probeProvider]));
    try {
      expect(await customSearch.sync("probe", root)).toEqual({ indexed: 1, unchanged: 0, removed: 0 });
      expect(readCalls).toBe(2);

      // Second sync skips BOTH ok-1 and empty-1 via tombstones with 0 transcript reads.
      expect(await customSearch.sync("probe", root)).toEqual({ indexed: 0, unchanged: 2, removed: 0 });
      expect(readCalls).toBe(2);

      // Warm search returns immediately with inline messageCount and 0 extra discover/read calls.
      const beforeDiscover = discoverCalls;
      const found = await customSearch.search("probe", root, "falcon");
      expect(found?.total).toBe(1);
      expect(found?.sessions[0]).toMatchObject({ id: "ok-1", messageCount: 2, preview: "FALCON located.", previewRole: "bot" });
      expect(found?.sessions[0]?.snippet).toContain("[FALCON]");
      expect(discoverCalls).toBe(beforeDiscover);
      expect(readCalls).toBe(2);

      // cachedSummaries returns both cached summaries and confirmed-excluded IDs.
      const cached = customSearch.cachedSummaries("probe", root, [
        { id: "ok-1", updatedAt: 2000, size: 120, sidecarStamp: "v1", locator: null },
        { id: "empty-1", updatedAt: 1000, size: 10, sidecarStamp: "", locator: null },
      ]);
      expect(cached.summaries.get("ok-1")).toMatchObject({ title: "Probe Title", preview: "FALCON located.", messageCount: 2 });
      expect(cached.excluded.has("empty-1")).toBe(true);
    } finally {
      customSearch.close();
    }

    // Per-session Codex sidecarStamp: renaming SECOND leaves FIRST untouched.
    writeCodex(FIRST, [codexMeta(FIRST), codexUser("u1", "First Codex")], "First Title");
    writeCodex(SECOND, [codexMeta(SECOND), codexUser("u2", "Second Codex")], "Second Title");
    expect(await search.sync("codex", codexHome)).toEqual({ indexed: 2, unchanged: 0, removed: 0 });
    const indexPath = join(codexHome, "session_index.jsonl");
    writeFileSync(indexPath, `${JSON.stringify({ id: SECOND, thread_name: "Second Renamed", updated_at: codexAt(10) })}\n`, { flag: "a" });
    utimesSync(indexPath, new Date("2026-11-08T00:00:00Z"), new Date("2026-11-08T00:00:00Z"));
    expect(await search.sync("codex", codexHome)).toEqual({ indexed: 1, unchanged: 1, removed: 0 });
    const discoveredCodex = await CodexSessionProvider.discover(codexHome);
    expect(discoveredCodex.find((entry) => entry.id === FIRST)?.sidecarStamp).not.toBe(
      discoveredCodex.find((entry) => entry.id === SECOND)?.sidecarStamp,
    );
  });

  it("matches partial prefix titles like 'Look aro' -> 'Look around', camelCase title substrings, and oversized session titles", async () => {
    simple(FIRST, "Look around the codebase", "Detailed notes inside.");
    simple(SECOND, "Refactor LookAroundHelper", "Some other content.");
    simple(THIRD, "Fix database migration", "Unrelated work.");
    await search.sync("claude", claudeHome);

    const prefix = await search.search("claude", claudeHome, "Look aro");
    expect(prefix?.sessions.map((session) => session.id).sort()).toEqual([FIRST, SECOND]);
    const firstHit = prefix?.sessions.find((session) => session.id === FIRST);
    expect(firstHit?.snippet).toContain("[Look]");
    expect(firstHit?.snippet).toContain("[aro]");

    const camel = await search.search("claude", claudeHome, "AroundHelper");
    expect(camel?.sessions.map((session) => session.id)).toEqual([SECOND]);
    expect(camel?.sessions[0]?.snippet).toContain("[AroundHelper]");

    // Oversized provider entry still indexes title/preview metadata without reading the full transcript.
    let readTranscriptCalled = false;
    const hugeProvider: AgentSessionProvider<null> = {
      id: "huge",
      displayName: "Huge",
      nativeDriverKinds: ["huge"],
      maxSearchIndexBytes: 100,
      isValidSessionId: (id) => /^[\w-]+$/.test(id),
      normalizeSessionId: (id) => id,
      resolveSource: () => ({ agent: "huge", home: root, native: true, instanceId: "huge" }),
      discover: async () => [{ id: "huge-1", updatedAt: 5000, size: 500, sidecarStamp: "", locator: null }],
      readSummary: async () => ({
        id: "huge-1",
        title: "Look around giant archive",
        preview: "Latest reply in giant archive",
        previewRole: "bot",
        model: "huge-1",
        cwd: project,
        folderName: "project",
        projectKey: project,
        updatedAt: 5000,
        createdAt: 4000,
      }),
      readTranscript: async () => {
        readTranscriptCalled = true;
        return { ok: false, reason: "oversized", error: "oversized" };
      },
    };
    const hugeSearch = new AgentSessionSearch(join(root, "huge-search.db"), new AgentSessionRegistry([hugeProvider]));
    try {
      expect(await hugeSearch.sync("huge", root)).toEqual({ indexed: 1, unchanged: 0, removed: 0 });
      expect(readTranscriptCalled).toBe(false);
      const hit = await hugeSearch.search("huge", root, "Look aro");
      expect(hit?.sessions.map((session) => session.id)).toEqual(["huge-1"]);
      expect(hit?.sessions[0]?.messageCount).toBeUndefined();
    } finally {
      hugeSearch.close();
    }
  });

  it("supports recent-only passes without purging older rows and cooperative deadline/abort interruption", async () => {
    const f1 = simple(FIRST, "Older session one", "OLDTOKEN alpha");
    const f2 = simple(SECOND, "Older session two", "OLDTOKEN beta");
    utimesSync(f1, new Date("2026-11-01T10:00:00Z"), new Date("2026-11-01T10:00:00Z"));
    utimesSync(f2, new Date("2026-11-02T10:00:00Z"), new Date("2026-11-02T10:00:00Z"));
    expect(await search.sync("claude", claudeHome)).toEqual({ indexed: 2, unchanged: 0, removed: 0 });

    const f3 = simple(THIRD, "Newest session three", "FRESHTOKEN gamma");
    utimesSync(f3, new Date("2026-11-03T10:00:00Z"), new Date("2026-11-03T10:00:00Z"));
    // Recent-1 sync indexes THIRD without deleting FIRST or SECOND.
    expect(await search.sync("claude", claudeHome, { recentLimit: 1 })).toEqual({ indexed: 1, unchanged: 0, removed: 0 });
    expect((await search.search("claude", claudeHome, "FRESHTOKEN"))?.sessions.map((session) => session.id)).toEqual([THIRD]);
    expect((await search.search("claude", claudeHome, "OLDTOKEN"))?.total).toBe(2);

    // Pre-aborted signal returns incomplete without modifying or purging rows.
    const abort = new AbortController();
    abort.abort();
    expect(await search.sync("claude", claudeHome, { signal: abort.signal })).toEqual({
      indexed: 0, unchanged: 0, removed: 0, incomplete: true,
    });
    expect((await search.search("claude", claudeHome, "OLDTOKEN"))?.total).toBe(2);

    // Cooperative budget stops after >=1 read when deadline expires mid-sync and preserves unvisited rows.
    let reads = 0;
    const slowAbort = new AbortController();
    const budgetedProvider: AgentSessionProvider<null> = {
      id: "budgeted",
      displayName: "Budgeted",
      nativeDriverKinds: ["budgeted"],
      isValidSessionId: (id) => /^[\w-]+$/.test(id),
      normalizeSessionId: (id) => id,
      resolveSource: () => ({ agent: "budgeted", home: root, native: true, instanceId: "budgeted" }),
      discover: async () => [
        { id: "b-1", updatedAt: 3000, size: 100, sidecarStamp: "", locator: null },
        { id: "b-2", updatedAt: 2000, size: 100, sidecarStamp: "", locator: null },
      ],
      readSummary: async () => null,
      readTranscript: async (_home, id) => {
        reads += 1;
        slowAbort.abort();
        return {
          ok: true,
          session: {
            agent: "budgeted",
            id,
            title: `Title ${id}`,
            cwd: project,
            model: "b-1",
            createdAt: 1000,
            messages: [{ at: 1000, role: "user", kind: "text", text: `Body ${id}` }],
            truncated: false,
          },
        };
      },
    };
    const budgetedSearch = new AgentSessionSearch(join(root, "budgeted-search.db"), new AgentSessionRegistry([budgetedProvider]));
    try {
      const partial = await budgetedSearch.sync("budgeted", root, { signal: slowAbort.signal });
      expect(partial).toMatchObject({ incomplete: true, removed: 0 });
      expect(reads).toBe(1);
      budgetedSearch.shrinkMemory();
      const finished = await budgetedSearch.sync("budgeted", root);
      expect(finished).toEqual({ indexed: 2, unchanged: 0, removed: 0 });
    } finally {
      budgetedSearch.close();
    }
  });

  it("searches across multiple agents in one query, merges shared project folders, and respects per-agent taken IDs", async () => {
    const sharedDir = join(root, "shared-workspace");
    mkdirSync(sharedDir, { recursive: true });
    const claudeFile = writeClaude(FIRST, [
      row("u1", null, "user", "Look around shared Claude thread", { cwd: sharedDir, timestamp: "2026-11-01T10:00:00.000Z" }),
      { type: "last-prompt", leafUuid: "u1" },
    ]);
    utimesSync(claudeFile, new Date("2026-11-02T10:00:00Z"), new Date("2026-11-02T10:00:00Z"));
    const codexFile = writeCodex(SECOND, [
      { timestamp: codexAt(0), type: "session_meta", payload: { id: SECOND, session_id: SECOND, timestamp: codexAt(0), cwd: sharedDir } },
      codexUser("u1", "Look around shared Codex thread"),
    ], "Shared Codex Look around");
    utimesSync(codexFile, new Date("2026-11-03T10:00:00Z"), new Date("2026-11-03T10:00:00Z"));
    await search.sync("claude", claudeHome);
    await search.sync("codex", codexHome);

    const combined = await search.searchMany(
      [
        { agent: "claude", home: claudeHome },
        { agent: "codex", home: codexHome },
      ],
      "Look aro",
    );
    expect(combined?.total).toBe(2);
    expect(combined?.sessions.map((session) => [session.agent, session.id])).toEqual([
      ["codex", SECOND],
      ["claude", FIRST],
    ]);
    expect(combined?.sessions[0]?.projectKey).toBe(sharedDir);
    expect(combined?.sessions[1]?.projectKey).toBe(sharedDir);
    expect(combined?.sessions[0]?.projectSessions).toBe(2);
    expect(combined?.sessions[1]?.projectSessions).toBe(2);

    const filtered = await search.searchMany(
      [
        { agent: "claude", home: claudeHome, taken: new Set([FIRST]) },
        { agent: "codex", home: codexHome },
      ],
      "Look aro",
    );
    expect(filtered?.total).toBe(1);
    expect(filtered?.sessions.map((session) => [session.agent, session.id])).toEqual([["codex", SECOND]]);
  });

  it("does not tombstone transient unreadable failures and ignores warm() after close()", async () => {
    let failRead = true;
    let discoverCount = 0;
    const flakyProvider: AgentSessionProvider<null> = {
      id: "flaky",
      displayName: "Flaky",
      nativeDriverKinds: ["flaky"],
      isValidSessionId: (id) => /^[\w-]+$/.test(id),
      normalizeSessionId: (id) => id,
      resolveSource: () => ({ agent: "flaky", home: root, native: true, instanceId: "flaky" }),
      discover: async () => {
        discoverCount += 1;
        return [{ id: "flaky-1", updatedAt: 4000, size: 120, sidecarStamp: "", locator: null }];
      },
      readSummary: async () => null,
      readTranscript: async () => {
        if (failRead) return { ok: false, reason: "unreadable", error: "EMFILE" };
        return {
          ok: true,
          session: {
            agent: "flaky",
            id: "flaky-1",
            title: "Recovered session",
            cwd: project,
            model: "flaky-1",
            createdAt: 3000,
            messages: [{ at: 3000, role: "user", kind: "text", text: "RECOVEREDTOKEN" }],
            truncated: false,
          },
        };
      },
    };
    const flakySearch = new AgentSessionSearch(join(root, "flaky-search.db"), new AgentSessionRegistry([flakyProvider]));
    try {
      expect(await flakySearch.sync("flaky", root)).toEqual({ indexed: 0, unchanged: 0, removed: 0 });
      failRead = false;
      expect(await flakySearch.sync("flaky", root)).toEqual({ indexed: 1, unchanged: 0, removed: 0 });
      expect((await flakySearch.search("flaky", root, "RECOVEREDTOKEN"))?.total).toBe(1);
    } finally {
      flakySearch.close();
    }
    const beforeClosedWarm = discoverCount;
    flakySearch.warm("flaky", root);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(discoverCount).toBe(beforeClosedWarm);
  });

  it("enforces private 0700 directory and 0600 file permissions for the search database", async () => {
    const privateDir = join(root, "private-cache", "agent-session-search");
    const privateDb = join(privateDir, "index.db");
    const scoped = new AgentSessionSearch(privateDb);
    try {
      await scoped.sync("claude", claudeHome);
      if (process.platform !== "win32") {
        expect(statSync(privateDir).mode & 0o777).toBe(0o700);
        expect(statSync(privateDb).mode & 0o777).toBe(0o600);
      }
    } finally {
      scoped.close();
    }
  });

  it("indexes and searches Pi, Antigravity, Muse, DeepSeek, Grok, Hermes, OpenCode, OpenCode 2, and OpenClaw sessions together", async () => {
    const sharedDir = join(root, "multi-workspace");
    mkdirSync(sharedDir, { recursive: true });

    const piHome = join(root, ".pi", "agent");
    mkdirSync(join(piHome, "sessions", "--multi--"), { recursive: true });
    writeFileSync(join(piHome, "sessions", "--multi--", `2026-11-01T10-00-00-000Z_${FIRST}.jsonl`), [
      { type: "session", version: 3, id: FIRST, timestamp: "2026-11-01T10:00:00.000Z", cwd: sharedDir },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-11-01T10:00:01.000Z", message: { role: "user", content: "Pi shared token ALBATROSS" } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Pi notes 架构重构完成" }] } },
    ].map((r) => JSON.stringify(r)).join("\n"));

    const geminiHome = join(root, ".gemini");
    const agDir = join(geminiHome, "antigravity-cli", "brain", SECOND, ".system_generated", "logs");
    mkdirSync(agDir, { recursive: true });
    const agDb = new DatabaseSync(join(geminiHome, "antigravity-cli", "conversation_summaries.db"));
    agDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, created_time TEXT, last_modified_time TEXT, parent_conversation_id TEXT, nesting_depth INTEGER DEFAULT 0);");
    agDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, NULL, 0)").run(
      SECOND,
      "Antigravity Review",
      JSON.stringify([`file://${encodeURI(sharedDir)}`]),
      "2026-11-01T11:00:00.000Z",
      "2026-11-01T11:05:00.000Z",
    );
    agDb.close();
    writeFileSync(join(agDir, "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", timestamp: "2026-11-01T11:00:00.000Z", content: "Antigravity shared token ALBATROSS" },
      { step_index: 1, type: "PLANNER_RESPONSE", timestamp: "2026-11-01T11:00:01.000Z", content: "Verified." },
    ].map((r) => JSON.stringify(r)).join("\n"));

    const museHome = join(root, "muse");
    const museDir = join(museHome, "sessions", "2026", "11", "01", "muse-s1");
    mkdirSync(museDir, { recursive: true });
    writeFileSync(join(museDir, "session.jsonl"), [
      { recorded_at: 1793530800000000, payload: { kind: "session_header", workspace_root: sharedDir } },
      { recorded_at: 1793530801000000, payload: { event: { kind: "user_message", text: "Muse shared token ALBATROSS" } } },
    ].map((r) => JSON.stringify(r)).join("\n"));

    const dshHome = join(root, ".dsh");
    const dshDir = join(dshHome, "sessions", "ws", "dsh-s1");
    mkdirSync(dshDir, { recursive: true });
    writeFileSync(join(dshDir, "session.v4.jsonl.zstd"), Buffer.concat([
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "session", id: "dsh-s1", cwd: sharedDir, createdAt: "2026-11-01T12:00:00.000Z" })}\n`)),
      zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "user/message", time: "2026-11-01T12:00:01.000Z", data: { content: "DeepSeek shared token ALBATROSS" } })}\n`)),
    ]));

    const grokHome = join(root, ".grok");
    const grokDir = join(grokHome, "sessions", encodeURIComponent(sharedDir), "grok-s1");
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(join(grokDir, "summary.json"), JSON.stringify({ title: "Grok Session", cwd: sharedDir }));
    writeFileSync(join(grokDir, "updates.jsonl"), `${JSON.stringify({
      params: { _meta: { agentTimestampMs: 1793534400000 }, update: { sessionUpdate: "user_message", content: "Grok shared token ALBATROSS" } },
    })}\n`);

    const hermesHome = join(root, ".hermes");
    mkdirSync(hermesHome, { recursive: true });
    const hermesDb = new DatabaseSync(join(hermesHome, "state.db"));
    hermesDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, started_at REAL NOT NULL, source TEXT NOT NULL DEFAULT 'cli', cwd TEXT, title TEXT, model TEXT, last_activity_at REAL, hidden INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0);
    `);
    hermesDb.prepare("INSERT INTO sessions VALUES ('hermes-s1', NULL, 1793535000, 'cli', ?, 'Hermes Session', 'openrouter:qwen', 1793535010, 0, 0)").run(sharedDir);
    hermesDb.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('hermes-s1', 'user', 'Hermes shared token ALBATROSS', 1793535001)").run();
    hermesDb.close();

    const opencodeHome = join(root, "opencode");
    mkdirSync(opencodeHome, { recursive: true });
    const ocV1Id = "ses_V1LegacyBase62Id000001";
    const ocV2Id = "ses_AaBbCcDdEeFf123456";
    const ocDb = new DatabaseSync(join(opencodeHome, "opencode.db"));
    ocDb.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    ocDb.prepare("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, NULL, ?, ?)").run(ocV2Id, sharedDir, "OpenCode 2 Session", 1793538000000, 1793538010000);
    ocDb.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("m1", ocV2Id, "user", 1, 1793538001000, 1793538001000, JSON.stringify({ text: "OpenCode 2 prompt" }));
    ocDb.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("m2", ocV2Id, "assistant", 2, 1793538002000, 1793538002000, JSON.stringify({ content: [] }));
    ocDb.prepare("INSERT INTO session_part VALUES (?, ?, 0, 'text', 1793538003000, 1793538003000, ?)").run("m2", ocV2Id, JSON.stringify({ type: "text", text: "OpenCode 2 shared token ALBATROSS" }));
    ocDb.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)").run(ocV1Id, sharedDir, "OpenCode V1 Session", 1793537000000, 1793537010000);
    ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run("vm1", ocV1Id, 1793537001000, 1793537001000, JSON.stringify({ role: "user" }));
    ocDb.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run("vp1", "vm1", ocV1Id, 1793537001000, 1793537001000, JSON.stringify({ type: "text", text: "OpenCode V1 shared token ALBATROSS" }));
    ocDb.close();

    const openclawHome = join(root, ".openclaw");
    const openclawDir = join(openclawHome, "agents", "main", "sessions");
    mkdirSync(openclawDir, { recursive: true });
    writeFileSync(join(openclawDir, `${FIRST}.jsonl`), [
      { type: "session", version: 3, id: FIRST, cwd: sharedDir, timestamp: "2026-11-01T14:00:00.000Z" },
      { type: "message", id: "ocu1", parentId: null, timestamp: "2026-11-01T14:00:01.000Z", message: { role: "user", content: "OpenClaw shared token ALBATROSS" } },
    ].map((r) => JSON.stringify(r)).join("\n"));

    const targets = [
      { agent: "pi", home: piHome },
      { agent: "antigravity", home: geminiHome },
      { agent: "muse", home: museHome },
      { agent: "deepseek", home: dshHome },
      { agent: "grok", home: grokHome },
      { agent: "hermes", home: hermesHome },
      { agent: "opencode", home: opencodeHome },
      { agent: "opencode2", home: opencodeHome },
      { agent: "openclaw", home: openclawHome },
    ] as const;

    for (const target of targets) {
      expect(await search.sync(target.agent, target.home)).toMatchObject({ indexed: 1, removed: 0 });
    }

    const combined = await search.searchMany(targets, "ALBATROSS", { limit: 20 });
    expect(combined?.total).toBe(9);
    expect(combined?.sessions.map((s) => s.agent).sort()).toEqual([
      "antigravity", "deepseek", "grok", "hermes", "muse", "openclaw", "opencode", "opencode2", "pi",
    ]);
    expect(combined?.sessions.every((s) => s.projectSessions === 9)).toBe(true);

    // CJK match inside Pi reply.
    const cjk = await search.search("pi", piHome, "架构重构");
    expect(cjk?.sessions[0]?.snippet).toContain("[架构重构]");

    // Case-sensitive Base62 taken filter on OpenCode 2.
    const takenWrongCase = await search.search("opencode2", opencodeHome, "ALBATROSS", { taken: new Set([ocV2Id.toLowerCase()]) });
    expect(takenWrongCase?.total).toBe(1);
    const takenExact = await search.search("opencode2", opencodeHome, "ALBATROSS", { taken: new Set([ocV2Id]) });
    expect(takenExact?.total).toBe(0);
  });
});
