import { describe, expect, it } from "vitest";

import { claudeAsks, claudeCanUseTool, type Ask } from "./claude-asks.ts";

function harness(active = true) {
  const opened: Ask[] = [];
  const resolved: Array<{ id: string; behavior: string; source: string }> = [];
  let running = active;
  const asks = claudeAsks({
    onAsk: (ask) => opened.push(ask),
    onResolve: (done) => resolved.push({ id: done.id, behavior: done.behavior, source: done.source }),
    isActive: () => running,
  });
  return { asks, opened, resolved, stop: () => { running = false; } };
}

const signal = () => new AbortController().signal;

describe("claudeAsks", () => {
  it("answers an ask that arrives between turns as ended, without a card", async () => {
    const { asks, opened } = harness(false);
    await expect(asks.ask("permission", "Bash", { command: "echo late" })).resolves.toMatchObject({ behavior: "deny", message: "OpenMausBot: the turn ended", source: "system" });
    await expect(asks.ask("question", "ask_user", { question: "still there?" })).resolves.toMatchObject({ behavior: "answer", message: "OpenMausBot: the turn is ending — wrap up." });
    expect(opened).toEqual([]);
  });

  it("answers every open ask when the turn ends, and nothing after close opens a card", async () => {
    const { asks, opened, resolved } = harness();
    const permission = asks.ask("permission", "Bash", { command: "sleep 60" });
    const question = asks.ask("question", "ask_user", { question: "ready?" });
    expect(opened).toHaveLength(2);
    asks.pause();
    await expect(permission).resolves.toMatchObject({ behavior: "deny", source: "system" });
    await expect(question).resolves.toMatchObject({ behavior: "answer", source: "system" });
    expect(resolved.map((entry) => entry.source)).toEqual(["system", "system"]);
    expect(asks.answer(opened[0]!.id, "allow")).toBe(false);
    asks.close();
    await expect(asks.ask("permission", "Bash", { command: "rm -rf /" })).resolves.toMatchObject({ behavior: "deny", message: "OpenMausBot: the turn ended" });
    expect(opened).toHaveLength(2);
  });

  it("takes only the answer that fits the ask's kind", async () => {
    const { asks, opened } = harness();
    const permission = asks.ask("permission", "Bash", { command: "ls" });
    expect(asks.answer(opened[0]!.id, "answer", "yes")).toBe(false);
    expect(asks.answer(opened[0]!.id, "allow", undefined, true)).toBe(true);
    await expect(permission).resolves.toMatchObject({ behavior: "allow", source: "user", always: true });
  });

  it("withdraws an ask the SDK cancels", async () => {
    const { asks, resolved } = harness();
    const abort = new AbortController();
    const pending = asks.ask("permission", "Bash", { command: "ls" }, abort.signal);
    abort.abort();
    await expect(pending).resolves.toMatchObject({ behavior: "deny", source: "system" });
    expect(resolved).toHaveLength(1);
  });
});

describe("claudeCanUseTool", () => {
  it("does not open a permission card for an SDK callback whose signal already aborted", async () => {
    const { asks, opened, resolved } = harness();
    const abort = new AbortController();
    abort.abort();
    const canUseTool = claudeCanUseTool(asks);
    const decision = canUseTool("Bash", { command: "ls" }, { signal: abort.signal, toolUseID: "cancelled-tool" } as never);
    try {
      expect(opened).toEqual([]);
      await expect(decision).resolves.toEqual({ behavior: "deny", message: "OpenMausBot: the turn ended" });
      expect(asks.has("cancelled-tool")).toBe(false);
      expect(resolved).toEqual([]);

      const next = canUseTool("Bash", { command: "pwd" }, { signal: signal(), toolUseID: "live-tool" } as never);
      expect(opened).toHaveLength(1);
      expect(asks.answer("live-tool", "allow")).toBe(true);
      await expect(next).resolves.toEqual({ behavior: "allow", updatedInput: { command: "pwd" } });
    } finally {
      asks.close();
      await decision;
    }
  });

  it("settles an already cancelled native question with deny instead of allowing empty answers", async () => {
    const { asks, opened, resolved } = harness();
    const abort = new AbortController();
    abort.abort();
    const input = { questions: [{ question: "Which model?", options: [{ label: "Opus" }, { label: "Sonnet" }] }] };
    const decision = claudeCanUseTool(asks)("AskUserQuestion", input, { signal: abort.signal, toolUseID: "cancelled-question" } as never);
    try {
      expect(opened).toEqual([]);
      await expect(decision).resolves.toEqual({ behavior: "deny", message: "OpenMausBot: the turn is ending — wrap up." });
      expect(asks.has("cancelled-question")).toBe(false);
      expect(resolved).toEqual([]);
    } finally {
      asks.close();
      await decision;
    }
  });

  it("asks a native AskUserQuestion as a question and puts the person's answer in its input", async () => {
    const { asks, opened } = harness();
    const canUseTool = claudeCanUseTool(asks);
    const input = { questions: [{ question: "Which model?", options: [{ label: "Opus" }, { label: "Sonnet" }] }] };
    const decision = canUseTool("AskUserQuestion", input, { signal: signal(), toolUseID: "tu-1" } as never);
    expect(opened[0]).toMatchObject({ kind: "question", tool: "AskUserQuestion" });
    asks.answer(opened[0]!.id, "answer", "The user answered your questions.\n\nQ: Which model?\nA: Opus");
    await expect(decision).resolves.toMatchObject({ behavior: "allow", updatedInput: { ...input, answers: { "Which model?": "Opus" } } });
  });

  it("denies a drained native AskUserQuestion on stop and refuses late answers while inactive", async () => {
    const { asks, opened, resolved, stop } = harness();
    const canUseTool = claudeCanUseTool(asks);
    const input = { questions: [{ question: "Which model?", options: [{ label: "Opus" }, { label: "Sonnet" }] }] };
    const decision = canUseTool("AskUserQuestion", input, { signal: signal(), toolUseID: "drained-question" } as never);
    expect(opened).toHaveLength(1);
    stop();
    expect(asks.answer("drained-question", "answer", "Opus")).toBe(false);
    asks.pause();
    await expect(decision).resolves.toEqual({ behavior: "deny", message: "OpenMausBot: the turn is ending — wrap up." });
    expect(resolved).toEqual([{ id: "drained-question", behavior: "answer", source: "system" }]);
  });

  it("refuses an AskUserQuestion with no question in it without showing a card", async () => {
    const { asks, opened } = harness();
    await expect(claudeCanUseTool(asks)("AskUserQuestion", { questions: [] }, { signal: signal(), toolUseID: "tu-1" } as never)).resolves.toMatchObject({ behavior: "deny" });
    expect(opened).toEqual([]);
  });

  const wholeTool = (toolName: string) => ({ type: "addRules", rules: [{ toolName }], behavior: "allow", destination: "session" });

  it("allows the whole tool for the session on Always, next to the CLI's suggestions", async () => {
    const { asks, opened } = harness();
    const canUseTool = claudeCanUseTool(asks);
    const suggested = [{ type: "addRules" as const, rules: [{ toolName: "Write", ruleContent: "src/**" }], behavior: "allow" as const, destination: "session" as const }];
    const withSuggestions = canUseTool("Write", { file_path: "src/a.ts" }, { signal: signal(), suggestions: suggested, toolUseID: "tu-1" } as never);
    asks.answer(opened[0]!.id, "allow", undefined, true);
    await expect(withSuggestions).resolves.toMatchObject({ behavior: "allow", updatedPermissions: [...suggested, wholeTool("Write")] });
    const mcp = canUseTool("mcp__notes__search", { q: "x" }, { signal: signal(), toolUseID: "tu-2" } as never);
    asks.answer(opened[1]!.id, "allow", undefined, true);
    await expect(mcp).resolves.toMatchObject({ behavior: "allow", updatedPermissions: [wholeTool("mcp__notes__search")] });
  });

  it("never widens a shell past the CLI's own command rules on Always", async () => {
    const { asks, opened } = harness();
    const canUseTool = claudeCanUseTool(asks);
    const prefix = [{ type: "addRules" as const, rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow" as const, destination: "session" as const }];
    const withPrefix = canUseTool("Bash", { command: "npm test" }, { signal: signal(), suggestions: prefix, toolUseID: "tu-1" } as never);
    asks.answer(opened[0]!.id, "allow", undefined, true);
    await expect(withPrefix).resolves.toEqual({ behavior: "allow", updatedInput: { command: "npm test" }, updatedPermissions: prefix });
    const noSuggestions = canUseTool("Bash", { command: "git status" }, { signal: signal(), toolUseID: "tu-2" } as never);
    asks.answer(opened[1]!.id, "allow", undefined, true);
    await expect(noSuggestions).resolves.toEqual({ behavior: "allow", updatedInput: { command: "git status" } });
    const powershell = canUseTool("PowerShell", { command: "dir" }, { signal: signal(), toolUseID: "tu-3" } as never);
    asks.answer(opened[2]!.id, "allow", undefined, true);
    await expect(powershell).resolves.toEqual({ behavior: "allow", updatedInput: { command: "dir" } });
  });

  it("keeps the CLI's suggested rules to this session, never a settings file", async () => {
    const { asks, opened } = harness();
    const canUseTool = claudeCanUseTool(asks);
    const saved = [{ type: "addRules" as const, rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow" as const, destination: "localSettings" as const }];
    const always = canUseTool("Bash", { command: "npm test" }, { signal: signal(), suggestions: saved, toolUseID: "tu-1" } as never);
    asks.answer(opened[0]!.id, "allow", undefined, true);
    await expect(always).resolves.toEqual({ behavior: "allow", updatedInput: { command: "npm test" }, updatedPermissions: [{ ...saved[0], destination: "session" }] });
  });

  it("hands the CLI's own suggested rules back only on Always", async () => {
    const { asks, opened } = harness();
    const canUseTool = claudeCanUseTool(asks);
    const suggestions = [{ type: "addRules" as const, rules: [{ toolName: "Bash" }], behavior: "allow" as const, destination: "session" as const }];
    const always = canUseTool("Bash", { command: "ls" }, { signal: signal(), suggestions, toolUseID: "tu-1" } as never);
    asks.answer(opened[0]!.id, "allow", undefined, true);
    await expect(always).resolves.toEqual({ behavior: "allow", updatedInput: { command: "ls" }, updatedPermissions: suggestions });
    const once = canUseTool("Bash", { command: "ls" }, { signal: signal(), suggestions, toolUseID: "tu-2" } as never);
    asks.answer(opened[1]!.id, "allow");
    await expect(once).resolves.toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    const denied = canUseTool("Bash", { command: "rm" }, { signal: signal(), toolUseID: "tu-3" } as never);
    asks.answer(opened[2]!.id, "deny", "not now");
    await expect(denied).resolves.toMatchObject({ behavior: "deny", message: expect.stringMatching(/^not now /) });
  });
});
