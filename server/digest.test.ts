import { describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../shared/redact.ts";
import { buildTurnDigest, digestPromptLine, renderDigest, type TurnDigest } from "./digest.ts";
import type { MemoryJournalEntry } from "./memory-journal.ts";
import type { Message } from "./store.ts";

const activity = (name: string, ok: boolean | undefined, summary?: string, turnId = "turn-1"): Message => ({
  id: `a-${Math.random().toString(36).slice(2, 8)}`,
  role: "bot",
  kind: "activity",
  at: 1,
  turnId,
  tool: { name, ok, summary, itemId: `tool-${Math.random()}` },
});

const journal = (path: string, kind: MemoryJournalEntry["kind"]): MemoryJournalEntry => ({
  id: "j1", at: 1, botId: "dev", path, actor: "bot", via: "turn", threadId: "t1", kind,
  beforeHash: null, afterHash: "x", before: null, diff: "", added: 1, removed: 0, canRevert: true,
});

const base = {
  turnId: "turn-1",
  botId: "dev",
  threadId: "t1",
  at: 1_000,
  durationMs: 4_200,
  reply: "Raised the staging retry limit to 5. Also cleaned up two log lines.\n\nDetails follow.",
  hookCoverage: "preview" as const,
};

describe("buildTurnDigest", () => {
  it("masks the digest for its own bot only", () => {
    const remove = addHeldSecretScrubber((text, botId) => botId === "dev" ? text.replaceAll("apple", HELD_SECRET_MASK) : text);
    try {
      expect(buildTurnDigest({ ...base, reply: "The word is apple.", activities: [], memory: [] }).reply).toBe(`The word is ${HELD_SECRET_MASK}.`);
      expect(buildTurnDigest({ ...base, botId: "other", reply: "The word is apple.", activities: [], memory: [] }).reply).toBe("The word is apple.");
    } finally { remove(); }
  });

  it("counts tool calls by name with failures, keeping one sample per tool", () => {
    const d = buildTurnDigest({
      ...base,
      activities: [
        activity("Bash", true, "pnpm test"),
        activity("Bash", false, "pnpm test --filter x"),
        activity("Read", true, "src/a.ts"),
        activity("Edit", true, "src/a.ts"),
      ],
      memory: [],
    });
    expect(d.tools).toEqual([
      { name: "Bash", count: 2, failed: 1, sample: "pnpm test" },
      { name: "Read", count: 1, failed: 0, sample: "src/a.ts" },
      { name: "Edit", count: 1, failed: 0, sample: "src/a.ts" },
    ]);
  });

  // Codex titles a commandExecution chip with the whole command line and ACP prefers rawInput.command, so a chip title is a
  // command, not a tool identity: keyed on it, the digest leaked the command into an FTS-indexed, replayed row.
  it("buckets command-titled chips under one shell tool instead of the command line", () => {
    const d = buildTurnDigest({
      ...base,
      activities: [
        activity('/bin/zsh -lc "jq \'.routines[]?\' ~/.openmausbot/bots/main/routines.json"', true, "jq '.routines[]?' routines.json"),
        activity('/bin/zsh -lc "rg -n todo src/"', true, "rg -n todo src/"),
        activity("list_routines", true),
      ],
      memory: [],
    });
    expect(d.tools).toEqual([
      { name: "shell", count: 2, failed: 0, sample: "jq '.routines[]?' routines.json" },
      { name: "list_routines", count: 1, failed: 0 },
    ]);
  });

  // The phones split the tools part after "×N" / "(N failed)", so nothing may follow the count.
  it("renders command-titled chips as a bare shell count with no command text", () => {
    const d = buildTurnDigest({
      ...base,
      activities: [
        activity('cp "/Users/someone/.openmausbot/task-workspaces/9d6ab24f-15b8-45e2/out.png" ~/Desktop/', true, "cp out.png ~/Desktop/"),
        activity("swift -e 'import AppKit\n// Target 1080 × 1080\nlet size = NSSize(width: 1080, height: 1080)'", true, "swift -e …"),
        activity("swift -e 'import AppKit\nlet canvas = NSImage()'", true, "swift -e …"),
        activity("memory_update", true),
      ],
      memory: [],
    });
    const line = renderDigest(d);
    expect(line).toContain("tools: shell ×3, memory_update ×1");
    expect(line).not.toContain("/Users/");
    expect(line).not.toContain("swift");
  });

  it("ignores activity rows from other turns and rows that are not tool calls", () => {
    const d = buildTurnDigest({
      ...base,
      activities: [activity("Bash", true, "ls", "turn-0"), { ...activity("Bash", true, "pwd"), tool: undefined }, { ...activity("status", true), tool: { name: "context compacted", ok: true } }],
      memory: [],
    });
    expect(d.tools).toEqual([]);
  });

  it("keeps the eight busiest tools and says how many were dropped", () => {
    const activities = Array.from({ length: 10 }, (_, i) =>
      Array.from({ length: i + 1 }, () => activity(`tool${i}`, true)),
    ).flat();
    const d = buildTurnDigest({ ...base, activities, memory: [] });
    expect(d.tools).toHaveLength(8);
    expect(d.tools[0]).toMatchObject({ name: "tool9", count: 10 });
    expect(d.toolsDropped).toBe(2);
    expect(d.toolCalls).toBe(55);
  });

  it("maps memory journal rows to path + kind and carries files from the checkpoint diff", () => {
    const d = buildTurnDigest({
      ...base,
      activities: [],
      memory: [journal("MEMORY.md", "edited"), journal("memory/clients.md", "created")],
      files: { changed: ["src/retry.ts"], added: ["docs/notes.md"], deleted: [] },
    });
    expect(d.memory).toEqual([
      { path: "MEMORY.md", kind: "updated" },
      { path: "memory/clients.md", kind: "created" },
    ]);
    expect(d.files).toEqual({ changed: ["src/retry.ts"], added: ["docs/notes.md"], deleted: [] });
  });

  it("keeps only the first sentence of the reply, capped at 200 characters", () => {
    const d = buildTurnDigest({ ...base, activities: [], memory: [] });
    expect(d.reply).toBe("Raised the staging retry limit to 5.");
    const long = buildTurnDigest({ ...base, reply: "x".repeat(500), activities: [], memory: [] });
    expect(long.reply).toHaveLength(200);
  });

  it("says why a failed turn ended, on one bounded line with secrets scrubbed", () => {
    const quiet = { ...base, reply: "", activities: [], memory: [], hookCoverage: "none" as const };
    expect(buildTurnDigest(quiet).error).toBeUndefined();
    expect(renderDigest(buildTurnDigest(quiet))).toBe("[digest] · no tool activity observed in this turn");
    const failed = buildTurnDigest({ ...quiet, error: 'upstream HTTP 429: [{"error":{"code":429,\n"message":"Quota exceeded, retry in 11h32m"}}]' });
    expect(failed.error).toBe('upstream HTTP 429: [{"error":{"code":429, "message":"Quota exceeded, retry in 11h32m"}}]');
    expect(renderDigest(failed)).toBe(`[digest] · turn failed: ${failed.error} · no tool activity observed in this turn`);
    const leaked = buildTurnDigest({ ...quiet, error: "upstream HTTP 401: Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz0123456789" });
    expect(leaked.error).toContain("upstream HTTP 401");
    expect(leaked.error).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(buildTurnDigest({ ...quiet, error: `upstream HTTP 503: ${"x".repeat(900)}` }).error).toHaveLength(300);
  });

  it("never cuts the reply inside an emoji when there is no sentence end before the cap", () => {
    const reply = `${"汇".repeat(199)}🔴之后还有很多内容`;
    const d = buildTurnDigest({ ...base, reply, activities: [], memory: [] });
    expect(d.reply).toBe("汇".repeat(199));
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    expect(d.reply).not.toMatch(loneSurrogate);
    expect(renderDigest(d)).not.toMatch(loneSurrogate);
  });

  it("drops a teammate-report envelope the reply opens with", () => {
    const envelope = '{"bot":"Atlas","task":"Check the export","status":"completed","result":"3 rows. Then stop."}';
    const d = buildTurnDigest({ ...base, activities: [], memory: [], reply: `${envelope}\nThe export looks fine.` });
    expect(d.reply).toBe("The export looks fine.");
    expect(renderDigest(d)).not.toContain(envelope);
  });

  it("masks a credential the reply repeats, as the stored reply is masked", () => {
    const secret = `${"whsec" + "_"}${"a1B2c3D4".repeat(5)}`;
    const d = buildTurnDigest({ ...base, activities: [], memory: [], reply: `Connected the watcher to http://127.0.0.1:8800/hooks/wh_abc/${secret}. Done.` });
    expect(d.reply).toMatch(/^Connected the watcher to http:\/\/127\.0\.0\.1:8800\/hooks\/wh_abc\/«redacted \d+ chars»\.$/u);
    expect(JSON.stringify(d) + renderDigest(d)).not.toContain(secret);
  });

  it("caps the file lists at 20 entries and records the overflow", () => {
    const changed = Array.from({ length: 30 }, (_, i) => `src/file${i}.ts`);
    const d = buildTurnDigest({ ...base, activities: [], memory: [], files: { changed, added: [], deleted: [] } });
    expect(d.files?.changed).toHaveLength(20);
    expect(d.files?.truncated).toBe(10);
  });

  it("says a turn's files are kept only when every path is listed whole", () => {
    const kept = (files: { changed: string[]; truncated?: number }) => buildTurnDigest({ ...base, activities: [], memory: [], files: { added: [], deleted: [], ...files, kept: true } }).files?.kept;
    expect(kept({ changed: ["src/a.ts"] })).toBe(true);
    expect(kept({ changed: Array.from({ length: 21 }, (_, i) => `src/file${i}.ts`) })).toBeUndefined();
    expect(kept({ changed: ["src/a.ts"], truncated: 2 })).toBeUndefined();
    expect(kept({ changed: ["a".repeat(600)] })).toBeUndefined();
  });

  it("bounds stored metadata as well as the rendered paragraph without splitting emoji", () => {
    const path = "🧵".repeat(1000);
    const d = buildTurnDigest({ ...base, activities: [activity(path, true, path)], memory: Array.from({ length: 100 }, () => journal(path, "edited")), files: { changed: [path], added: [], deleted: [] } });
    expect(d.memory).toHaveLength(20);
    expect(d.memoryDropped).toBe(80);
    expect(Buffer.byteLength(d.tools[0]!.name)).toBeLessThanOrEqual(160);
    expect(Buffer.byteLength(d.tools[0]!.sample!)).toBeLessThanOrEqual(300);
    expect(Buffer.byteLength(d.memory[0]!.path)).toBeLessThanOrEqual(512);
    for (const text of [d.memory[0]!.path, d.files!.changed[0]!, renderDigest(d)]) {
      expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
    }
  });
});

describe("renderDigest", () => {
  const digest: TurnDigest = {
    ...base,
    tools: [
      { name: "Bash", count: 12, failed: 1, sample: "pnpm test" },
      { name: "Edit", count: 3, failed: 0, sample: "src/retry.ts" },
    ],
    files: { changed: ["src/retry.ts"], added: [], deleted: ["src/old.ts"] },
    memory: [{ path: "MEMORY.md", kind: "updated" }],
    reply: "Raised the staging retry limit to 5.",
    usage: { input: 20_000, output: 900, cachedInput: 18_000 },
  };

  it("renders one compact paragraph that names tools, files, memory and the reply", () => {
    const text = renderDigest(digest);
    expect(text).toContain("[digest]");
    expect(text).toContain("Bash ×12 (1 failed)");
    expect(text).toContain("changed src/retry.ts");
    expect(text).toContain("deleted src/old.ts");
    expect(text).toContain("memory: updated MEMORY.md");
    expect(text).toContain("Raised the staging retry limit to 5.");
  });

  it("never exceeds 1,500 bytes even with many long file names", () => {
    const huge: TurnDigest = {
      ...digest,
      tools: Array.from({ length: 8 }, (_, i) => ({ name: `a-very-long-tool-name-${i}`, count: 99, failed: 9, sample: "z".repeat(200) })),
      files: { changed: Array.from({ length: 20 }, (_, i) => `packages/some/deeply/nested/directory/structure/file-number-${i}.ts`), added: [], deleted: [], truncated: 40 },
    };
    expect(Buffer.byteLength(renderDigest(huge), "utf8")).toBeLessThanOrEqual(1_500);
  });

  it("says when the record is from previews or absent, so a reader never over-trusts it", () => {
    expect(renderDigest({ ...digest, hookCoverage: "preview" })).toContain("from tool previews");
    expect(renderDigest({ ...digest, hookCoverage: "none", tools: [] })).toContain("no tool activity observed");
    expect(renderDigest({ ...digest, hookCoverage: "full" })).not.toContain("from tool previews");
  });
});

describe("digestPromptLine", () => {
  it("is one bracketed line attributed to the bot, for context rebuilds", () => {
    const line = digestPromptLine({ ...base, tools: [{ name: "Bash", count: 2, failed: 0 }], memory: [], reply: "Done." }, "Dev");
    expect(line.startsWith("[What Dev did in an earlier turn:")).toBe(true);
    expect(line.endsWith("]")).toBe(true);
    expect(line).not.toContain("\n");
  });

  it("tells the bot that a turn failed, but not why where an outside caller could have it repeated", () => {
    const failed: TurnDigest = { ...base, tools: [], memory: [], reply: "", error: "OpenAI HTTP 401: Incorrect API key provided: sk-fixt**-key" };
    expect(digestPromptLine(failed, "Dev")).toContain("turn failed: OpenAI HTTP 401: Incorrect API key");
    expect(digestPromptLine(failed, "Dev", true)).toMatch(/^\[What Dev did in an earlier turn: · turn failed: the cause is not shown here · /);
  });
});

describe("coverageForDriver", () => {
  it("reports observed evidence regardless of engine family", async () => {
    const { coverageForDriver } = await import("./digest.ts");
    expect(coverageForDriver("openai-compat", false, true)).toBe("preview");
    expect(coverageForDriver("grok", false, true)).toBe("preview");
    expect(coverageForDriver("minimax", false, true)).toBe("preview");
    expect(coverageForDriver("claudeAgent")).toBe("none");
    expect(coverageForDriver("claudeAgent", false, true)).toBe("preview");
    expect(coverageForDriver("codex", false, true)).toBe("preview");
    expect(coverageForDriver("grokBuild", false, true)).toBe("preview");
    expect(coverageForDriver("piAgent", false, true)).toBe("preview");
    expect(coverageForDriver("claudeAgent", true)).toBe("full");
    expect(coverageForDriver("grok", true)).toBe("full");
    expect(coverageForDriver(undefined)).toBe("none");
  });
});

describe("digestCompletedLate", () => {
  it("marks a preview digest full once every tool row of its turn has its full result, and leaves it otherwise", async () => {
    const { digestCompletedLate } = await import("./digest.ts");
    const preview = activity("Bash", true, "ls");
    const full = { ...preview, tool: { ...preview.tool!, fullResult: true } };
    const digest = buildTurnDigest({ ...base, activities: [preview], memory: [] });
    const row: Message = { id: "d1", role: "bot", kind: "digest", at: 2, turnId: "turn-1", text: renderDigest(digest), digest };
    expect(renderDigest(digest)).toContain("from tool previews");
    expect(digestCompletedLate([preview, row], "turn-1")).toBeNull();
    const completed = digestCompletedLate([full, row], "turn-1");
    expect(completed).toMatchObject({ id: "d1", digest: { hookCoverage: "full" } });
    expect(completed!.text).not.toContain("from tool previews");
    expect(digestCompletedLate([full, { ...row, digest: completed!.digest }], "turn-1")).toBeNull();
  });
});

describe("toolEvidence", () => {
  it("is full only when every tool row of the turn carries a delivered result", async () => {
    const { toolEvidence } = await import("./digest.ts");
    const full = { ...activity("Bash", true, "ls"), tool: { name: "Bash", itemId: "bash-1", ok: true, fullResult: true } };
    const preview = activity("Read", true, "a.ts");
    expect(toolEvidence([full, { ...full, id: "b" }], "turn-1")).toBe(true);
    expect(toolEvidence([full, preview], "turn-1")).toBe(false);
    expect(toolEvidence([], "turn-1")).toBe(false);
    expect(toolEvidence([{ ...full, turnId: "turn-0" }], "turn-1")).toBe(false);
  });
});
