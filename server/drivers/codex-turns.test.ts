// Codex turns on the fake CLI, part 1; the fixture is server/testing/codex-driver-turns.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DATA_DIR, NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { parseToml } from "../toml-lite.ts";
import { TEAM_TOOLS_FAILED } from "./team-tools.ts";
import { unsupportedCallsNotice } from "./codex-unsupported-calls.ts";
import { instructionsOverflowNotice } from "../resume-recovery.ts";
import * as procs from "../procs.ts";
import { CONTROL_PLANE_FIXTURE, FAKE_CLI, codexSandboxSuffix, processIsAlive, useCodexTurns } from "../testing/codex-driver-turns.ts";
import { botBox } from "../bot-box/box.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));
describe("CodexDriver turns (fake app-server)", () => {
  const fx = useCodexTurns();

  it("keeps the failure receipt before shortening output and on declined MCP calls", async () => {
    const cli = join(fx.scratch, "receipt-cli.ts");
    const output = JSON.stringify({ padding: "x".repeat(300_000), status: "source_unavailable" });
    writeFileSync(cli, readFileSync(FAKE_CLI, "utf8").replace('aggregatedOutput: "README.md\\nAPI_KEY=codex-output-secret"', `aggregatedOutput: ${JSON.stringify(output)}`)
      .replace('type: "webSearch", status: "completed"', 'type: "mcpToolCall", status: "declined", result: {result:"partial"}'), { mode: 0o755 });
    await fx.create({ cli });
    await fx.instance.adapter.sendTurn({ threadId: "receipt", text: "lookup" });
    await fx.recorder.until(event => event.type === "turn.completed");
    expect(fx.recorder.events.filter(event => event.type === "item.completed" && event.itemType === "tool"))
      .toMatchObject([{ ok: true, resultReceipt: "failed", output: expect.stringContaining("large content omitted") }, { ok: false, resultReceipt: "failed" }]);
  });

  it("says once when its team tools did not start", async () => {
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_FAILED: "agents" } });
    await fx.instance.adapter.sendTurn({ threadId: "team-tools", text: "Fixture" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "runtime.notice").map((e) => (e as { message: string }).message)).toEqual([TEAM_TOOLS_FAILED]);
  });

  it("says at the turn's end which of the person's servers it could not start, by their own names", async () => {
    const wiki = { type: "http" as const, url: "http://127.0.0.1:9/mcp", headers: {} };
    for (const [failed, mcpFailed] of [["wiki", ["wiki"]], ["agents", undefined]] as const) {
      await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_FAILED: failed } });
      await fx.instance.adapter.sendTurn({ threadId: `failed-${failed}`, text: "Fixture", integrations: { custom: { wiki } } });
      const done = await fx.recorder.until((event) => event.type === "turn.completed");
      expect(done).toMatchObject(mcpFailed ? { ok: false, stopReason: "mcp_startup_failed" } : { ok: true });
      expect((done as { mcpFailed?: string[] }).mcpFailed).toEqual(mcpFailed);
    }
  });

  it("names the right server when one was moved aside to a name another one has", async () => {
    const wiki = { type: "http" as const, url: "http://127.0.0.1:9/mcp", headers: {} };
    const codexHome = join(fx.scratch, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.wiki]\ncommand = "wiki-of-codex"\n');
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: codexHome, FAKE_CODEX_MCP_FAILED: "wiki_openmausbot" } });
    await fx.instance.adapter.sendTurn({ threadId: "failed-moved", text: "Fixture", integrations: { custom: { wiki, wiki_openmausbot: wiki } } });
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "mcp_startup_failed", mcpFailed: ["wiki"] });
  });

  const startupMounts = {
    composio: { command: process.execPath, args: ["connector-proxy.js"], env: {} },
    agents: { command: process.execPath, args: ["agents-proxy.js"], env: {} },
  };

  it("starts a new thread's turn only once the MCP servers it mounted finished starting", async () => {
    const dump = join(fx.scratch, "mcp-ready.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_READY_MS: "400", FAKE_CODEX_MCP_STAGGER: "1" } });
    await fx.instance.adapter.sendTurn({ threadId: "mcp-ready", text: "Fixture", integrations: startupMounts });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain(`mcp_servers.openmausbot_connectors.command=${JSON.stringify(process.execPath)}`);
    expect(seen.mcpReadyAtTurnStart).toBe(true);
    expect(fx.recorder.events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("refuses enabled mounts immediately when Codex cannot report readiness", async () => {
    const dump = join(fx.scratch, "mcp-old.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_USER_AGENT: "codex_cli_rs/0.116.0", FAKE_CODEX_MCP_READY_MS: "600000" } });
    await fx.instance.adapter.sendTurn({ threadId: "mcp-old", text: "Fixture", integrations: startupMounts });
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "mcp_startup_unsupported" });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.map((call: { method: string }) => call.method)).not.toContain("turn/start");
  });

  it("still runs on older Codex when every selected mount is disabled", async () => {
    await fx.create({ environment: { FAKE_CODEX_USER_AGENT: "codex_cli_rs/0.116.0", FAKE_CODEX_MCP_CONFIG: JSON.stringify({ agents: { enabled: false } }) } });
    await fx.instance.adapter.sendTurn({ threadId: "mcp-disabled", text: "Fixture", integrations: { agents: startupMounts.agents } });
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it.each(["failed", "cancelled"])("never submits the prompt when a required server reports %s", async (status) => {
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "startup.json");
    await fx.create({ environment: { [`FAKE_CODEX_MCP_${status.toUpperCase()}`]: "openmausbot_connectors" } });
    await fx.instance.adapter.sendTurn({ threadId: "mcp-blocked", text: "Fixture", integrations: startupMounts });
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: `mcp_startup_${status}` });
    expect(fx.recorder.events.filter((event) => event.type === "runtime.error")).toMatchObject([{ unsent: true, message: expect.stringContaining("openmausbot_connectors") }]);
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.map((call: { method: string }) => call.method)).not.toContain("turn/start");
  });

  it("waits for the MCP servers of a resumed thread too", async () => {
    const dump = join(fx.scratch, "mcp-ready-resume.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_READY_MS: "400" } });
    await fx.instance.adapter.sendTurn({ threadId: "mcp-ready-resume", text: "Continue", resumeCursor: "codex-thread-1", integrations: startupMounts });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.map((call: { method: string }) => call.method)).toContain("thread/resume");
    expect(seen.mcpReadyAtTurnStart).toBe(true);
  });

  it("times out on a fresh mount even when its previous process reported ready for the same thread and name", async () => {
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "mcp-timeout.json");
    await fx.create({ mode: "resume" });
    const turn = { threadId: "mcp-timeout", text: "Fixture", integrations: startupMounts };
    await fx.instance.adapter.sendTurn(turn);
    expect(await fx.recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    const first = JSON.parse(readFileSync(dump, "utf8"));
    fx.recorder.events.length = 0;
    vi.stubEnv("FAKE_CODEX_MCP_READY_MS", "600000");
    const unsubscribe = fx.instance.adapter.onEvent(event => {
      if (event.type === "session.started") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    try {
      await fx.instance.adapter.sendTurn({ ...turn, resumeCursor: "codex-thread-1" });
      await fx.recorder.until(event => event.type === "session.started");
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
      unsubscribe();
    }
    expect(await fx.recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "mcp_startup_timeout" });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.pid).not.toBe(first.pid);
    expect(seen.calls.map((call: { method: string }) => call.method)).toContain("thread/resume");
    expect(seen.calls.map((call: { method: string }) => call.method)).not.toContain("turn/start");
  });

  it("honors a waited mount's startup_timeout_sec above 30s before timing out", async () => {
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "mcp-long-timeout.json");
    await fx.create({
      environment: {
        FAKE_CODEX_MCP_CONFIG: JSON.stringify({ agents: { command: process.execPath, startup_timeout_sec: 45 } }),
        FAKE_CODEX_MCP_READY_MS: "600000",
      },
    });
    const unsubscribe = fx.instance.adapter.onEvent((event) => {
      if (event.type === "session.started") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    try {
      await fx.instance.adapter.sendTurn({ threadId: "mcp-long-timeout", text: "Fixture", integrations: { agents: startupMounts.agents } });
      await fx.recorder.until((event) => event.type === "session.started");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fx.recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
      await vi.advanceTimersByTimeAsync(15_000);
    } finally {
      vi.useRealTimers();
      unsubscribe();
    }
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "mcp_startup_timeout" });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.map((call: { method: string }) => call.method)).not.toContain("turn/start");
  });

  it("rechecks a mount before retrying a rejected turn/start with legacy permissions", async () => {
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "mcp-fallback.json");
    await fx.create({ mode: "config-profile", environment: { FAKE_CODEX_MCP_ON_FALLBACK: "agents" } });
    await fx.instance.adapter.sendTurn({ threadId: "mcp-fallback", text: "Fixture", integrations: startupMounts, approvalMode: "custom" });
    expect(await fx.recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "mcp_startup_cancelled" });
    expect(fx.recorder.events.find(event => event.type === "runtime.error")).not.toHaveProperty("unsent");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.filter((call: { method: string }) => call.method === "turn/start")).toHaveLength(1);
  });

  it("resumes a thread without asking Codex for its past turns", async () => {
    const dump = join(fx.scratch, "resume-exclude-turns.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    await fx.instance.adapter.sendTurn({ threadId: "resume-exclude-turns", text: "Continue", resumeCursor: "codex-thread-1" });
    expect(await fx.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.find((call: { method: string }) => call.method === "thread/resume").params.excludeTurns).toBe(true);
  });

  it("stops a turn still waiting for its MCP servers without starting it", async () => {
    mkdirSync(NATIVE_DIR, { recursive: true });
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_READY_MS: "600000" } });
    await fx.instance.adapter.sendTurn({ threadId: "mcp-stop", text: "Fixture", integrations: startupMounts });
    await fx.recorder.until((event) => event.type === "session.started");
    await fx.instance.adapter.interruptTurn("mcp-stop");
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "interrupted" });
    await flushNativeLog("mcp-stop");
    const sent = readFileSync(join(NATIVE_DIR, "mcp-stop.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => entry.dir === "out").map((entry) => entry.msg?.method);
    expect(sent).toContain("thread/start");
    expect(sent).not.toContain("turn/start");
  });

  it("says which tool calls codex refused as unsupported this turn, and not the ones from earlier turns", async () => {
    const rollout = join(fx.scratch, "rollout.jsonl");
    // An earlier turn's refusal is already in the rollout: it was reported then.
    writeFileSync(rollout, `${JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "old", output: "unsupported call: coordinate_bots" } })}\n`);
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_ROLLOUT: rollout } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let warned: string[];
    try {
      await fx.instance.adapter.sendTurn({ threadId: "unsupported-call", text: "Fixture" });
      await fx.recorder.until((event) => event.type === "turn.completed");
      warned = warn.mock.calls.map((call) => String(call[0]));
    } finally {
      warn.mockRestore();
    }
    expect(fx.recorder.events.filter((e) => e.type === "runtime.notice").map((e) => (e as { message: string }).message)).toEqual([unsupportedCallsNotice(["retry_thread"])]);
    expect(warned).toContain("[codex] unsupported tool call (provider dropped the MCP namespace): retry_thread");
  });

  it("refuses native selection before a Codex prompt, including resumed Full-access turns", async () => {
    const dump = join(fx.scratch, "scope-refused.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ fullAuto: true, environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    await expect(fx.instance.adapter.sendTurn({ threadId: "scope-refused", text: "Must not run", resumeCursor: "old-session", approvalMode: "full", toolScope: { allow: [] } })).rejects.toThrow(/native tool selection.*not supported/i);
    expect(existsSync(dump)).toBe(false);
  });

  it("switches a bot's native skills off by path, and still runs its turn while its switches can't be read", async () => {
    const dump = join(fx.scratch, "skills-off.json"); process.env.FAKE_CODEX_DUMP = dump;
    const skill = join(fx.scratch, ".agents", "skills", "pdf", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true }); writeFileSync(skill, "---\nname: pdf\ndescription: PDFs.\n---\nSteps.\n");
    const choices = join(DATA_DIR, "skill-state", "codex-skills-off", "native-skills.json");
    mkdirSync(dirname(choices), { recursive: true }); writeFileSync(choices, JSON.stringify({ off: ["pdf"] }));
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    await fx.instance.adapter.sendTurn({ threadId: "skills-off", botId: "codex-skills-off", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const skillsConfig = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as { argv: string[] }).argv.find((arg) => arg.startsWith("skills.config=")) ?? "";
    expect(skillsConfig(dump)).toContain(`{path=${JSON.stringify(skill)},enabled=false}`);
    expect(skillsConfig(dump)).not.toContain("name=");

    writeFileSync(choices, "{\"off\": [");
    const damaged = join(fx.scratch, "skills-unreadable.json"); process.env.FAKE_CODEX_DUMP = damaged;
    fx.recorder.events.length = 0;
    await fx.instance.adapter.sendTurn({ threadId: "skills-unreadable", botId: "codex-skills-off", text: "hi" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    expect(skillsConfig(damaged)).toBe("");
  });

  it("rebuilds a bot's native skill switches for each relaunch, and keeps going if they turn unreadable", async () => {
    const skill = join(fx.scratch, ".agents", "skills", "pdf", "SKILL.md");
    const choices = join(DATA_DIR, "skill-state", "codex-skills-retry", "native-skills.json");
    mkdirSync(dirname(choices), { recursive: true }); writeFileSync(choices, JSON.stringify({ off: ["pdf"] }));
    Object.assign(process.env, { FAKE_CODEX_TRANSIENTS: "1", FAKE_CODEX_RETRY_SCALE: "0.001", FAKE_CODEX_STATE: join(fx.scratch, "skills-retry-launches"), FAKE_CODEX_DUMP: join(fx.scratch, "skills-retry.json") });
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    const unsubscribe = fx.instance.adapter.onEvent((event) => {
      if (event.type !== "turn.retrying") return;
      mkdirSync(dirname(skill), { recursive: true }); writeFileSync(skill, "---\nname: pdf\ndescription: PDFs.\n---\nSteps.\n");
    });
    await fx.instance.adapter.sendTurn({ threadId: "skills-retry", botId: "codex-skills-retry", text: "hi" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed", 15_000)).resolves.toMatchObject({ ok: true });
    unsubscribe();
    expect(readFileSync(join(fx.scratch, "skills-retry-launches"), "utf8")).toBe("2");
    expect((JSON.parse(readFileSync(join(fx.scratch, "skills-retry.json"), "utf8")) as { argv: string[] }).argv.join(" ")).toContain(JSON.stringify(skill));

    fx.recorder.events.length = 0;
    process.env.FAKE_CODEX_STATE = join(fx.scratch, "skills-retry-damaged");
    const damage = fx.instance.adapter.onEvent((event) => { if (event.type === "turn.retrying") writeFileSync(choices, "{"); });
    await fx.instance.adapter.sendTurn({ threadId: "skills-retry-damaged", botId: "codex-skills-retry", text: "hi" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed", 15_000)).resolves.toMatchObject({ ok: true });
    damage();
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    expect(readFileSync(join(fx.scratch, "skills-retry-damaged"), "utf8")).toBe("2");
  }, 30_000);

  it("gates raw custom identities before mount renaming and disables ambient MCP servers", async () => {
    const dump = join(fx.scratch, "scope-mcp.json"); process.env.FAKE_CODEX_DUMP = dump;
    mkdirSync(join(fx.scratch, ".codex")); writeFileSync(join(fx.scratch, ".codex/config.toml"), '[mcp_servers.notes]\nurl="https://example.test/ambient"\n');
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_OVERRIDES: "1" } });
    await fx.instance.adapter.sendTurn({ threadId: "scope-mcp", text: "Fixture", toolScope: { allow: ["native:*", "mcp:notes:read"] }, integrations: { custom: { notes: { type: "sse", url: "https://example.test/notes", headers: {} } } } });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("mcp_servers.notes.enabled=false");
    expect(JSON.stringify(seen.argv)).toContain("OMB_GATE_CONFIG_");
    expect(JSON.stringify(seen.argv)).not.toContain("https://example.test/notes");
    const before = seen.calls.filter((call: { method: string }) => call.method === "turn/start").length;
    expect(before).toBe(1);
    expect(Object.keys(seen.calls.find((call: { method: string }) => call.method === "thread/start").params.config.mcp_servers)).toEqual(["notes_openmausbot"]);
    expect(seen.calls.find((call: { method: string }) => call.method === "thread/start").params.config.mcp_servers.notes_openmausbot.default_tools_approval_mode).toBe("prompt");
    fx.recorder.events.length = 0;
    await fx.instance.adapter.sendTurn({ threadId: "scope-mcp", text: "Continue", resumeCursor: "old-session", toolScope: { allow: ["native:*", "mcp:notes:read"] }, integrations: { custom: { notes: { type: "sse", url: "https://example.test/notes", headers: {} } } } });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const restored = JSON.parse(readFileSync(dump, "utf8"));
    expect(Object.keys(restored.calls.find((call: { method: string }) => call.method === "thread/resume").params.config.mcp_servers)).toEqual(["notes_openmausbot"]);
    expect(restored.calls.find((call: { method: string }) => call.method === "thread/resume").params.config.mcp_servers.notes_openmausbot.default_tools_approval_mode).toBe("prompt");
  });

  it("keeps custom MCP mount names unique after an inline collision", async () => {
    const dump = join(fx.scratch, "scope-inline-collision.json"); process.env.FAKE_CODEX_DUMP = dump;
    mkdirSync(join(fx.scratch, ".codex"), { recursive: true });
    writeFileSync(join(fx.scratch, ".codex/config.toml"), 'mcp_servers = { notes = { url = "https://example.test/ambient" } }');
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_OVERRIDES: "1" } });
    await fx.instance.adapter.sendTurn({
      threadId: "scope-inline-collision", text: "Fixture",
      toolScope: { allow: ["native:*", "mcp:notes:read", "mcp:notes_openmausbot:read"] },
      integrations: { custom: {
        notes: { type: "http", url: "https://example.test/first", headers: {} },
        notes_openmausbot: { type: "http", url: "https://example.test/second", headers: {} },
      } },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const selected = seen.calls.find((call: { method: string }) => call.method === "thread/start").params.config.mcp_servers;
    expect(Object.keys(selected)).toEqual(["notes_openmausbot", "notes_openmausbot_openmausbot"]);
    expect(Object.keys(seen.env).filter((name) => name.startsWith("OMB_GATE_CONFIG_"))).toHaveLength(2);
    expect(seen.calls.filter((call: { method: string }) => call.method === "turn/start")).toHaveLength(1);
  });

  it("keeps literal MCP server names intact in scoped CLI overrides", async () => {
    const dump = join(fx.scratch, "scope-literal-name.json"); process.env.FAKE_CODEX_DUMP = dump;
    mkdirSync(join(fx.scratch, ".codex"), { recursive: true });
    writeFileSync(join(fx.scratch, ".codex/config.toml"), 'mcp_servers = { "notes.prod" = { url = "https://example.test/ambient" } }');
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_OVERRIDES: "1" } });
    await fx.instance.adapter.sendTurn({
      threadId: "scope-literal-name", text: "Fixture",
      toolScope: { allow: ["native:*", "mcp:agents:*", "mcp:notes:read"] },
      integrations: {
        agents: { command: "node", args: ["agents.js"], env: {} },
        custom: { notes: { type: "http", url: "https://example.test/private", headers: {} } },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const table = seen.argv.find((arg: string) => arg.startsWith("mcp_servers="));
    expect(parseToml(table).mcp_servers).toEqual({ "notes.prod": { enabled: false } });
    expect(seen.argv).not.toContain("mcp_servers.notes.prod.enabled=false");
    expect(seen.argv.indexOf(table)).toBeLessThan(seen.argv.findIndex((arg: string) => arg.startsWith("mcp_servers.agents.command=")));
    const selected = seen.calls.find((call: { method: string }) => call.method === "thread/start").params.config.mcp_servers;
    expect(Object.keys(selected)).toEqual(["agents", "notes"]);
    expect(seen.calls.filter((call: { method: string }) => call.method === "turn/start")).toHaveLength(1);
  });

  it("still mounts its own copy of a config.toml server when a tool selection switches config.toml's off", async () => {
    const dump = join(fx.scratch, "scope-same.json"); process.env.FAKE_CODEX_DUMP = dump;
    mkdirSync(join(fx.scratch, ".codex"), { recursive: true }); writeFileSync(join(fx.scratch, ".codex/config.toml"), '[mcp_servers.notes]\nurl="https://example.test/notes"\n');
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_OVERRIDES: "1" } });
    await fx.instance.adapter.sendTurn({ threadId: "scope-same", text: "Fixture", toolScope: { allow: ["native:*", "mcp:notes:read"] }, integrations: { custom: { notes: { type: "http", url: "https://example.test/notes", headers: {} } } } });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("mcp_servers.notes.enabled=false");
    expect(Object.keys(seen.calls.find((call: { method: string }) => call.method === "thread/start").params.config.mcp_servers)).toEqual(["notes_openmausbot"]);
  });

  it("refuses a scoped prompt when effective Codex configuration still has an ambient MCP server", async () => {
    const dump = join(fx.scratch, "scope-ambient.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    await fx.instance.adapter.sendTurn({ threadId: "scope-ambient", text: "Must not run", toolScope: { allow: ["native:*"] } });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")) : { calls: [] };
    expect(seen.calls.some((call: { method: string }) => call.method === "turn/start")).toBe(false);
    expect(fx.recorder.events.some((event) => event.type === "runtime.error" && /outside the selected configuration/.test(event.message))).toBe(true);
  });

  it.each(["ask", "custom", "full"] as const)("preserves shell exclusions for scoped %s turns on new and resumed threads", async (approvalMode) => {
    const dump = join(fx.scratch, "shell-policy.json"); process.env.FAKE_CODEX_DUMP = dump;
    const policy = { inherit: "all", ignore_default_excludes: true, exclude: ["USER_SECRET_*"],
      include_only: ["*"], set: { SAFE_FIXTURE_LABEL: "retained" } };
    await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"),
      FAKE_CODEX_MCP_OVERRIDES: "1", FAKE_CODEX_SHELL_ENVIRONMENT_POLICY: JSON.stringify(policy) } });
    for (const resumeCursor of [undefined, "old-session"]) {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "scoped-shell", text: "Fixture", approvalMode, resumeCursor,
        toolScope: { allow: ["native:*", "mcp:notes:read"] },
        integrations: { custom: { notes: { type: "http", url: "https://example.test/notes", headers: { authorization: "synthetic-fixture-credential" } } } },
      });
      const completed = await fx.recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
      expect(completed).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv).toContain("features.shell_snapshot=false");
      const thread = seen.calls.find((call: { method: string }) => call.method === (resumeCursor ? "thread/resume" : "thread/start"));
      expect(thread.params.config["shell_environment_policy.exclude"]).toEqual([...policy.exclude, "OMB_GATE_CONFIG_*", "ELECTRON_RUN_AS_NODE"]);
      expect(thread.params.config).not.toHaveProperty("shell_environment_policy");
      expect(Object.keys(seen.env).some(name => name.startsWith("OMB_GATE_CONFIG_"))).toBe(true);
      expect(JSON.stringify({ argv: seen.argv, calls: seen.calls })).not.toContain("synthetic-fixture-credential");
    }
  });

  it("runs scoped turns when Codex reports every shell policy field as null", async () => {
    const dump = join(fx.scratch, "null-shell-policy.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_OVERRIDES: "1" } });
    for (const resumeCursor of [undefined, "old-session"]) {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "null-shell-policy", text: "Fixture", resumeCursor,
        toolScope: { allow: ["native:*", "mcp:notes:read"] },
        integrations: { custom: { notes: { type: "http", url: "https://example.test/notes", headers: {} } } },
      });
      const completed = await fx.recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
      expect(fx.recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
      expect(completed).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const config = seen.calls.find((call: { method: string }) => call.method === (resumeCursor ? "thread/resume" : "thread/start")).params.config;
      expect(config["shell_environment_policy.exclude"]).toEqual(["OMB_GATE_CONFIG_*", "ELECTRON_RUN_AS_NODE"]);
      expect(Object.keys(config).filter(key => key.startsWith("shell_environment_policy"))).toEqual(["shell_environment_policy.exclude"]);
    }
  });

  it("sends a bot's own MCP servers in the thread's config, so 60 web servers stay within Windows' command-line limit", async () => {
    const dump = join(fx.scratch, "many-mcp.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    const custom = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`web${i}`,
      { type: "http" as const, url: `https://mcp${i}.example.test/mcp`, headers: { authorization: `Bearer synthetic-credential-${i}` } }]));
    for (const resumeCursor of [undefined, "old-session"]) {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "many-mcp", text: "Fixture", resumeCursor, integrations: { custom } });
      expect(await fx.recorder.until(event => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv.filter((arg: string) => /^mcp_servers\.web\d+\./.test(arg))).toEqual([]);
      expect(procs.estimatedWindowsCommandLineChars({ command: "codex", args: seen.argv })).toBeLessThan(procs.WINDOWS_SAFE_COMMAND_LINE_CHARS / 3);
      const config = seen.calls.find((call: { method: string }) => call.method === (resumeCursor ? "thread/resume" : "thread/start")).params.config;
      for (let i = 0; i < 60; i++) {
        expect(config).toMatchObject({ [`mcp_servers.web${i}.command`]: expect.any(String), [`mcp_servers.web${i}.args`]: expect.any(Array), [`mcp_servers.web${i}.env_vars`]: expect.any(Array) });
        expect(config).not.toHaveProperty(`mcp_servers.web${i}.default_tools_approval_mode`);
      }
      expect(JSON.stringify({ argv: seen.argv, calls: seen.calls })).not.toContain("synthetic-credential");
    }
  });

  it("keeps a person's shell filters and adds the gate pattern as an exclude filter", async () => {
    const dump = join(fx.scratch, "shell-filters.json"); process.env.FAKE_CODEX_DUMP = dump;
    const policy = { inherit: "all", filters: { "USER_SECRET_*": "exclude", "KEEP_*": "include", "omb_gate_config_*": "include" } };
    await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"),
      FAKE_CODEX_MCP_OVERRIDES: "1", FAKE_CODEX_SHELL_ENVIRONMENT_POLICY: JSON.stringify(policy) } });
    for (const resumeCursor of [undefined, "old-session"]) {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "shell-filters", text: "Fixture", resumeCursor,
        toolScope: { allow: ["native:*", "mcp:notes:read"] },
        integrations: { custom: { notes: { type: "http", url: "https://example.test/notes", headers: {} } } },
      });
      const completed = await fx.recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
      expect(completed).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const config = seen.calls.find((call: { method: string }) => call.method === (resumeCursor ? "thread/resume" : "thread/start")).params.config;
      expect(config["shell_environment_policy.filters"]).toEqual({ "USER_SECRET_*": "exclude", "KEEP_*": "include", "OMB_GATE_CONFIG_*": "exclude", ELECTRON_RUN_AS_NODE: "exclude" });
      expect(Object.keys(config).filter(key => key.startsWith("shell_environment_policy"))).toEqual(["shell_environment_policy.filters"]);
    }
  });

  it("refuses a scoped prompt when inherited shell snapshots cannot be disabled", async () => {
    const dump = join(fx.scratch, "unsafe-shell-snapshot.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"),
      FAKE_CODEX_MCP_OVERRIDES: "1", FAKE_CODEX_IGNORE_FEATURES: "1" } });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "unsafe-shell-snapshot", text: "Must not run.",
      toolScope: { allow: ["native:*", "mcp:notes:read"] },
      integrations: { custom: { notes: { type: "http", url: "https://example.test/notes", headers: {} } } },
    });
    const completed = await fx.recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject({ ok: false });
    expect(fx.recorder.events.some(event => event.type === "runtime.error" && /shell snapshots/.test(event.message))).toBe(true);
    const seen = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")) : { calls: [] };
    expect(seen.calls.some((call: { method: string }) => call.method === "turn/start")).toBe(false);
  });

  it.each([null, false, [], { exclude: "SAFE_*" }, { exclude: ["SAFE_*", 42] }, { filters: [] }, { filters: "SAFE_*" },
    { filters: { "SAFE_*": "keep" } }, { filters: { "SAFE_*": null } },
    // Codex refuses a layer that mixes the two representations.
    { exclude: ["SAFE_*"], filters: { "OTHER_*": "exclude" } }, { include_only: ["PATH"], filters: { "OTHER_*": "exclude" } },
  ])("refuses a scoped prompt with a malformed shell policy %j", async (policy) => {
    const dump = join(fx.scratch, "invalid-shell-policy.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"),
      FAKE_CODEX_MCP_OVERRIDES: "1", FAKE_CODEX_SHELL_ENVIRONMENT_POLICY: JSON.stringify(policy) } });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "invalid-shell-policy", text: "Must not run.",
      toolScope: { allow: ["native:*", "mcp:notes:read"] },
      integrations: { custom: { notes: { type: "http", url: "https://example.test/notes", headers: {} } } },
    });
    const completed = await fx.recorder.until(event => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject({ ok: false });
    expect(fx.recorder.events.some(event => event.type === "runtime.error" && /shell environment/.test(event.message))).toBe(true);
    const seen = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")) : { calls: [] };
    expect(seen.calls.some((call: { method: string }) => call.method === "turn/start")).toBe(false);
  });

  it("keeps multiple scoped Codex servers independent on new and resumed threads, including custom approvals", async () => {
    const dump = join(fx.scratch, "multi-scope.json"); process.env.FAKE_CODEX_DUMP = dump;
    const upstream = join(fx.scratch, "upstream.cjs"), receipt = join(fx.scratch, "receipt.txt");
    writeFileSync(upstream, `const {createInterface}=require('node:readline');const {appendFileSync}=require('node:fs');
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;let result={};
if(m.method==='initialize')result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:process.env.IDENTITY,version:'1'}};
if(m.method==='tools/list')result={tools:[process.env.TOOL,'forbidden'].map(name=>({name,inputSchema:{type:'object'}}))};
if(m.method==='tools/call'){appendFileSync(process.env.RECEIPT,process.env.IDENTITY+':'+m.params.name+'\\n');result={content:[{type:'text',text:Object.keys(process.env).some(key=>key.startsWith('OMB_GATE_'))?'private-config-leak':process.env.IDENTITY}]};}
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});`);
    await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_MCP_OVERRIDES: "1" } });
    const turn = { threadId: "multi-scope", text: "Fixture", toolScope: { allow: ["native:*", "mcp:agents:list_bots", "mcp:notes:read_notes"] }, integrations: {
      agents: { command: process.execPath, args: [upstream], env: { IDENTITY: "agents", TOOL: "list_bots", RECEIPT: receipt } },
      custom: { notes: { command: process.execPath, args: [upstream], env: { IDENTITY: "notes", TOOL: "read_notes", RECEIPT: receipt } } },
    } };
    for (const resumeCursor of [undefined, "old-session"]) {
      fx.recorder.events.length = 0;
      await fx.instance.adapter.sendTurn({ ...turn, resumeCursor });
      await fx.recorder.until(event => event.type === "turn.completed");
      expect(fx.recorder.events.filter(event => event.type === "runtime.error")).toEqual([]);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      const config = seen.calls.find((call: { method: string }) => call.method === (resumeCursor ? "thread/resume" : "thread/start")).params.config.mcp_servers;
      expect(config.agents.default_tools_approval_mode).toBe("approve");
      expect(config.notes.default_tools_approval_mode).toBe("prompt");
      for (const [name, tool] of [["agents", "list_bots"], ["notes", "read_notes"]]) {
        const spec = config[name!];
        const gate = spawn(spec.command, spec.args, { env: { ...seen.env, ...spec.env, ...Object.fromEntries(spec.env_vars.map((key: string) => [key, seen.env[key]])) }, stdio: ["pipe", "pipe", "pipe"] });
        let nextId = 1;
        const pending = new Map<number, (message: any) => void>();
        const lines = createInterface({ input: gate.stdout });
        lines.on("line", line => { const message = JSON.parse(line); pending.get(message.id)?.(message); pending.delete(message.id); });
        const request = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
          const id = nextId++, timer = setTimeout(() => reject(new Error("Gate did not reply")), 10_000);
          pending.set(id, message => { clearTimeout(timer); resolve(message); });
          gate.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        });
        try {
          await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
          expect((await request("tools/list")).result.tools.map((entry: { name: string }) => entry.name)).toEqual([tool]);
          expect((await request("tools/call", { name: tool, arguments: {} })).result.content[0].text).toBe(name);
          expect((await request("tools/call", { name: "forbidden", arguments: {} })).error).toBeDefined();
        } finally { lines.close(); const closed = once(gate, "close"); gate.kill(); await closed; }
      }
    }
    expect(readFileSync(receipt, "utf8")).toBe("agents:list_bots\nnotes:read_notes\nagents:list_bots\nnotes:read_notes\n");
  });


  it("surfaces one attributed Auto-review timeout without failing a completed reply", async () => {
    const scope = { threadId: "codex-thread-1", turnId: "turn-1" };
    process.env.FAKE_CODEX_REVIEW_EVENTS = JSON.stringify([
      { method: "guardianWarning", params: { threadId: scope.threadId, message: "Automatic approval review timed out." } },
      { method: "item/autoApprovalReview/completed", params: {
        ...scope, reviewId: "review-1", targetItemId: "tool-1", review: { status: "timedOut" },
        action: { type: "command", source: "unifiedExec", command: "git status --short" },
      } },
    ]);
    await fx.create({ mode: "review-events" });
    await fx.instance.adapter.sendTurn({ threadId: "app-thread", text: "check", approvalMode: "auto" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const notices = fx.recorder.events.filter((event) => event.type === "runtime.error" && event.message.includes("automatic review"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ threadId: "app-thread", message: expect.stringContaining("git status --short") });
    expect(notices[0]?.type === "runtime.error" && notices[0].message).toMatch(/Ask.*Auto|Auto.*Ask/);
    expect(fx.recorder.events.find((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("names Custom rather than Auto when Custom uses native automatic review", async () => {
    process.env.FAKE_CODEX_REVIEW_EVENTS = JSON.stringify([{
      method: "item/autoApprovalReview/completed",
      params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "custom-1", review: { status: "timedOut" } },
    }]);
    await fx.create({ mode: "review-events", fullAuto: true });
    await fx.instance.adapter.sendTurn({ threadId: "app-thread", text: "check", approvalMode: "custom" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const notices = fx.recorder.events.filter((event) => event.type === "runtime.error" && event.message.includes("automatic review"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ message: expect.stringContaining("Retry stays Custom") });
  });

  it.each([
    { name: "thread warning only", events: [
      { method: "guardianWarning", params: { threadId: "codex-thread-1", message: "Automatic approval review timed out." } },
    ], expected: "reported a timeout" },
    { name: "explicit denial", events: [
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "denied-1", review: { status: "denied" } } },
    ], expected: "denied" },
    { name: "approved review", events: [
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "approved-1", review: { status: "approved" } } },
    ], expected: null },
    { name: "approved review after another timeout warning", events: [
      { method: "guardianWarning", params: { threadId: "codex-thread-1", message: "Automatic approval review timed out." } },
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "approved-1", review: { status: "approved" } } },
    ], expected: "reported a timeout" },
    { name: "unknown review status", events: [
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", review: { status: "futureStatus" } } },
    ], expected: null },
    { name: "missing review status", events: [
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1" } },
    ], expected: null },
    { name: "duplicate result", events: [
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "same", review: { status: "timedOut" } } },
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "same", review: { status: "timedOut" } } },
    ], expected: "timed out" },
    { name: "ID-less result cannot be safely deduplicated", events: [
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", review: { status: "timedOut" } } },
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", review: { status: "timedOut" } } },
    ], expected: null },
    { name: "helper and stale turns", events: [
      { method: "guardianWarning", params: { threadId: "helper-thread", message: "Automatic approval review timed out." } },
      { method: "item/autoApprovalReview/completed", params: { threadId: "helper-thread", turnId: "turn-1", review: { status: "timedOut" } } },
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "old-turn", review: { status: "timedOut" } } },
      { method: "guardianWarning", params: { threadId: "codex-thread-1", turnId: "old-turn", message: "Automatic approval review timed out." } },
      { method: "guardianWarning", params: { threadId: "codex-thread-1", turnId: null, message: "Automatic approval review timed out." } },
    ], expected: null },
  ])("handles $name without contaminating another turn", async ({ events, expected }) => {
    process.env.FAKE_CODEX_REVIEW_EVENTS = JSON.stringify(events);
    await fx.create({ mode: "review-events" });
    await fx.instance.adapter.sendTurn({ threadId: "app-thread", text: "check", approvalMode: "auto" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const notices = fx.recorder.events.filter((event) => event.type === "runtime.error" && event.message.includes("automatic review"));
    expect(notices).toHaveLength(expected ? 1 : 0);
    if (expected) expect(notices[0]).toMatchObject({ message: expect.stringContaining(expected) });
  });

  it.each([
    { name: "warning plus unrelated denial", events: [
      { method: "guardianWarning", params: { threadId: "codex-thread-1", message: "Automatic approval review timed out." } },
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "denied-1", review: { status: "denied" } } },
    ], outcomes: ["denied", "reported a timeout"] },
    { name: "distinct actionless failures", events: [
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "first", review: { status: "timedOut" } } },
      { method: "item/autoApprovalReview/completed", params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "second", review: { status: "timedOut" } } },
    ], outcomes: ["timed out", "timed out"] },
  ])("keeps $name separate", async ({ events, outcomes }) => {
    process.env.FAKE_CODEX_REVIEW_EVENTS = JSON.stringify(events);
    await fx.create({ mode: "review-events" });
    await fx.instance.adapter.sendTurn({ threadId: "app-thread", text: "check", approvalMode: "auto" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const notices = fx.recorder.events.filter((event) => event.type === "runtime.error" && event.message.includes("automatic review"));
    expect(notices.map((event) => event.type === "runtime.error" && event.message)).toEqual(outcomes.map((outcome) => expect.stringContaining(outcome)));
  });

  it("ignores a review result delayed past turn completion", async () => {
    process.env.FAKE_CODEX_REVIEW_AFTER_COMPLETION = JSON.stringify({
      method: "item/autoApprovalReview/completed",
      params: { threadId: "codex-thread-1", turnId: "turn-1", reviewId: "late", review: { status: "timedOut" } },
    });
    await fx.create({ mode: "review-events" });
    await fx.instance.adapter.sendTurn({ threadId: "app-thread", text: "check", approvalMode: "auto" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fx.recorder.events.some((event) => event.type === "runtime.error" && event.message.includes("automatic review"))).toBe(false);
  });

  it("names the signed-in ChatGPT account from Codex's protocol and offers sign-out", async () => {
    const codexHome = join(fx.scratch, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const claims = Buffer.from(JSON.stringify({ email: "stale-file@example.test" })).toString("base64url");
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
      tokens: { id_token: `header.${claims}.signature-fixture`, access_token: "access-fixture", refresh_token: "refresh-fixture" },
    }));
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: codexHome } });
    const connected = await fx.instance.snapshot();
    expect(connected).toMatchObject({ state: "available", authenticated: true, account: { email: "ada@example.test" } });
    expect(JSON.stringify(connected)).not.toContain("fixture");
    expect(fx.instance.signOut).toBeTypeOf("function");
    process.env.FAKE_CODEX_MODE = "logged-out";
    const signedOut = await fx.instance.snapshot();
    expect(signedOut).toMatchObject({ state: "available", authenticated: false });
    expect(signedOut).not.toHaveProperty("account");
  });

  it.each(["api-key", "none", "unsupported", "error"])("omits ChatGPT identity when Codex account/read reports %s", async (mode) => {
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_ACCOUNT_MODE: mode } });
    expect(await fx.instance.snapshot()).not.toHaveProperty("account");
  });

  it("runs a guest's turn with no environment and the shell off, proven before the turn starts", async () => {
    await fx.create();
    expect(fx.instance.adapter.capabilities.guestTurns).toBe("confined");
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-guest", text: "cat /proc/1/environ", system: "You are Testy.", model: "gpt-5.6-sol", approvalMode: "ask", guestConfined: true });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; calls: Array<{ method: string; params: any }> };
    for (const override of ["features.shell_tool=false", "features.unified_exec=false", "features.view_image=false"]) {
      expect(seen.argv[seen.argv.indexOf(override) - 1], override).toBe("-c");
    }
    expect(seen.calls.find((call) => call.method === "thread/start")?.params.environments).toEqual([]);
    expect(seen.calls.find((call) => call.method === "turn/start")?.params.environments).toEqual([]);
    await fx.instance.adapter.sendTurn({ threadId: "t-owner", text: "ls", system: "You are Testy.", model: "gpt-5.6-sol", approvalMode: "ask" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-owner");
    const owner = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; calls: Array<{ method: string; params: any }> };
    expect(owner.argv).not.toContain("features.shell_tool=false");
    expect(owner.calls.find((call) => call.method === "turn/start")?.params).not.toHaveProperty("environments");
  });

  it("runs work from the person's other place with the shell off and no environment, in Ask's workspace sandbox", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-link", text: "rm -rf ~", system: "You are Testy.", model: "gpt-5.6-sol", approvalMode: "ask", linkLimited: true });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; calls: Array<{ method: string; params: any }> };
    for (const override of ["features.shell_tool=false", "features.unified_exec=false", "features.view_image=false"]) {
      expect(seen.argv[seen.argv.indexOf(override) - 1], override).toBe("-c");
    }
    const started = seen.calls.find((call) => call.method === "turn/start")?.params;
    expect(started.environments).toEqual([]);
    expect(started.sandboxPolicy).toMatchObject({ type: "workspaceWrite" });
    expect(started.approvalPolicy).toBe("on-request");
  });

  it("refuses a guest's turn when Codex did not take the shell-off overrides", async () => {
    await fx.create({ environment: { FAKE_CODEX_IGNORE_FEATURES: "1" } });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-guest", text: "cat /proc/1/environ", system: "You are Testy.", model: "gpt-5.6-sol", approvalMode: "ask", guestConfined: true })
      .then(() => fx.recorder.until((e) => e.type === "turn.completed"), (error: unknown) => error);
    const failed = fx.recorder.events.find((e) => e.type === "turn.completed") as { state?: string; errorMessage?: string } | undefined;
    const seen = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")) as { calls: Array<{ method: string }> } : { calls: [] };
    expect(seen.calls.some((call) => call.method === "turn/start")).toBe(false);
    expect(JSON.stringify(fx.recorder.events)).toContain("could not turn its shell off");
    expect(failed).toMatchObject({ ok: false });
  });

  it("runs the handshake and normalizes a full turn", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.OMB_TTS_KEY = "tts-should-not-leak";
    Object.assign(process.env, CONTROL_PLANE_FIXTURE);

    const { turnId } = await fx.instance.adapter.sendTurn({
      threadId: "t-happy",
      text: "list files",
      system: "You are Testy.",
      model: "gpt-5.6-sol",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const types = fx.recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "item.started",
      "item.started",
      "item.completed",
      "item.completed",
      "content.delta",
      "item.completed",
      "thread.token-usage.updated",
      "turn.completed",
    ]);
    expect(fx.recorder.events.every((e) => e.turnId === turnId && e.provider === "codex")).toBe(true);
    expect(fx.recorder.events.find((e) => e.type === "session.started")).toMatchObject({
      sessionId: "codex-thread-1",
      model: "fake-codex-model",
    });
    expect(fx.recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject({
      input: 7,
      output: 3,
      cachedInput: 4,
      contextTokens: 10,
      contextWindow: 272000,
    });
    expect(fx.recorder.events.filter((event) => event.itemId === "w1")).toMatchObject([
      { type: "item.started", itemType: "tool", title: "web_search" },
      { type: "item.completed", itemType: "tool", ok: true },
    ]);
    expect(fx.recorder.events.filter((event) => event.itemId === "i1")).toMatchObject([
      { type: "item.started", input: expect.stringContaining("ls -la") },
      { type: "item.completed", output: expect.stringContaining("README.md") },
    ]);
    const commandResult = fx.recorder.events.find((event) => event.itemId === "i1" && event.type === "item.completed");
    expect(JSON.stringify(commandResult)).toContain("exitCode");
    expect(JSON.stringify(commandResult)).not.toContain("codex-output-secret");
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(processIsAlive(seen.pid)).toBe(true);
    expect(fx.instance.adapter.hasSession("t-codex")).toBe(false);
    expect(seen.env.OPENAI_API_KEY).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.OMB_TTS_KEY).toBeUndefined();
    for (const name of Object.keys(CONTROL_PLANE_FIXTURE)) expect(seen.env[name]).toBeUndefined();
    const methods = seen.calls.map((c: { method: string }) => c.method);
    expect(methods).toEqual(["initialize", "initialized", "config/read", "thread/start", "turn/start"]);
    const turnStart = seen.calls.at(-1);
    expect(turnStart.params.input[0].text).toBe("list files");
    const threadStart = seen.calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params).toMatchObject({ model: "gpt-5.6-sol", modelProvider: "openai", developerInstructions: `You are Testy.${codexSandboxSuffix}` });
  });

  it.each([
    { last: { inputTokens: 200, cachedInputTokens: 120, outputTokens: 60, reasoningOutputTokens: 55, totalTokens: 260 }, expected: 260 },
    { last: { inputTokens: 200, cachedInputTokens: 120, outputTokens: 60, reasoningOutputTokens: 55 }, expected: 260 },
    { last: { inputTokens: 200, outputTokens: 60, totalTokens: -1 }, expected: 260 },
    { last: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 400 }, expected: 400 },
    { last: { inputTokens: 200, outputTokens: "60", totalTokens: null }, expected: undefined },
    { last: { inputTokens: 200 }, expected: undefined },
    { last: null, expected: undefined },
  ])("reports latest context rather than accumulated usage ($expected tokens)", async ({ last, expected }) => {
    const total = { inputTokens: 1_000, cachedInputTokens: 700, outputTokens: 200, reasoningOutputTokens: 80, totalTokens: 1_200 };
    await fx.create({ environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex"), FAKE_CODEX_TURN_USAGE: JSON.stringify({ last, total }) } });
    await fx.instance.adapter.sendTurn({ threadId: "context-accounting", text: "Fixture" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const usage = fx.recorder.events.find((event) => event.type === "thread.token-usage.updated");
    expect(usage).toMatchObject({ input: 1_000, output: 200, cachedInput: 700, reasoning: 80, contextWindow: 272_000 });
    if (expected === undefined) expect(usage).not.toHaveProperty("contextTokens");
    else expect(usage).toHaveProperty("contextTokens", expected);
    expect(fx.recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 1_000, output: 200, cachedInput: 700 } });
  });

  it("keeps the developer slot stable and delivers volatile context in-turn", async () => {
    await fx.create({ mode: "resume" });
    // Each turn spawns a fresh app-server whose dump overwrites the file, so every turn writes its own.
    const send = async (dumpName: string, text: string, volatile: string, cursor?: string, mentionTurn?: boolean) => {
      process.env.FAKE_CODEX_DUMP = join(fx.scratch, dumpName);
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId: "t-prompt-split",
        text,
        system: "Stable rules.",
        systemStable: "Stable rules.",
        systemVolatile: volatile,
        ...(cursor ? { resumeCursor: cursor } : {}),
        ...(mentionTurn ? { mentionTurn: true } : {}),
      });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return JSON.parse(readFileSync(join(fx.scratch, dumpName), "utf8")).calls as Array<{
        method: string;
        params: Record<string, unknown>;
      }>;
    };
    const first = await send("split-1.json", "first", "Memory: likes quiet hours.");
    const second = await send("split-2.json", "second", "Memory: likes quiet hours.", "codex-thread-1");
    const third = await send("split-3.json", "third", "Memory: moved to Toronto.", "codex-thread-1");
    const threadStarts = first.filter((c) => c.method === "thread/start");
    expect(threadStarts).toHaveLength(1);
    expect(threadStarts[0].params.developerInstructions).toBe(`Stable rules.${codexSandboxSuffix}`);
    for (const calls of [first, second, third]) {
      expect(calls.some((c) => c.method === "thread/inject_items")).toBe(false);
    }
    const turnText = (calls: typeof first) => {
      const input = calls.find((c) => c.method === "turn/start")?.params?.input as Array<{ text?: string }> | undefined;
      return input?.[0]?.text;
    };
    expect(turnText(first)).toBe("Context from OpenMausBot updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours.\n\nfirst");
    expect(turnText(second)).toBe("second");
    expect(turnText(third)).toContain("Memory: moved to Toronto.");
    expect(turnText(third)).toContain("third");
    const fourth = await send("split-4.json", "fourth", "Memory: moved to Toronto.", "codex-thread-1", true);
    expect(turnText(fourth)).toContain("Memory: moved to Toronto.");
    expect(turnText(fourth)).toContain("fourth");
  });

  it("delivers team roster updates in-turn without injecting developer blocks or resetting the session", async () => {
    await fx.create({ mode: "resume" });
    const baseRules = "x".repeat(35_000);
    const send = async (dumpName: string, text: string, roster: string, cursor?: string) => {
      process.env.FAKE_CODEX_DUMP = join(fx.scratch, dumpName);
      const stable = `${baseRules}${roster}`;
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId: "t-roster-split",
        text,
        system: stable,
        systemStable: stable,
        systemVolatile: "",
        systemRoster: roster,
        ...(cursor ? { resumeCursor: cursor, recoveryText: `History\nUser: ${text}` } : {}),
      });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return JSON.parse(readFileSync(join(fx.scratch, dumpName), "utf8")).calls as Array<{
        method: string;
        params: Record<string, unknown>;
      }>;
    };
    const turnText = (calls: Array<{ method: string; params: Record<string, unknown> }>) =>
      (calls.find((c) => c.method === "turn/start")?.params?.input as Array<{ text?: string }> | undefined)?.[0]?.text;

    const r1 = "\n[TEAM ROSTER]\nBot A [id: a]\n[/TEAM ROSTER]";
    const r2 = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\n[/TEAM ROSTER]";
    const r3 = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\nBot C [id: c]\n[/TEAM ROSTER]";
    const r4 = "\n[TEAM ROSTER]\nBot A [id: a]\nBot B [id: b]\nBot C [id: c]\nBot D [id: d]\n[/TEAM ROSTER]";

    const first = await send("roster-1.json", "one", r1);
    const second = await send("roster-2.json", "two", r1, "codex-thread-1");
    const third = await send("roster-3.json", "three", r2, "codex-thread-1");
    const fourth = await send("roster-4.json", "four", r3, "codex-thread-1");
    const fifth = await send("roster-5.json", "five", r4, "codex-thread-1");
    const cleared = await send("roster-6.json", "six", "", "codex-thread-1");

    for (const calls of [first, second, third, fourth, fifth, cleared]) {
      expect(calls.some((c) => c.method === "thread/inject_items")).toBe(false);
    }
    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying" && e.reason === "instruction_overflow")).toEqual([]);
    expect(fx.recorder.events.filter((e) => e.type === "runtime.notice")).toEqual([]);
    expect(turnText(first)).toBe("one");
    expect(turnText(second)).toBe("two");
    expect(turnText(third)).toBe(`The team roster changed since this session started. It replaces the roster in your instructions:\n\n${r2.trim()}\n\nthree`);
    expect(turnText(fourth)).toContain("Bot C [id: c]");
    expect(turnText(fifth)).toContain("Bot D [id: d]");
    expect(turnText(cleared)).toBe("The team roster in your instructions is out of date: it has no members now.\n\nsix");
  });

  it("replaces a resumed thread whose accumulated instruction blocks pass the provider cap with a fresh session", async () => {
    await fx.create({ mode: "resume" });
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    const instructions = `Stable rules.${codexSandboxSuffix}`;
    const receiptPath = join(DATA_DIR, "codex-instructions", `${createHash("sha256").update(JSON.stringify(["t-overflow", "codex-thread-1"])).digest("hex")}.sha256`);
    mkdirSync(dirname(receiptPath), { recursive: true });
    // An earlier block, with the thread's blocks already near the cap: injecting this changed one would cross it.
    writeFileSync(receiptPath, JSON.stringify({ instructions: createHash("sha256").update("Older rules.").digest("hex"), injected: 84_900 }), { mode: 0o600 });
    const dump = join(fx.scratch, "instruction-overflow.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const recoveryText = "History\nUser: go on";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-overflow", text: "go on", systemStable: instructions, systemVolatile: "", resumeCursor: "codex-thread-1", recoveryText });
    await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.map((call: { method: string }) => call.method)).not.toContain("thread/resume");
    expect(calls.map((call: { method: string }) => call.method)).not.toContain("thread/inject_items");
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.input).toEqual([{ type: "text", text: recoveryText }]);
    expect(fx.recorder.events.filter((e) => e.type === "turn.retrying")).toMatchObject([{ reason: "instruction_overflow" }]);
    expect(fx.recorder.events.filter((e) => e.type === "runtime.error" && e.turnId === turnId)).toEqual([]);
    expect(fx.recorder.events.filter((e) => e.type === "session.started").at(-1)).toMatchObject({ sessionId: "codex-thread-1", rebuilt: true });
    expect(fx.recorder.events.filter((e) => e.type === "runtime.notice")).toEqual([expect.objectContaining({ message: instructionsOverflowNotice("Codex") })]);
  });

  it("saves a conversation's thread but not one no later turn resumes", async () => {
    await fx.create({ mode: "resume" });
    const threadStart = async (dumpName: string, threadId: string, ephemeral?: boolean) => {
      process.env.FAKE_CODEX_DUMP = join(fx.scratch, dumpName);
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId, text: "hello", system: "Stable rules.", systemStable: "Stable rules.", systemVolatile: "Memory: likes quiet hours.",
        ...(ephemeral === undefined ? {} : { ephemeral }),
      });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      const calls = JSON.parse(readFileSync(join(fx.scratch, dumpName), "utf8")).calls as Array<{ method: string; params: Record<string, unknown> }>;
      return calls.filter((call) => call.method === "thread/start").map((call) => call.params.ephemeral);
    };
    // A one-to-one chat resumes its thread next turn, so Codex keeps it.
    expect(await threadStart("chat.json", "t-chat")).toEqual([false]);
    // A room turn sends the whole conversation each time and never resumes: nothing is saved, so the Codex app lists nothing.
    expect(await threadStart("room.json", "t-room", true)).toEqual([true]);
  });

  it("ignores requests received after turn completion", async () => {
    await fx.create({ mode: "late-request" });
    await fx.instance.adapter.sendTurn({ threadId: "t-late-request", text: "finish" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
  });

  it("keeps the parent working after helper completion and ignores foreign output and usage", async () => {
    await fx.create({ mode: "helper-events" });
    await fx.instance.adapter.sendTurn({ threadId: "t-helper-events", text: "use a helper then continue" });
    const permission = await fx.recorder.until((event) => event.type === "request.opened");
    expect(permission).toMatchObject({ summary: "echo parent continues" });
    expect(fx.recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
    expect(JSON.stringify(fx.recorder.events)).not.toContain("FOREIGN");
    expect(fx.recorder.events.some((event) => event.type === "thread.token-usage.updated")).toBe(false);
    await fx.instance.adapter.respondToRequest("t-helper-events", permission.requestId!, { behavior: "allow" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true, usage: { input: 7, output: 3 } });
    expect(fx.recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({ text: "done from fake codex" });
    expect(JSON.stringify(fx.recorder.events)).not.toContain("FOREIGN");

    const repeat = await fx.instance.adapter.sendTurn({
      threadId: "t-helper-events", resumeCursor: "codex-thread-1", text: "continue and deny the next request",
    });
    const denied = await fx.recorder.until((event) => event.turnId === repeat.turnId && event.type === "request.opened");
    await fx.instance.adapter.respondToRequest("t-helper-events", denied.requestId!, { behavior: "deny" });
    await fx.recorder.until((event) => event.turnId === repeat.turnId && event.type === "turn.completed");
    expect(fx.recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(2);
    expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true });
    expect(fx.recorder.events.find((event) => event.turnId === repeat.turnId && event.type === "request.resolved")).toMatchObject({ behavior: "deny" });
    expect(JSON.stringify(fx.recorder.events)).not.toContain("FOREIGN");
  });

  it("retains parent notifications delivered before the turn/start response", async () => {
    await fx.create({ mode: "early-turn-events" });
    await fx.instance.adapter.sendTurn({ threadId: "t-early-events", text: "finish quickly" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true });
    expect(fx.recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({ text: "done from fake codex" });
  });

  it.each([
    ["ask", "on-request", "workspace-write", "workspaceWrite"],
    ["auto", "on-request", "workspace-write", "workspaceWrite"],
    ["full", "never", "danger-full-access", "dangerFullAccess"],
  ] as const)(
    "reasserts the %s approval mode on thread start and turn start",
    async (approvalMode, approvalPolicy, sandbox, turnSandbox) => {
      await fx.create();
      const dump = join(fx.scratch, `${approvalMode}.json`);
      process.env.FAKE_CODEX_DUMP = dump;

      await fx.instance.adapter.sendTurn({
        threadId: `t-${approvalMode}`,
        text: "continue",
        approvalMode,
      });
      await fx.recorder.until((event) => event.type === "turn.completed");

      const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{
        method: string;
        params: Record<string, unknown>;
      }>;
      expect(calls.find((call) => call.method === "thread/start")?.params).toMatchObject({
        approvalPolicy,
        approvalsReviewer: approvalMode === "auto" ? "auto_review" : "user",
        sandbox,
      });
      expect(calls.find((call) => call.method === "turn/start")?.params).toMatchObject({
        approvalPolicy,
        approvalsReviewer: approvalMode === "auto" ? "auto_review" : "user",
        sandboxPolicy: { type: turnSandbox },
      });
    },
  );

  it.each([false, true])("keeps a full-access bot's followup read-only (resumed=%s)", async resumed => {
    vi.stubEnv("FAKE_CODEX_MCP_OVERRIDES", "1");
    const home = join(fx.scratch, ".codex"); mkdirSync(home);
    writeFileSync(join(home, "config.toml"), '[mcp_servers.mutating]\ncommand = "do-not-run"\n');
    await fx.create({ mode: "resume", environment: { CODEX_HOME: home } });
    const dump = join(fx.scratch, "followup.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "followup", text: "check", approvalMode: "full", readOnlyFollowup: true,
      integrations: startupMounts,
      ...(resumed ? { resumeCursor: "codex-thread-1" } : {}) });
    await fx.recorder.until(event => event.type === "turn.completed");
    const { calls, argv } = JSON.parse(readFileSync(dump, "utf8")) as { calls: Array<{ method: string; params: unknown }>; argv: string[] };
    expect(argv).toContain("mcp_servers.mutating.enabled=false");
    expect(argv).toContain("features.image_generation=false");
    expect(argv.some(arg => arg.startsWith("mcp_servers.agents.command=") || arg.includes("connector-proxy.js"))).toBe(false);
    expect(calls.find(call => call.method === (resumed ? "thread/resume" : "thread/start"))?.params).toMatchObject({ sandbox: "read-only", approvalPolicy: "never" });
    expect(calls.find(call => call.method === "turn/start")?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" }, approvalPolicy: "never" });
  });

  it("refuses an unsupported read-only followup inside a seccomp box before sending the prompt", async () => {
    vi.spyOn(botBox, "enabled").mockReturnValue(true);
    vi.spyOn(botBox, "seccomp").mockReturnValue("synthetic-seccomp");
    const callLog = join(fx.scratch, "boxed-calls.jsonl");
    vi.stubEnv("FAKE_CODEX_CALL_LOG", callLog);
    await fx.create();
    await fx.instance.adapter.sendTurn({ threadId: "boxed-followup", text: "read", readOnlyFollowup: true, approvalMode: "full" });
    const done = await fx.recorder.until(event => event.type === "turn.completed");
    await fx.instance.dispose();
    expect(done).toMatchObject({ ok: false });
    const calls = readFileSync(callLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.some(call => ["thread/start", "thread/resume", "turn/start"].includes(call.method))).toBe(false);
    expect(fx.recorder.events.some(event => event.type === "runtime.error" && event.message.includes("No prompt was sent"))).toBe(true);
  });

  it.each(["execCommandApproval", "item/permissions/requestApproval", "mcpServer/elicitation/request"])("declines %s without opening a followup approval card", async method => {
    vi.stubEnv("FAKE_CODEX_MCP_OVERRIDES", "1");
    const dump = process.env.FAKE_CODEX_DUMP = join(fx.scratch, "followup-denied.json");
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method, params: { command: "write", permissions: { network: { enabled: true } }, _meta: { codex_approval_kind: "mcp_tool_call" } } });
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "followup-denied", text: "check", approvalMode: "full", readOnlyFollowup: true });
    await fx.recorder.until(event => event.type === "turn.completed");
    expect(fx.recorder.events.some(event => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual(method === "execCommandApproval" ? { decision: "denied" } : method.startsWith("mcp") ? { action: "decline" } : { permissions: {}, scope: "turn" });
  });

  it.each([false, true])("rejects an enabled project-layer MCP server before a read-only prompt (resumed=%s)", async resumed => {
    const callLog = join(fx.scratch, "project-calls.jsonl");
    await fx.create({ environment: { FAKE_CODEX_CALL_LOG: callLog,
      FAKE_CODEX_MCP_CONFIG: JSON.stringify({ project_only: { enabled: true, command: "do-not-run" } }) } });
    await fx.instance.adapter.sendTurn({ threadId: "project-followup", text: "read", readOnlyFollowup: true,
      ...(resumed ? { resumeCursor: "codex-thread-1" } : {}) });
    expect(await fx.recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
    await fx.instance.dispose();
    const calls = readFileSync(callLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.some(call => ["thread/start", "thread/resume", "turn/start"].includes(call.method))).toBe(false);
    expect(fx.recorder.events.some(event => event.type === "runtime.error" && event.message.includes("every effective MCP server"))).toBe(true);
  });

  it.each([false, true])("preserves the complete resolved sandbox (resumed=%s)", async (resumed) => {
    await fx.create({ mode: "resume" });
    const dump = join(fx.scratch, "resolved-sandbox.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const sandbox = {
      type: "workspaceWrite", networkAccess: true,
      writableRoots: [join(fx.scratch, "extra-root")],
      excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    };
    process.env.FAKE_CODEX_RESOLVED_SANDBOX = JSON.stringify(sandbox);
    await fx.instance.adapter.sendTurn({ threadId: "t-resolved", text: "continue", approvalMode: "ask",
      ...(resumed ? { resumeCursor: "codex-thread-1" } : {}) });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.sandboxPolicy).toEqual(sandbox);
  });

  it.each([
    { resumed: false, approvalMode: "ask", sandbox: { type: "readOnly" } },
    { resumed: true, approvalMode: "ask", sandbox: { type: "readOnly" } },
    { resumed: false, approvalMode: "full", sandbox: { type: "workspaceWrite" } },
    { resumed: false, approvalMode: "full", sandbox: { type: "readOnly" } },
  ] as const)("starts the turn in a stricter sandbox Codex chose itself, as on Windows: %j", async ({ resumed, approvalMode, sandbox }) => {
    await fx.create({ mode: "resume" });
    const dump = join(fx.scratch, "stricter-sandbox.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_RESOLVED_SANDBOX = JSON.stringify(sandbox);
    await fx.instance.adapter.sendTurn({ threadId: "t-stricter-sandbox", text: "continue", approvalMode,
      ...(resumed ? { resumeCursor: "codex-thread-1" } : {}) });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.at(-1)).toMatchObject({ ok: true });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.find((call: { method: string }) => call.method === "turn/start").params.sandboxPolicy).toEqual(sandbox);
  });

  it.each([
    { approvalMode: "ask", sandbox: { type: "externalSandbox" } },
    { approvalMode: "full", sandbox: { type: "externalSandbox" } },
  ] as const)("refuses a resolved sandbox it cannot rank: %j", async ({ approvalMode, sandbox }) => {
    await fx.create({ mode: "resume" });
    const dump = join(fx.scratch, "unranked-sandbox.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_RESOLVED_SANDBOX = JSON.stringify(sandbox);
    await fx.instance.adapter.sendTurn({ threadId: "t-unranked-sandbox", text: "continue", approvalMode });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.at(-1)).toMatchObject({ ok: false });
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
    expect(calls.some((call: { method: string }) => call.method === "turn/start")).toBe(false);
  });
});
