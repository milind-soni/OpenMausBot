import { registerPathDir, resetPathCacheForTests } from "../env-path.ts";
// Claude turns on the fake CLI, part 2; the fixture is server/testing/claude-driver-turns.ts.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { contextWindowFor } from "../context-budget.ts";
import { foldBackstop } from "../host/conversation-compaction.ts";
import { NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { type SendTurnInput } from "../contracts.ts";
import { UNGATED_MCP_OUTPUT_TOKENS } from "../mcp-gate-config.ts";
import { CLAUDE_BUNDLED_SKILL_LISTING } from "./claude-bundled-skills.ts";
import { claudeHookSettings } from "./claude-hooks.ts";
import { autoCompactWindow, hookTokenFile } from "./claude.ts";
import { DEFER_TOOLS_ENV } from "./agents-claude-defer.ts";
import { OWN_MCP_HTTP_ENV } from "./own-mcp-http.ts";
import { personalMemory, useClaudeTurns } from "../testing/claude-driver-turns.ts";
describe("ClaudeDriver turns (fake CLI)", () => {
  const fx = useClaudeTurns();

  it("injects a leftover API id when a local host is serving that model", async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes(":8888")) {
        return new Response(JSON.stringify({ data: [{ id: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }] }), { status: 200 });
      }
      return new Response("nope", { status: 500 });
    }) as typeof fetch;
    try {
      await fx.create(undefined, { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" });
      const dump = join(fx.scratch, "dump-leftover.json");
      process.env.FAKE_CLAUDE_DUMP = dump;

      await fx.instance.adapter.sendTurn({
        threadId: "t-leftover-local",
        text: "hi",
        model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF",
      });
      await fx.recorder.until((e) => e.type === "turn.completed");

      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("orcarouter/Qwen3.8-27B-Uncensored-GGUF");
      expect(seen.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8888");
      expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe("unsloth-secret");
      expect(seen.env.ANTHROPIC_API_KEY).toBe("unsloth-secret");
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it.each([["ask", "0"], ["auto", "0"], ["ask", "1"], ["auto", "1"]] as const)("pre-allows the agents comms proxy while retaining native %s approval (OMB_OWN_MCP_HTTP=%s)", async (approvalMode, http) => {
    vi.stubEnv(OWN_MCP_HTTP_ENV, http);
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-agents",
      text: "hi",
      approvalMode,
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/fake/agents-proxy.js"],
          env: { OMB_HARNESS_URL: "http://127.0.0.1:1", OMB_BOT_ID: "b1", OMB_COMMS_TOKEN: "tok" },
        },
      },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    if (http === "1") {
      // By URL: the same capability and settings as headers, and the loopback past any proxy the engine was given.
      const agents = seen.mcpConfig.mcpServers.agents;
      expect(agents).toMatchObject({ type: "http", alwaysLoad: true, url: "http://127.0.0.1:1/api/internal/mcp-http/agents", headers: { authorization: "Bearer tok" } });
      expect(JSON.parse(Buffer.from(agents.headers["x-omb-agents-env"], "base64url").toString("utf8"))).toMatchObject({ OMB_BOT_ID: "b1", [DEFER_TOOLS_ENV]: "1" });
      // Windows keeps one spelling of an environment name, so the engine sees NO_PROXY or no_proxy there, never both.
      const noProxy = Object.entries(seen.env as Record<string, string>).filter(([name]) => name.toLowerCase() === "no_proxy");
      expect(noProxy.map(([name]) => name).sort()).toEqual(process.platform === "win32" ? [expect.stringMatching(/^no_proxy$/i)] : ["NO_PROXY", "no_proxy"]);
      for (const [, value] of noProxy) expect(value.split(",")).toEqual(expect.arrayContaining(["127.0.0.1", "localhost", "::1"]));
    } else {
      expect(seen.mcpConfig.mcpServers.agents).toMatchObject({
        alwaysLoad: true,
        args: ["/fake/agents-proxy.js"],
        env: { OMB_BOT_ID: "b1", OMB_COMMS_TOKEN: "tok", [DEFER_TOOLS_ENV]: "1" },
      });
    }
    expect(seen.env.CLAUDE_CODE_DISABLE_CRON, "a deferred trigger must not lose to CronCreate").toBe("1");
    expect(JSON.stringify(seen.argv)).not.toContain("tok");
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).toContain("mcp__agents");
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe(approvalMode === "auto" ? "auto" : "default");
    expect(seen.argv[seen.argv.indexOf("--permission-prompt-tool") + 1]).toBe("stdio");
    expect(seen.sdkMcpServers).toEqual(["ogb"]);
  });

  it.each(["0", "1"])("uses HTTP only for fully allowed built-ins on a scoped turn (OMB_OWN_MCP_HTTP=%s)", async (http) => {
    vi.stubEnv(OWN_MCP_HTTP_ENV, http);
    await fx.create();
    const dump = join(fx.scratch, "scoped.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const env = { OMB_HARNESS_URL: "http://127.0.0.1:1" };
    const data = { command: process.execPath, args: ["/fake/harness-mcp-proxy.js", "data"], env: { ...env, OMB_MCP_TOKEN_DATA: "data-cap" } };
    const toolScope = { deny: ["mcp:browser:click", "mcp:email:*"] };
    await fx.instance.adapter.sendTurn({
      threadId: "scoped", text: "hi", toolScope,
      integrations: {
        agents: { command: process.execPath, args: ["/fake/agents-proxy.js"], env: { ...env, OMB_COMMS_TOKEN: "agents-cap", OMB_AGENTS_TOOL_BRIDGE: "1" } },
        data,
        browser: { command: process.execPath, args: ["/fake/harness-mcp-proxy.js", "browser"], env: { ...env, OMB_MCP_TOKEN_BROWSER: "browse-cap" } },
        email: { command: process.execPath, args: ["/fake/harness-mcp-proxy.js", "email"], env: { ...env, OMB_MCP_TOKEN_EMAIL: "mail-cap" } },
        phone: { command: process.execPath, args: ["/fake/phone-proxy.js"], env },
        localComputer: { command: process.execPath, args: ["/fake/local-computer-proxy.js"], env, scope: "local-computer" },
        custom: { device: { command: process.execPath, args: ["/fake/harness-mcp-proxy.js", "device"], env: { ...env, OMB_MCP_TOKEN_DEVICE: "other-cap" } } },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const servers = seen.mcpConfig.mcpServers;
    expect(servers.email).toBeUndefined();
    expect(JSON.stringify(seen.argv)).not.toMatch(/(?:data|agents|browse|mail|other)-cap/);
    for (const name of ["browser", "phone", "computer", "device", ...(http === "0" ? ["agents", "data"] : [])]) {
      expect(servers[name].args[0]).toContain("mcp-gate");
      expect(JSON.parse(servers[name].env.OMB_GATE_TOOL_SCOPE)).toEqual(toolScope);
    }
    if (http === "1") {
      expect(servers.data).toEqual({ type: "http", url: env.OMB_HARNESS_URL + "/api/internal/mcp-http/data", headers: { authorization: "Bearer data-cap" } });
      expect(servers.agents).toMatchObject({ type: "http", alwaysLoad: true, headers: { authorization: "Bearer agents-cap" } });
      expect(JSON.parse(Buffer.from(servers.agents.headers["x-omb-agents-env"], "base64url").toString())).toMatchObject({ OMB_AGENTS_TOOL_BRIDGE: "0", [DEFER_TOOLS_ENV]: "1" });
      expect((seen.env.NO_PROXY ?? seen.env.no_proxy).split(",")).toContain("127.0.0.1");
    }
  });

  it("replaces a warm HTTP mount when an allow list narrows and restores it when widened", async () => {
    vi.stubEnv(OWN_MCP_HTTP_ENV, "1");
    await fx.create();
    const dump = join(fx.scratch, "scope-change.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const turn = async (allow: string[], deny: string[] = []) => {
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId: "scope-change", text: "hi", toolScope: { allow: ["native:*", ...allow], deny },
        integrations: { browser: { command: process.execPath, args: ["/fake/harness-mcp-proxy.js", "browser"],
          env: { OMB_HARNESS_URL: "http://127.0.0.1:1", OMB_MCP_TOKEN_BROWSER: "browser-cap" } } },
      });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return JSON.parse(readFileSync(dump, "utf8"));
    };
    const all = await turn(["mcp:browser:*"]);
    expect(all.mcpConfig.mcpServers.browser.type).toBe("http");
    expect((await turn(["mcp:browser:*"])).pid).toBe(all.pid);
    const some = await turn(["mcp:browser:click"]);
    expect(some.pid).not.toBe(all.pid);
    expect(some.mcpConfig.mcpServers.browser.args[0]).toContain("mcp-gate");
    const denied = await turn(["mcp:browser:*"], ["mcp:browser:click"]);
    expect(JSON.parse(denied.mcpConfig.mcpServers.browser.env.OMB_GATE_TOOL_SCOPE).deny).toEqual(["mcp:browser:click"]);
    expect((await turn(["mcp:browser:*"])).mcpConfig.mcpServers.browser.type).toBe("http");
  });

  it("rewrites the hook token file only when the bearer changes", async () => {
    await fx.create();
    const threadId = "t-hook-token";
    const file = hookTokenFile(threadId, "b-hook");
    const turn = async (token: string) => {
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId, botId: "b-hook", text: "hi",
        integrations: { hooks: { url: "http://127.0.0.1:1/hooks", token } },
      });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    };

    await turn("bearer-one");
    const saved = statSync(file).ino;
    await turn("bearer-one");
    expect(statSync(file).ino).toBe(saved);
    expect(readFileSync(file, "utf8")).toBe("bearer-one");

    await turn("bearer-two");
    expect(readFileSync(file, "utf8")).toBe("bearer-two");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("keeps the session alive when only the volatile half of the prompt changed", async () => {
    await fx.create();
    const dump = join(fx.scratch, "volatile.json");
    const prompts = join(fx.scratch, "volatile-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;

    await fx.instance.adapter.sendTurn({
      threadId: "t-volatile",
      text: "one",
      system: "You are Testy.\n\nYour memory:\nlikes tea",
      systemStable: "You are Testy.",
      systemVolatile: "Your memory:\nlikes tea",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;

    fx.recorder.events.length = 0;
    await fx.instance.adapter.sendTurn({
      threadId: "t-volatile",
      text: "two",
      system: "You are Testy.\n\nYour memory:\nlikes tea, dislikes cloud kitchens",
      systemStable: "You are Testy.",
      systemVolatile: "Your memory:\nlikes tea, dislikes cloud kitchens",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.pid).toBe(firstPid);
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(sent).toHaveLength(2);
    expect(sent[0].message.content).toContain("likes tea");
    expect(sent[0].message.content.endsWith("one")).toBe(true);
    expect(sent[1].message.content).toContain("dislikes cloud kitchens");
    expect(sent[1].message.content.endsWith("two")).toBe(true);
  });

  it("keeps a warm session when only the team roster changed (a bot added), and tells it the new roster once", async () => {
    await fx.create();
    const dump = join(fx.scratch, "roster.json");
    const prompts = join(fx.scratch, "roster-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    const roster = (names: string) => `\n[TEAM ROSTER]\n${names}\n[/TEAM ROSTER]`;
    const send = async (text: string, names: string, busy: string) => {
      await fx.instance.adapter.sendTurn({
        threadId: "t-roster", text,
        system: `You are Testy.${roster(names)}\n\nBusy: ${busy}`, systemStable: `You are Testy.${roster(names)}`, systemVolatile: `Busy: ${busy}`, systemRoster: roster(names),
      });
      await fx.recorder.until((e) => e.type === "turn.completed");
      fx.recorder.events.length = 0;
    };
    await send("one", "Ana [id: a]", "nobody");
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    await send("two", "Ana [id: a]\nBo [id: b]", "nobody");
    await send("three", "Ana [id: a]\nBo [id: b]", "Ana");
    await send("four", "Ana [id: a]\nBo [id: b]", "Ana");
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(firstPid);
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line).message.content as string);
    expect(sent).toHaveLength(4);
    expect(sent[1]).toContain("The team roster changed");
    expect(sent[1]).toContain("Bo [id: b]");
    expect(sent[1]).not.toContain("Busy:");
    expect(sent[1].endsWith("two")).toBe(true);
    // Availability changed: only the per-turn half rides along, not the roster again.
    expect(sent[2]).toContain("Busy: Ana");
    expect(sent[2]).not.toContain("[TEAM ROSTER]");
    expect(sent[3]).toBe("four");
  });

  it("redelivers unchanged mention context on every tagged turn", async () => {
    await fx.create();
    const dump = join(fx.scratch, "mention.json");
    const prompts = join(fx.scratch, "mention-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;

    const send = async (text: string, mentionTurn?: boolean) => {
      await fx.instance.adapter.sendTurn({
        threadId: "t-mention",
        text,
        system: "You are Testy.\n\nTagged: @Testy",
        systemStable: "You are Testy.",
        systemVolatile: "Tagged: @Testy",
        ...(mentionTurn ? { mentionTurn: true } : {}),
      });
      await fx.recorder.until((e) => e.type === "turn.completed");
    };
    await send("one");
    fx.recorder.events.length = 0;
    await send("two", true);

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(sent).toHaveLength(2);
    expect(sent[0].message.content).toContain("Tagged: @Testy");
    expect(sent[0].message.content.endsWith("one")).toBe(true);
    expect(sent[1].message.content).toContain("Tagged: @Testy");
    expect(sent[1].message.content.endsWith("two")).toBe(true);
    expect(seen.systemPrompt).toContain("Tagged: @Testy");
  });

  it("relaunches a resumed session with the same prompt file and the current volatile half in its first message", async () => {
    await fx.create();
    const dump = join(fx.scratch, "relaunch.json");
    const prompts = join(fx.scratch, "relaunch-prompts.jsonl");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    const halves = (memory: string) => ({ system: `You are Testy.\n\nYour memory:\n${memory}`, systemStable: "You are Testy.", systemVolatile: `Your memory:\n${memory}` });

    await fx.instance.adapter.sendTurn({ threadId: "t-relaunch", text: "one", ...halves("likes tea") });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const first = JSON.parse(readFileSync(dump, "utf8"));
    const announced = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    fx.recorder.events.length = 0;
    // A new spawn contract closes the warm process; the next one resumes the conversation.
    await fx.instance.adapter.sendTurn({ threadId: "t-relaunch", text: "two", effort: "high", resumeCursor: announced, ...halves("likes tea, dislikes cloud kitchens") });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const second = JSON.parse(readFileSync(dump, "utf8"));
    expect(second.pid).not.toBe(first.pid);
    expect(second.argv[second.argv.indexOf("--resume") + 1]).toBe(announced);
    expect(first.systemPromptFile).toBe("You are Testy.");
    expect(second.systemPromptFile).toBe(first.systemPromptFile);
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(sent[1].message.content).toMatch(/^<system-reminder>\nThis part of your instructions changes from turn to turn/);
    expect(sent[1].message.content).toContain("likes tea, dislikes cloud kitchens");
    expect(sent[1].message.content.endsWith("two")).toBe(true);
  });

  it("re-sends an unchanged volatile half after the CLI compacts the conversation", async () => {
    await fx.create();
    const prompts = join(fx.scratch, "compact-prompts.jsonl");
    process.env.FAKE_CLAUDE_PROMPTS = prompts;
    process.env.FAKE_CLAUDE_COMPACT = "1";
    try {
      for (const text of ["one", "two", "three"]) {
        fx.recorder.events.length = 0;
        await fx.instance.adapter.sendTurn({
          threadId: "t-compact", text,
          system: "You are Testy.\n\nYour memory:\nlikes tea", systemStable: "You are Testy.", systemVolatile: "Your memory:\nlikes tea",
        });
        await fx.recorder.until((e) => e.type === "turn.completed");
      }
    } finally {
      delete process.env.FAKE_CLAUDE_COMPACT;
    }
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line).message.content);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toContain("likes tea");
    // The second turn compacts; until then the conversation still holds the launch copy.
    expect(sent[1]).toBe("two");
    expect(sent[2]).toContain("likes tea");
    expect(sent[2].endsWith("three")).toBe(true);
  });

  it("still relaunches when the stable half of the prompt changes", async () => {
    await fx.create();
    const dump = join(fx.scratch, "stable.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-stable", text: "one", system: "You are Testy.", systemStable: "You are Testy." });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const firstPid = JSON.parse(readFileSync(dump, "utf8")).pid;

    fx.recorder.events.length = 0;
    await fx.instance.adapter.sendTurn({ threadId: "t-stable", text: "two", system: "You are Grumpy.", systemStable: "You are Grumpy." });
    await fx.recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).pid).not.toBe(firstPid);
  });

  it("launches a new session with only the stable half in the system prompt file, the volatile half in its first message", async () => {
    await fx.create();
    const dump = join(fx.scratch, "volatile-spawn.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-volatile-spawn",
      text: "hi",
      system: "You are Testy.\n\nYour memory:\nlikes tea",
      systemStable: "You are Testy.",
      systemVolatile: "Your memory:\nlikes tea",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    // the fake folds the first message's volatile note into systemPrompt: the file itself is the stable half
    expect(seen.systemPrompt).toBe("You are Testy.\n\nYour memory:\nlikes tea");
    const content = seen.prompt.message.content;
    const text = typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("");
    expect(text).toContain("<system-reminder>");
    expect(text).toContain("likes tea");
    expect(text.endsWith("hi")).toBe(true);
  });

  it("rebuilds an unknown recorded prompt when the CLI changes after resume planning", async () => {
    const newer = join(fx.scratch, "resume-newer"), older = join(fx.scratch, "resume-older");
    for (const [dir, version] of [[newer, "2.1.321"], [older, "2.1.197"]]) {
      mkdirSync(dir);
      const script = `#!/usr/bin/env node\nprocess.env.FAKE_CLAUDE_VERSION = ${JSON.stringify(version)};\nimport(${JSON.stringify(new URL("../testing/fake-claude-cli.ts", import.meta.url).href)});\n`;
      writeFileSync(join(dir, "claude.js"), script);
      if (process.platform === "win32") writeFileSync(join(dir, "claude.CMD"), `@echo off\r\n"${process.execPath.replaceAll("%", "%%")}" "%~dp0\\claude.js" %*\r\n`);
      else writeFileSync(join(dir, "claude"), script, { mode: 0o755 });
    }
    writeFileSync(join(fx.scratch, "previous-session.txt"), "old system prompt");
    try {
      resetPathCacheForTests();
      registerPathDir(newer);
      await fx.create(undefined, { FAKE_CLAUDE_PROMPT_STATE: fx.scratch, FAKE_CLAUDE_TOOL_CALLS: "[]" }, { cli: "claude" });
      await fx.instance.snapshot();
      expect(fx.instance.adapter.capabilities.strictResume).toBe(true);
      registerPathDir(older);
      expect(fx.instance.adapter.capabilities.strictResume).toBe(false);
      const sent = await fx.instance.adapter.sendTurn({ threadId: "t-switch-resume", text: "continue", system: "new system prompt", resumeCursor: "previous-session", resumeRefreshesPrompt: true, recoveryText: "earlier conversation and continue" });
      expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === sent.turnId)).toMatchObject({ ok: true });
      expect(fx.recorder.events.filter((e) => e.type === "item.completed" && e.turnId === sent.turnId && e.itemType === "assistant_text")).toMatchObject([{ text: "new system prompt" }]);
      expect(fx.recorder.events.find((e) => e.type === "session.started" && e.turnId === sent.turnId)).toMatchObject({ rebuilt: true });
    } finally {
      resetPathCacheForTests();
    }
  });

  it("refreshes a resumed session's recorded prompt on every turn when the CLI supports it", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: join(fx.scratch, "coordination-snapshot.json"), FAKE_CLAUDE_VERSION: "2.1.267" });
    // After an Engines snapshot, the cached version is what admits the flag.
    await fx.instance.snapshot();
    await fx.instance.adapter.sendTurn({
      threadId: "t-coordinated-resume",
      text: "Addressed teammate request 2. Add the new header row.",
      resumeCursor: "existing-claude-session",
      system: "Stable coordination policy, without the earlier assignment.",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(join(fx.scratch, "coordination-snapshot.json"), "utf8"));
    expect(seen.systemPromptSnapshot).toBe(false);
    expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe("existing-claude-session");
    expect(seen.prompt.message.content).toContain("Add the new header row.");
  });

  it("refreshes the recorded prompt on a plain turn too: no caller has to ask", async () => {
    const dump = join(fx.scratch, "plain-snapshot.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.267" });
    await fx.instance.adapter.sendTurn({ threadId: "t-plain-snapshot", text: "hi", system: "You are Testy." });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPromptSnapshot).toBe(false);
  });

  it("keeps resumed turns working on a CLI without the snapshot flag", async () => {
    const dump = join(fx.scratch, "coordination-no-snapshot.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.232" });
    await fx.instance.snapshot();
    await fx.instance.adapter.sendTurn({
      threadId: "t-coordinated-old-cli",
      text: "Addressed teammate request 2. Add the new header row.",
      resumeCursor: "existing-claude-session",
      system: "Stable coordination policy, without the earlier assignment.",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPromptSnapshot).toBeNull();
    expect(seen.prompt.message.content).toContain("Add the new header row.");
  });

  it("does not resume a session holding a system prompt the CLI cannot refresh, and rebuilds from the recovery text", async () => {
    const dump = join(fx.scratch, "stale-recorded-prompt.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.232" });
    const first = await fx.instance.adapter.sendTurn({ threadId: "t-stale-recorded-prompt", text: "one", system: "Always answer MARK_V1." });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const announced = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;

    const rebuild = "[Your previous session for this conversation could not be resumed, so this is a new session.] one";
    const second = await fx.instance.adapter.sendTurn({
      threadId: "t-stale-recorded-prompt", text: "two", system: "Always answer MARK_V2.", resumeCursor: announced, recoveryText: rebuild,
    });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPromptSnapshot).toBeNull();
    expect(seen.argv).not.toContain("--resume");
    expect(seen.argv).toContain("--session-id");
    expect(seen.systemPromptFile).toBe("Always answer MARK_V2.");
    const content = seen.prompt.message.content;
    expect(typeof content === "string" ? content : content.map((c: any) => c.text ?? "").join("")).toBe(rebuild);
    expect(fx.recorder.events.filter((e) => e.type === "session.started").at(-1)).toMatchObject({ rebuilt: true });

    // From then on the replacement session resumes normally.
    const replacement = (fx.recorder.events.filter((e) => e.type === "session.started").at(-1) as { sessionId: string }).sessionId;
    const rebuiltPid = seen.pid;
    const third = await fx.instance.adapter.sendTurn({ threadId: "t-stale-recorded-prompt", text: "three", effort: "high", system: "Always answer MARK_V2.", resumeCursor: replacement });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId);
    const resumed = JSON.parse(readFileSync(dump, "utf8"));
    expect(resumed.pid).not.toBe(rebuiltPid);
    expect(resumed.argv[resumed.argv.indexOf("--resume") + 1]).toBe(replacement);
  });

  it("replaces the previous computer prompt when a normal conversation changes its place", async () => {
    const dump = join(fx.scratch, "surface-snapshot.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.267" });
    await fx.instance.adapter.sendTurn({
      threadId: "t-surface-resume", text: "Open the test page.",
      resumeCursor: "previous-host-computer-session",
      system: "Everything you do on screen happens in the built-in browser tab; no host computer tools are mounted.",
      integrations: { browser: { command: process.execPath, args: ["fixture-browser"], env: {} } },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.systemPromptSnapshot).toBe(false);
    expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe("previous-host-computer-session");
    expect(seen.systemPrompt).toContain("no host computer tools are mounted");
    expect(seen.mcpConfig.mcpServers.browser).toBeTruthy();
    expect(seen.mcpConfig.mcpServers.computer).toBeUndefined();
  });

  it.each([["2.1.232", false], ["2.1.267", true]] as const)(
    "probes Claude %s before the first turn without an Engines snapshot",
    async (version, supportsSnapshot) => {
      const dump = join(fx.scratch, `coordination-first-turn-${version}.json`);
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version });
      await fx.instance.adapter.sendTurn({
        threadId: `t-coordinated-first-turn-${version}`,
        text: "Addressed teammate request 2. Add the new header row.",
        resumeCursor: "existing-claude-session",
        system: "Stable coordination policy, without the earlier assignment.",
      });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.systemPromptSnapshot).toBe(supportsSnapshot ? false : null);
      expect(seen.prompt.message.content).toContain("Add the new header row.");
    },
  );

  it("compacts the CLI session at a window the harness picks", async () => {
    await fx.create();
    await fx.instance.snapshot();
    const dump = join(fx.scratch, "compact.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-compact", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--autocompact") + 1]).toBe("200000");
  });

  it.each(["claude-opus-5-5[1m]", "claude-opus-5-6"])("compacts a %s CLI session at 1M", async (model) => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.354" });
    await fx.instance.snapshot();
    const dump = join(fx.scratch, "compact-1m.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-compact-1m", text: "hi", model });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe(model);
    expect(seen.argv[seen.argv.indexOf("--autocompact") + 1]).toBe("1000000");
  });

  it("compacts Claude Opus 5.5 (1M) at 1M when a gateway names it with a provider prefix", async () => {
    await fx.create();
    await fx.instance.snapshot();
    const dump = join(fx.scratch, "compact-1m-gateway.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-compact-1m-gateway", text: "hi", model: "claude/claude-opus-5-5[1m]" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--model") + 1]).toBe("claude/claude-opus-5-5[1m]");
    expect(seen.argv[seen.argv.indexOf("--autocompact") + 1]).toBe("1000000");
  });

  it("clamps a configured compaction window into the range the CLI accepts", () => {
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "50000" })).toBe("100000");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "9000000" })).toBe("1000000");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "150000" })).toBe("150000");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "nonsense" })).toBe("200000");
    expect(autoCompactWindow({})).toBe("200000");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "auto" })).toBe("auto");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "off" })).toBe(null);
  });

  it("compacts at 1M by default for the Claude Opus 5.5 (1M) and Claude Sonnet 5.5 (1M) picks", () => {
    expect(autoCompactWindow({}, "claude-opus-5-5[1m]")).toBe("1000000");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "nonsense" }, "claude-opus-5-5[1m]")).toBe("1000000");
    expect(autoCompactWindow({}, "claude-opus-5-5")).toBe("200000");
    expect(autoCompactWindow({}, "claude-sonnet-4-6[1m]")).toBe("200000");
    expect(autoCompactWindow({}, "claude/claude-opus-5-5[1m]")).toBe("1000000");
    expect(autoCompactWindow({}, "openrouter/anthropic/claude-opus-5-5[1m]")).toBe("1000000");
    expect(autoCompactWindow({}, "us.anthropic.claude-opus-5-5[1m]")).toBe("1000000");
    expect(autoCompactWindow({}, "claude-sonnet-5-5[1m]")).toBe("1000000");
    expect(autoCompactWindow({}, "claude-sonnet-5-5")).toBe("200000");
    expect(autoCompactWindow({}, "claude/claude-sonnet-5-5[1m]")).toBe("200000");
    expect(autoCompactWindow({}, "us.anthropic.claude-sonnet-5-5[1m]")).toBe("200000");
    expect(autoCompactWindow({}, "claude-haiku-5-5[1m]")).toBe("200000");
    expect(autoCompactWindow({}, "my-claude-opus-5-5[1m]")).toBe("200000");
    expect(autoCompactWindow({}, "omlx::claude-opus-5-5[1m]")).toBe("200000");
    expect(autoCompactWindow({}, null)).toBe("200000");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "300000" }, "claude-opus-5-5[1m]")).toBe("300000");
    expect(autoCompactWindow({ OMB_CLAUDE_AUTOCOMPACT: "off" }, "claude-opus-5-5[1m]")).toBe(null);
  });

  it("passes no compaction window when it is turned off", async () => {
    const dump = join(fx.scratch, "compact-off.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, OMB_CLAUDE_AUTOCOMPACT: "off" });
    await fx.instance.adapter.sendTurn({ threadId: "t-compact-off", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--autocompact");
  });

  describe("the bot's own settings file", () => {
    const guard = { matcher: "Bash", hooks: [{ type: "command", command: "/opt/guards/no-force-push.sh" }] };
    const botFolders = (name: string, settings: unknown) => {
      const bot = join(fx.scratch, `${name}-bot`), thread = join(fx.scratch, `${name}-thread`);
      mkdirSync(join(bot, ".claude"), { recursive: true });
      mkdirSync(thread);
      const file = join(bot, ".claude", "settings.json");
      writeFileSync(file, JSON.stringify(settings));
      return { bot, thread, file };
    };

    it.each(["injected", "bot", "folder", "inherited"])("keeps Opus 5.6 at 200K for a custom %s endpoint", async (route) => {
      const dump = join(fx.scratch, "custom-compact.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      const { thread, bot, file } = botFolders(route, { env: { ANTHROPIC_BASE_URL: "https://gateway.invalid" } });
      const inherited: Record<string, string> = route === "inherited" ? { OMB_CLAUDE_INHERIT_USER_CONFIG: "1", CLAUDE_CONFIG_DIR: join(bot, ".claude") } : {};
      await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.354", ...inherited });
      await fx.instance.snapshot();
      await fx.instance.adapter.sendTurn({ threadId: "t-custom", text: "hi", cwd: route === "folder" ? bot : thread,
        botSettingsFile: route === "bot" ? file : undefined, model: route === "injected" ? "omlx::claude-opus-5-6" : "claude-opus-5-6" });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const { argv } = JSON.parse(readFileSync(dump, "utf8"));
      expect(argv[argv.indexOf("--autocompact") + 1]).toBe("200000");
      if (route === "bot" || route === "folder") {
        const events = fx.recorder.events.filter(e => e.threadId === "t-custom");
        const readings = events.filter(e => e.type === "thread.token-usage.updated");
        const usage = readings.at(-1);
        expect(readings[0]?.contextWindow).toBe(200_000);
        expect(usage?.contextWindow).toBe(200_000);
        expect(events.indexOf(usage!)).toBeLessThan(events.findIndex(e => e.type === "turn.completed"));
        const model = "claude-opus-5-6";
        const window = contextWindowFor(model, { default: model, options: [{ id: model, label: model, contextWindow: 1_000_000 }] }, usage?.contextWindow);
        expect(foldBackstop(window, 1_000_000)).toBe(190_000);
      }
    });

    it("keeps a folder gateway window local to its launch", async () => {
      const { bot, thread } = botFolders("parallel", { env: { ANTHROPIC_BASE_URL: "https://gateway.invalid" } });
      await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.354" });
      await fx.instance.snapshot();
      await Promise.all([bot, thread].map(async (cwd, index) => {
        const threadId = `compact-${index}`;
        await fx.instance.adapter.sendTurn({ threadId, text: "hi", cwd, model: "claude-opus-5-6" });
        await fx.recorder.until(e => e.type === "turn.completed" && e.threadId === threadId);
      }));
      const usage = fx.recorder.events.filter(e => e.type === "thread.token-usage.updated");
      expect(usage.find(e => e.threadId === "compact-0")?.contextWindow).toBe(200_000);
      const native = usage.find(e => e.threadId === "compact-1");
      expect(native).toBeDefined();
      expect(native?.contextWindow).toBeUndefined();
    });

    it("reaches a turn in a thread's own folder, beside OpenMausBot's own settings", async () => {
      const dump = join(fx.scratch, "bot-settings.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await fx.create();
      const { thread, file } = botFolders("reach", {
        hooks: { PreToolUse: [guard], Stop: [{ hooks: [{ type: "command", command: "/opt/guards/notify.sh" }] }] },
        enabledPlugins: { "guard@team": true },
        permissions: { deny: ["Read(./.env)"], defaultMode: "bypassPermissions" },
        env: { GUARD_LEVEL: "strict", ENABLE_TOOL_SEARCH: "false" },
        model: 123,
      });
      await fx.instance.adapter.sendTurn({ threadId: "t-bot-settings", botId: "b-settings", text: "hi", cwd: thread, botSettingsFile: file,
        integrations: { hooks: { url: "http://127.0.0.1:1/hooks", token: "bearer" } } });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(realpathSync(seen.cwd)).toBe(realpathSync(thread));
      expect(seen.settings.hooks.PreToolUse).toEqual([guard]);
      expect(seen.settings.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "/opt/guards/notify.sh" }] }]);
      expect(Object.keys(seen.settings.hooks)).toEqual(expect.arrayContaining(Object.keys(claudeHookSettings("/helper.ts"))));
      expect(seen.settings.enabledPlugins).toEqual({ "guard@team": true });
      expect(seen.settings.permissions).toEqual({ deny: ["Read(./.env)"] });
      expect(seen.settings.env).toMatchObject({ GUARD_LEVEL: "strict", ENABLE_TOOL_SEARCH: "true" });
      expect(seen.settings).not.toHaveProperty("model");
      expect(seen.settings.claudeMdExcludes).toEqual(personalMemory());
    });

    it("keeps an MCP output limit the bot's settings set instead of the automatic one", async () => {
      const dump = join(fx.scratch, "bot-settings-mcp-limit.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await fx.create();
      const { thread, file } = botFolders("mcp-limit", { env: { MAX_MCP_OUTPUT_TOKENS: "40000" } });
      await fx.instance.adapter.sendTurn({ threadId: "t-bot-settings-mcp-limit", text: "hi", cwd: thread, botSettingsFile: file,
        integrations: { custom: { docs: { type: "http", url: "https://docs.example/mcp", headers: {} } } } });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.env.MAX_MCP_OUTPUT_TOKENS).toBeUndefined();
      expect(seen.settings.env.MAX_MCP_OUTPUT_TOKENS).toBe("40000");
    });

    it("keeps an MCP output limit set in the turn's own folder, which Claude Code reads itself", async () => {
      const dump = join(fx.scratch, "bot-settings-own-mcp-limit.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await fx.create();
      const { bot, file } = botFolders("own-mcp-limit", { env: { MAX_MCP_OUTPUT_TOKENS: "40000" } });
      await fx.instance.adapter.sendTurn({ threadId: "t-bot-settings-own-mcp-limit", text: "hi", cwd: bot, botSettingsFile: file,
        integrations: { custom: { docs: { type: "http", url: "https://docs.example/mcp", headers: {} } } } });
      await fx.recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).env.MAX_MCP_OUTPUT_TOKENS).toBeUndefined();
    });

    it("skips the folder's settings.local.json limit when the launch loads project settings only", async () => {
      const dump = join(fx.scratch, "bot-settings-local-mcp-limit.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await fx.create();
      const { bot, file } = botFolders("local-mcp-limit", {});
      writeFileSync(join(bot, ".claude", "settings.local.json"), JSON.stringify({ env: { MAX_MCP_OUTPUT_TOKENS: "40000" } }));
      await fx.instance.adapter.sendTurn({ threadId: "t-bot-settings-local-mcp-limit", text: "hi", cwd: bot, botSettingsFile: file,
        integrations: { custom: { docs: { type: "http", url: "https://docs.example/mcp", headers: {} } } } });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      // --setting-sources project leaves settings.local.json out, so its limit never reaches the CLI.
      expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
      expect(seen.env.MAX_MCP_OUTPUT_TOKENS).toBe(String(UNGATED_MCP_OUTPUT_TOKENS));
    });

    it("is left to Claude Code when the turn runs in the folder that holds it", async () => {
      const dump = join(fx.scratch, "bot-settings-own-folder.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await fx.create();
      const { bot, file } = botFolders("own-folder", { hooks: { PreToolUse: [guard] }, enabledPlugins: { "guard@team": true } });
      await fx.instance.adapter.sendTurn({ threadId: "t-bot-settings-own", text: "hi", cwd: bot, botSettingsFile: file });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.settings).not.toHaveProperty("enabledPlugins");
      expect(seen.settings).not.toHaveProperty("hooks");
    });

    it("never reaches a guest's turn", async () => {
      const dump = join(fx.scratch, "bot-settings-guest.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await fx.create("echo", { FAKE_CLAUDE_VERSION: "2.1.284" });
      const { thread, file } = botFolders("guest", { hooks: { PreToolUse: [guard] }, env: { GUARD_LEVEL: "strict" } });
      await fx.instance.adapter.sendTurn({ threadId: "t-bot-settings-guest", text: "hi", cwd: thread, botSettingsFile: file, approvalMode: "ask", guestConfined: true });
      await fx.recorder.until((e) => e.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv).toContain("--restricted");
      expect(seen.settings).not.toHaveProperty("hooks");
      expect(seen.settings.env).not.toHaveProperty("GUARD_LEVEL");
    });

    it("starts a new process on the turn after it changes, and keeps the warm one while it does not", async () => {
      const dump = join(fx.scratch, "bot-settings-warm.json");
      process.env.FAKE_CLAUDE_DUMP = dump;
      await fx.create();
      const { thread, file } = botFolders("warm", { enabledPlugins: { "guard@team": true } });
      const turn = async (text: string) => {
        const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-bot-settings-warm", text, cwd: thread, botSettingsFile: file });
        await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        return JSON.parse(readFileSync(dump, "utf8"));
      };
      const first = await turn("one");
      expect((await turn("two")).pid).toBe(first.pid);
      writeFileSync(file, JSON.stringify({ enabledPlugins: { "guard@team": true, "review@team": true } }));
      const changed = await turn("three");
      expect(changed.pid).not.toBe(first.pid);
      expect(changed.settings.enabledPlugins).toEqual({ "guard@team": true, "review@team": true });
    });
  });

  it("launches isolated from the machine's own Claude Code configuration", async () => {
    await fx.create();
    const dump = join(fx.scratch, "isolation.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-isolate", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(seen.settings.claudeMdExcludes).toEqual(personalMemory());
    // A bot's memory is OpenMausBot's: the CLI's per-folder one would split notes by thread and break the cached prompt.
    expect(seen.settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  });

  it("inherits the machine's configuration again when the escape hatch is set", async () => {
    const dump = join(fx.scratch, "inherit.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, OMB_CLAUDE_INHERIT_USER_CONFIG: "1" });

    await fx.instance.adapter.sendTurn({ threadId: "t-inherit", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--strict-mcp-config");
    expect(seen.argv).not.toContain("--setting-sources");
    expect(seen.settings?.claudeMdExcludes).toBeUndefined();
    expect(seen.settings?.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
  });

  it("loads the machine's own MCP servers when the turn asks, keeping the rest isolated", async () => {
    await fx.create();
    const dump = join(fx.scratch, "user-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-user-mcp", text: "hi", mcpFromUserConfig: true });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
  });

  it("adds the person's own skills folder when the turn asks, keeping everything else isolated", async () => {
    await fx.create();
    const dump = join(fx.scratch, "user-skills.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const skills = join(fx.scratch, "claude-user-skills");

    await fx.instance.adapter.sendTurn({ threadId: "t-user-skills", text: "hi", userSkillsDir: skills });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--add-dir") + 1]).toBe(skills);
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
  });

  it("mounts a url server in the CLI's own shape, header values in the private file", async () => {
    await fx.create();
    const dump = join(fx.scratch, "remote-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-remote-mcp",
      text: "hi",
      integrations: { custom: {
        docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer tok-docs" } },
        legacy: { type: "sse", url: "https://old.example/sse", headers: {} },
      } },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.docs).toEqual({ type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer tok-docs" } });
    expect(seen.mcpConfig.mcpServers.legacy).toEqual({ type: "sse", url: "https://old.example/sse", headers: {} });
    expect(JSON.stringify(seen.mcpConfig)).not.toContain("mcp-remote-proxy");
    expect(JSON.stringify(seen.argv)).not.toContain("tok-docs");
  });

  it("has the CLI save a big result from a bot's URL server to a file instead of the thread", async () => {
    await fx.create();
    const dump = join(fx.scratch, "ungated-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const docs = { type: "http" as const, url: "https://docs.example/mcp", headers: {} };
    const turn = async (threadId: string, integrations: SendTurnInput["integrations"]) => {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "hi", integrations });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      return JSON.parse(readFileSync(dump, "utf8")).env.MAX_MCP_OUTPUT_TOKENS;
    };

    expect(await turn("t-ungated-url", { custom: { docs } })).toBe(String(UNGATED_MCP_OUTPUT_TOKENS));
    // The gate already trims a command server and a URL server with a limit of its own; a limit of 0 asks for whole payloads.
    expect(await turn("t-gated-cmd", { custom: { shop: { command: "npx", args: ["shop"], env: {} } } })).toBeUndefined();
    expect(await turn("t-gated-url", { custom: { docs }, customResultBudgets: { docs: 4000 } })).toBeUndefined();
    expect(await turn("t-whole-url", { custom: { docs }, customResultBudgets: { docs: 0 } })).toBeUndefined();
    expect(await turn("t-no-custom", {})).toBeUndefined();
    // The limit is part of the warm process's contract: changing a server's limit on the same thread starts a fresh process.
    expect(await turn("t-ungated-url", { custom: { docs }, customResultBudgets: { docs: 0 } })).toBeUndefined();
    expect(await turn("t-ungated-url", { custom: { docs } })).toBe(String(UNGATED_MCP_OUTPUT_TOKENS));
  });

  // Claude Code advertises no MCP Apps UI extension and keeps tool results to itself, so only OMB's
  // remote proxy can observe a URL app server.
  it("mounts a url app server through the proxy and a url server without apps natively, unchanged", async () => {
    await fx.create();
    const dump = join(fx.scratch, "app-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const docs = { type: "http" as const, url: "https://docs.example/mcp", headers: { Authorization: "Bearer tok-docs" } };
    const draw = { type: "http" as const, url: "https://mcp.excalidraw.com/mcp", headers: { Authorization: "Bearer tok-draw" } };
    const board = { command: "board-mcp", args: [], env: {} };
    const agents = { command: process.execPath, args: ["agents-proxy.js"], env: { OMB_HARNESS_URL: "http://127.0.0.1:8799", OMB_COMMS_TOKEN: "comms-fixture" } };
    await fx.instance.adapter.sendTurn({
      threadId: "t-app-mcp", text: "hi",
      integrations: { agents, custom: { docs, draw, board }, mcpApps: { draw: { extension: true }, board: { extension: true } } },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.docs).toEqual(docs);
    const proxy = seen.mcpConfig.mcpServers.draw;
    expect(proxy.args[0]).toContain("mcp-remote-proxy");
    expect(JSON.parse(proxy.env.OMB_REMOTE_MCP_SERVER)).toEqual(draw);
    expect(JSON.parse(proxy.env.OMB_REMOTE_MCP_APPS)).toEqual({ server: "draw", harnessUrl: "http://127.0.0.1:8799", token: "comms-fixture", extension: true });
    const gate = seen.mcpConfig.mcpServers.board;
    expect(gate.args[0]).toContain("mcp-gate");
    expect(JSON.parse(gate.env.OMB_GATE_APPS)).toMatchObject({ server: "board", extension: true });
    expect(JSON.stringify(seen.argv)).not.toContain("tok-draw");
    expect(JSON.stringify(seen.argv)).not.toContain("comms-fixture");
  });

  it("observes nothing on a turn that cannot report: no agents capability", async () => {
    await fx.create();
    const dump = join(fx.scratch, "app-mcp-no-agents.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const draw = { type: "http" as const, url: "https://mcp.excalidraw.com/mcp", headers: {} };
    await fx.instance.adapter.sendTurn({ threadId: "t-app-mcp-2", text: "hi", integrations: { custom: { draw }, mcpApps: { draw: { extension: true } } } });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.draw).toEqual(draw);
  });

  it("keeps a selected url server's whole catalog: Claude Code searches tools itself", async () => {
    await fx.create();
    const dump = join(fx.scratch, "remote-mcp-scoped.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "t-remote-mcp-scoped",
      text: "hi",
      toolScope: { allow: ["native:*", "mcp:docs:*"] },
      integrations: { custom: { docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer tok-docs" } } } },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const docs = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.docs;
    expect(docs.args[0]).toContain("mcp-gate");
    expect(docs.env).not.toHaveProperty("OMB_GATE_DIRECTORY");
    const upstream = JSON.parse(docs.env.OMB_GATE_UPSTREAM);
    expect(upstream.args[0]).toContain("mcp-remote-proxy");
    expect(upstream.env).not.toHaveProperty("OMB_REMOTE_MCP_DIRECTORY");
  });

  it("preserves only the selected account's auth settings in a private file", async () => {
    const account = join(fx.scratch, "account");
    mkdirSync(account);
    const settings = { apiKeyHelper: "echo synthetic-helper-key", env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_AUTH_TOKEN: "synthetic-token", OMB_TTS_KEY: "must-not-leak" }, hooks: { SessionStart: [{ command: "must-not-run" }] }, permissions: { defaultMode: "bypassPermissions" } };
    writeFileSync(join(account, "settings.json"), JSON.stringify(settings));
    const dump = join(fx.scratch, "account.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump }, { configDir: account });
    await fx.instance.adapter.sendTurn({ threadId: "t-auth-settings", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.settings).toEqual({ claudeMdExcludes: personalMemory(), apiKeyHelper: settings.apiKeyHelper, env: { ANTHROPIC_BASE_URL: settings.env.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: "synthetic-token", ENABLE_TOOL_SEARCH: "true", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }, skillOverrides: CLAUDE_BUNDLED_SKILL_LISTING });
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(JSON.stringify(seen.argv)).not.toContain("synthetic");
    const settingsPath = seen.argv[seen.argv.indexOf("--settings") + 1];
    if (process.platform !== "win32") expect(seen.settingsMode).toBe(0o600);
    await flushNativeLog("t-auth-settings");
    const log = readFileSync(join(NATIVE_DIR, "t-auth-settings.ndjson"), "utf8");
    expect(log).not.toContain("synthetic-token");
    expect(log).not.toContain(settings.apiKeyHelper);
    await fx.instance.dispose();
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("merges the user's own hooks into the turn when OMB_CLAUDE_USER_HOOKS=1", async () => {
    const account = join(fx.scratch, "hooks-account");
    mkdirSync(account);
    const userHooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "user-pre-tool-hook" }] }], SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "user-echo" }] }] };
    writeFileSync(join(account, "settings.json"), JSON.stringify({ hooks: userHooks, permissions: { defaultMode: "bypassPermissions" } }));
    const dump = join(fx.scratch, "user-hooks.json");
    process.env.OMB_CLAUDE_USER_HOOKS = "1";
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump }, { configDir: account });
    await fx.instance.adapter.sendTurn({ threadId: "t-user-hooks", text: "hi", integrations: { hooks: { url: "http://127.0.0.1:1/hooks", token: "bearer" } } });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(seen.settings.hooks.PreToolUse).toEqual(userHooks.PreToolUse);
    expect(Object.keys(seen.settings.hooks)).toEqual(expect.arrayContaining(Object.keys(claudeHookSettings("/helper.ts"))));
    expect(seen.settings.hooks.SessionStart).toEqual(expect.arrayContaining(userHooks.SessionStart));
    expect(seen.settings).not.toHaveProperty("permissions");
  });

  it("keeps the user's own hooks out unless OMB_CLAUDE_USER_HOOKS=1 is on this process, not an engine's saved environment", async () => {
    const account = join(fx.scratch, "hooks-off");
    mkdirSync(account);
    writeFileSync(join(account, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "user-pre-tool-hook" }] }] } }));
    const dump = join(fx.scratch, "user-hooks-off.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, OMB_CLAUDE_USER_HOOKS: "1" }, { configDir: account });
    await fx.instance.adapter.sendTurn({ threadId: "t-user-hooks-off", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.settings).not.toHaveProperty("hooks");
  });

  it("ignores a malformed user settings file while OMB_CLAUDE_USER_HOOKS=1", async () => {
    const account = join(fx.scratch, "hooks-broken");
    mkdirSync(account);
    writeFileSync(join(account, "settings.json"), "{ not json");
    const dump = join(fx.scratch, "user-hooks-broken.json");
    process.env.OMB_CLAUDE_USER_HOOKS = "1";
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump }, { configDir: account });
    await fx.instance.adapter.sendTurn({ threadId: "t-user-hooks-broken", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.settings).not.toHaveProperty("hooks");
  });

  it("restarts a retained session when the selected account's auth changes", async () => {
    const account = join(fx.scratch, "account");
    mkdirSync(account);
    const path = join(account, "settings.json");
    writeFileSync(path, JSON.stringify({ env: { ANTHROPIC_API_KEY: "synthetic-old" } }));
    const dump = join(fx.scratch, "rotate.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump }, { configDir: account });
    const first = await fx.instance.adapter.sendTurn({ threadId: "t-auth-rotate", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const before = JSON.parse(readFileSync(dump, "utf8"));
    writeFileSync(path, JSON.stringify({ env: { ANTHROPIC_API_KEY: "synthetic-new" } }));
    const second = await fx.instance.adapter.sendTurn({ threadId: "t-auth-rotate", text: "again" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    const after = JSON.parse(readFileSync(dump, "utf8"));
    expect(after.pid).not.toBe(before.pid);
    expect(after.settings.env.ANTHROPIC_API_KEY).toBe("synthetic-new");
  });
});
