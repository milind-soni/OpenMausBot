// Codex turns on the fake CLI, part 5; the fixture is server/testing/codex-driver-turns.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ProviderInstance } from "../contracts.ts";
import { NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { recordEvents } from "../testing/events.ts";
import { publishedMessages } from "../harness/text-items.testkit.ts";
import { CodexDriver, codexUpdateCommand } from "./codex.ts";
import { codexCliOverrides } from "./codex-process.ts";
import { codexReleaseUpdate } from "./codex-update.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import * as procs from "../procs.ts";
import { FAKE_CLI, codexSandboxSuffix, processIsAlive, useCodexTurns } from "../testing/codex-driver-turns.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));
describe("CodexDriver turns (fake app-server)", () => {
  const fx = useCodexTurns();

  it("answers Codex 0.149 MCP elicitation with the MCP result shape", async () => {
    await fx.create({ mode: "mcp-elicitation" });
    const dump = join(fx.scratch, "mcp-elicitation.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-mcp-elicitation", text: "list bots" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "list_bots",
      summary: 'Allow the agents MCP server to run tool "list_bots"?',
    });

    await fx.instance.adapter.respondToRequest("t-mcp-elicitation", opened.requestId!, { behavior: "allow" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
  });

  it("surfaces a schema-backed app-access form and returns its one-time approval", async () => {
    await fx.create({ mode: "mcp-app-approval" });
    const dump = join(fx.scratch, "mcp-app-approval.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-mcp-app-approval", text: "use Safari" });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "Safari",
      summary: "Allow ChatGPT to use Safari?",
    });

    await fx.instance.adapter.respondToRequest("t-mcp-app-approval", opened.requestId!, { behavior: "allow" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      action: "accept",
      content: { approval: "once" },
    });
  });

  it("carries the app-access fallback code to the approval card", async () => {
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method: "mcpServer/elicitation/request", params: {
      mode: "form", _meta: { app_name: "Safari" },
      requestedSchema: { properties: { approval: { enum: ["once"] } }, required: ["approval"] },
    } });
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-app-fallback", text: "use Safari" });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ summary: "App access requested", summaryCode: "chat.notice.appAccessRequested" });
    await fx.instance.adapter.respondToRequest("t-app-fallback", opened.requestId!, { behavior: "deny" });
    await fx.recorder.until((event) => event.type === "turn.completed");
  });

  it("codes a declined generic MCP elicitation without an English server-name param", async () => {
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method: "mcpServer/elicitation/request", params: { mode: "url" } });
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-generic-elicitation", text: "go" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.find((event) => event.type === "runtime.notice")).toMatchObject({
      message: "An MCP server asked for input OpenMausBot can't show yet, so the request was declined.",
      text: { key: "chat.notice.codexElicitationDeclinedGeneric" },
    });
  });

  it("auto-approves a schema-backed app-access form only once in Full access", async () => {
    await fx.create({ mode: "mcp-app-approval" });
    const dump = join(fx.scratch, "mcp-app-full.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-mcp-app-full",
      text: "use Safari",
      approvalMode: "full",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      action: "accept",
      content: { approval: "once" },
    });
  });

  it("asks a normal MCP input form instead of treating it as a Full access permission", async () => {
    await fx.create({ mode: "mcp-form" });
    const dump = join(fx.scratch, "mcp-form.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-mcp-form",
      text: "configure the service",
      approvalMode: "full",
    });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      requiresExplicitApproval: true,
      declinable: true,
      summary: "example: Which project should it use?",
    });
    expect((opened as { questions: unknown }).questions).toEqual([expect.objectContaining({ question: "project", options: [] })]);
    await fx.instance.adapter.respondToRequest("t-mcp-form", opened.requestId!, { behavior: "answer", message: "omb-preview" });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: { project: "omb-preview" } });
    expect(fx.recorder.events.some((event) => event.type === "runtime.notice")).toBe(false);
  });

  it("grants Codex additional permissions with their native response shape", async () => {
    await fx.create({ mode: "permissions-approval" });
    const dump = join(fx.scratch, "permissions-approval.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-permissions",
      text: "use the network",
      approvalMode: "full",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      permissions: { network: { enabled: true } },
      scope: "turn",
    });
  });

  it("does not turn Custom never + read-only into blanket permission grants", async () => {
    await fx.create({ mode: "permissions-approval" });
    const dump = join(fx.scratch, "custom-permissions-approval.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-custom-permissions",
      text: "use the network",
      approvalMode: "custom",
    });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      summary: 'Needs network access — Requested permissions: {"network":{"enabled":true}}',
      requiresExplicitApproval: true,
    });

    await fx.instance.adapter.respondToRequest("t-custom-permissions", opened.requestId!, {
      behavior: "deny",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      permissions: {},
      scope: "turn",
    });
  });

  it("stamps approvalScope on cards only when the turn controls this Mac", async () => {
    await fx.create({ mode: "approval" });

    await fx.instance.adapter.sendTurn({
      threadId: "t-host-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: "/cua-driver", args: ["mcp"], env: {}, platform: "darwin", scope: "local-computer" },
      },
    });
    const host = await fx.recorder.until((e) => e.type === "request.opened");
    expect(host).toMatchObject({ approvalScope: "local-computer" });
    await fx.instance.adapter.respondToRequest("t-host-scope", host.requestId!, { behavior: "allow" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    await fx.instance.adapter.sendTurn({
      threadId: "t-vm-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: process.execPath, args: ["/tmp/container-mcp.js"], env: {} },
      },
    });
    const vm = await fx.recorder.until((e) => e.type === "request.opened" && e.threadId === "t-vm-scope");
    expect((vm as { approvalScope?: string }).approvalScope).toBeUndefined();
    await fx.instance.adapter.respondToRequest("t-vm-scope", vm.requestId!, { behavior: "allow" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-vm-scope");
  });

  it("auto-approves commands in fullAuto without opening a request", async () => {
    await fx.create({ mode: "approval", fullAuto: true });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-auto", text: "clean up" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it("uses the per-turn Full access mode even when instance fullAuto is off", async () => {
    await fx.create({ mode: "approval" });
    const dump = join(fx.scratch, "per-turn-full.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-per-turn-full",
      text: "clean up",
      approvalMode: "full",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it("rejects a second turn while one is in flight", async () => {
    await fx.create({ mode: "approval" }); // approval mode parks the turn open
    await fx.instance.adapter.sendTurn({ threadId: "t-busy", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await fx.instance.adapter.interruptTurn("t-busy");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  describe("an app-server kept between a conversation's turns", () => {
    type Dump = { pid: number; env: Record<string, string>; calls: Array<{ method: string; params: any }> };
    let dump: string;
    const seen = (): Dump => JSON.parse(readFileSync(dump, "utf8"));
    const methods = (name: string) => seen().calls.filter((call) => call.method === name);
    const runTurn = async (input: Parameters<ProviderInstance["adapter"]["sendTurn"]>[0]) => {
      const { turnId } = await fx.instance.adapter.sendTurn(input);
      const done = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { turnId, done, events: fx.recorder.events.filter((event) => event.turnId === turnId) };
    };
    const closes = (threadId: string): Array<{ close: string; contractChanged?: string[] }> => {
      flushNativeLog(threadId);
      return readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").trim().split("\n").map((line) => JSON.parse(line))
        .filter((entry) => entry.source === "codex.session").map((entry) => entry.msg);
    };

    beforeEach(() => {
      dump = join(fx.scratch, "warm.json");
      process.env.FAKE_CODEX_DUMP = dump;
      mkdirSync(NATIVE_DIR, { recursive: true });
    });

    it("serves the next turn without a new process, handshake or native thread, and counts each turn's own tokens", async () => {
      await fx.create({ mode: "resume" });
      const first = await runTurn({ threadId: "t-warm", text: "one" });
      expect(first.done).toMatchObject({ ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });
      const { pid } = seen();
      expect(processIsAlive(pid)).toBe(true);
      expect(fx.instance.adapter.hasSession("t-warm")).toBe(false);
      expect(fx.instance.adapter.enginePid?.("t-warm")).toBeUndefined();

      const second = await runTurn({ threadId: "t-warm", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });
      expect(seen().pid).toBe(pid);
      expect(methods("initialize")).toHaveLength(1);
      expect(methods("thread/start")).toHaveLength(1);
      expect(methods("thread/resume")).toHaveLength(0);
      expect(methods("turn/start").map((call) => [call.params.threadId, call.params.input])).toEqual([
        ["codex-thread-1", [{ type: "text", text: "one" }]],
        ["codex-thread-1", [{ type: "text", text: "two" }]],
      ]);
      expect(second.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(second.events.find((event) => event.type === "session.started")).toMatchObject({ sessionId: "codex-thread-1" });
      expect(publishedMessages(second.events).map((message) => message.completed)).toEqual(["done from fake codex"]);

      await fx.instance.dispose();
      expect(processIsAlive(pid)).toBe(false);
    });

    it.skipIf(process.platform !== "linux")("does not launch a local-action replacement until the prior kept tree is confirmed stopped", async () => {
      await fx.create({ mode: "resume", environment: { FAKE_CODEX_MCP_OVERRIDES: "1" } });
      const threadId = "local-action-delay-exit";
      const { done } = await runTurn({ threadId, text: "Fixture first turn." });
      expect(done).toMatchObject({ ok: true });
      const prior = seen().pid;
      expect(processIsAlive(prior)).toBe(true);
      const log = join(fx.scratch, "local-action-starts.jsonl");
      vi.stubEnv("FAKE_CODEX_STARTUP_LOG", log);
      const stop = procs.killCliTree;
      let markRetiring = () => {}, release = () => {};
      const retiring = new Promise<void>((resolve) => { markRetiring = resolve; });
      const exitGate = new Promise<void>((resolve) => { release = resolve; });
      const observeStop = vi.spyOn(procs, "killCliTree").mockImplementation(async (child, timeout) => {
        if (child.pid === prior) { markRetiring(); await exitGate; }
        return stop(child, timeout);
      });
      const started = runTurn({
        threadId, text: "Fixture replacement.", resumeCursor: "codex-thread-1",
        localTurnAction: { token: "fixture-local-action-replacement" },
        integrations: { agents: { command: process.execPath, args: ["agents-proxy.js"], env: {} } },
      });
      try {
        const gate = await Promise.race([retiring.then(() => "retiring"), started.then(() => "launched")]);
        expect(gate).toBe("retiring");
        expect(processIsAlive(prior)).toBe(true);
        expect(existsSync(log)).toBe(false);
        await expect(fx.instance.adapter.compactSession!(threadId, { session: "codex-thread-1" }))
          .resolves.toEqual({ ok: false, reason: "a turn is running on this thread" });
        release();
        expect((await started).done).toMatchObject({ ok: true });
        expect(processIsAlive(prior)).toBe(false);
        expect(seen().pid).not.toBe(prior);
        expect(methods("thread/resume")).toHaveLength(1);
        await expect(fx.instance.adapter.compactSession!(threadId, { session: "codex-thread-1" }))
          .resolves.toEqual({ ok: false, reason: "no kept Codex process holds this session" });
        expect(methods("thread/compact/start")).toHaveLength(0);
      } finally {
        release();
        await started.catch(() => {});
        observeStop.mockRestore();
      }
    }, 20_000);

    it.skipIf(process.platform !== "linux")("blocks a local action after an ordinary non-kept turn's stop retries expire", async () => {
      vi.stubEnv("OMB_CODEX_SESSION_KEEP", "0");
      vi.stubEnv("FAKE_CODEX_STOP_RETRY_MS", "1");
      await fx.create({ mode: "resume", environment: { FAKE_CODEX_MCP_OVERRIDES: "1" } });
      const threadId = "local-action-prior-non-kept";
      const stop = procs.killCliTree;
      let allowStop = false;
      const killing = vi.spyOn(procs, "killCliTree").mockImplementation((child, timeout) =>
        !allowStop && existsSync(dump) && child.pid === seen().pid && methods("turn/start").length
          ? Promise.resolve(false) : stop(child, timeout));
      try {
        expect((await runTurn({ threadId, text: "ordinary turn" })).done).toMatchObject({ ok: true });
        const prior = seen().pid;
        expect(processIsAlive(prior)).toBe(true);
        const action = {
          threadId, text: "action", resumeCursor: "codex-thread-1",
          localTurnAction: { token: "fixture-action" },
          integrations: { agents: { command: process.execPath, args: ["agents-proxy.js"], env: {} } },
        };
        const log = join(fx.scratch, "non-kept-replacement-starts.jsonl");
        vi.stubEnv("FAKE_CODEX_STARTUP_LOG", log);
        await expect(fx.instance.adapter.sendTurn(action)).rejects.toThrow(/could not confirm the previous process exited/);
        expect(existsSync(log)).toBe(false);
        allowStop = true;
        expect((await runTurn(action)).done).toMatchObject({ ok: true });
        expect(processIsAlive(prior)).toBe(false);
        expect(seen().pid).not.toBe(prior);
      } finally {
        killing.mockRestore();
        await fx.instance.adapter.stopAll();
      }
    }, 20_000);

    it.skipIf(process.platform !== "linux")("settles an action once a tree is confirmed gone after its bounded stop retries", async () => {
      vi.stubEnv("FAKE_CODEX_STOP_RETRY_MS", "1");
      await fx.create({ mode: "resume", environment: { FAKE_CODEX_MCP_OVERRIDES: "1" } });
      const stop = procs.killCliTree;
      let confirmed = false;
      const killing = vi.spyOn(procs, "killCliTree").mockImplementation(async (child, timeout) => {
        if (confirmed || !existsSync(dump) || child.pid !== seen().pid || !methods("turn/start").length) return stop(child, timeout);
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close");
          child.kill("SIGKILL");
          await closed;
        }
        return false; // Model a root that has closed while a descendant is still unconfirmed.
      });
      const threadId = "local-action-late-exit";
      try {
        const { turnId } = await fx.instance.adapter.sendTurn({
          threadId, text: "action", resumeCursor: "existing",
          localTurnAction: { token: "fixture-action" },
          integrations: { agents: { command: process.execPath, args: ["agents-proxy.js"], env: {} } },
        });
        await fx.recorder.until((e) => e.type === "runtime.error" && e.turnId === turnId && e.message.includes("did not shut down"));
        const pid = seen().pid;
        await expect.poll(() => killing.mock.calls.filter(([child]) => child.pid === pid).length).toBeGreaterThanOrEqual(13);
        expect(fx.instance.adapter.hasSession(threadId)).toBe(true);
        const completions = () => fx.recorder.events.filter((e) => e.type === "turn.completed" && e.turnId === turnId);
        expect(completions()).toHaveLength(0);
        confirmed = true;
        await expect.poll(() => completions().length, { timeout: 8_000 }).toBe(1);
        expect(fx.instance.adapter.hasSession(threadId)).toBe(false);
      } finally {
        killing.mockRestore();
        await fx.instance.adapter.stopAll();
      }
    }, 20_000);

    it.each([
      ["model", { model: "gpt-other" }, "thread"],
      ["approval mode", { approvalMode: "full" as const }, "thread"],
      ["folder", { cwd: "elsewhere" }, "cwd"],
      ["team tools credential", { integrations: { agents: { command: process.execPath, args: ["agents-proxy.js"], env: { OMB_TEST_BEARER: "second-bearer-secret" } } } }, "env:OMB_TEST_BEARER"],
    ])("starts again when the turn's %s changed, after the kept process has exited", async (name, change, changed) => {
      const threadId = `t-contract-${name.replaceAll(" ", "-")}`;
      await fx.create({ mode: "resume" });
      const cwd = "cwd" in change ? join(fx.scratch, change.cwd) : undefined;
      if (cwd) mkdirSync(cwd);
      const agents = { command: process.execPath, args: ["agents-proxy.js"], env: { OMB_TEST_BEARER: "first-bearer-secret" } };
      await runTurn({ threadId, text: "one", integrations: { agents } });
      const { pid } = seen();
      const second = await runTurn({ threadId, text: "two", resumeCursor: "codex-thread-1", integrations: { agents }, ...change, ...(cwd ? { cwd } : {}) });
      expect(second.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(false);
      expect(methods("thread/resume")).toHaveLength(1);
      expect(second.events.some((event) => event.type === "turn.retrying" || event.type === "runtime.error")).toBe(false);
      const [closed] = closes(threadId);
      expect(closed.close).toBe("spawn contract changed");
      expect(closed.contractChanged).toContain(changed);
      expect(JSON.stringify(closed)).not.toContain("bearer-secret");
    });

    it("starts again for another native session, and never serves another conversation", async () => {
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-own", text: "one" });
      const { pid } = seen();
      await runTurn({ threadId: "t-other", text: "one" });
      const other = seen().pid;
      expect(other).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(true);
      await runTurn({ threadId: "t-own", text: "two", resumeCursor: "codex-thread-earlier" });
      expect(seen().pid).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(false);
      expect(methods("thread/resume")[0]!.params.threadId).toBe("codex-thread-earlier");
      expect(closes("t-own")[0]!.close).toBe("another native session");
      expect(processIsAlive(other)).toBe(true);
    });

    it("starts again, without a retry notice, when the person's Codex configuration changed between turns", async () => {
      const rules = join(fx.scratch, "native-rules.txt");
      const log = join(fx.scratch, "config-reads.log");
      vi.stubEnv("FAKE_CODEX_INSTRUCTIONS_FILE", rules);
      await fx.create({ mode: "resume" });
      vi.stubEnv("FAKE_CODEX_STARTUP_LOG", log);
      await runTurn({ threadId: "t-config", text: "one", system: "Bot rules." });
      const { pid } = seen();
      // The kept process is asked for its configuration once more when its turn ends: the change comes after that.
      await expect.poll(() => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.pid === pid && entry.event === "config/read")).toHaveLength(2);
      writeFileSync(rules, "New native rules.");
      const second = await runTurn({ threadId: "t-config", text: "two", system: "Bot rules.", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(false);
      expect(methods("thread/resume")[0]!.params.developerInstructions).toBe(`Bot rules.${codexSandboxSuffix}\n\nNew native rules.`);
      expect(second.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(second.events.some((event) => event.type === "turn.retrying" || event.type === "runtime.error")).toBe(false);
      expect(closes("t-config")).toEqual([{ close: "configuration changed", contractChanged: ["config:developer_instructions"] }]);
    });

    it("starts again when config.toml changed, even while the last turn ran", async () => {
      const home = join(fx.scratch, "toml-home");
      mkdirSync(home);
      await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: home } });
      await runTurn({ threadId: "t-toml", text: "one" });
      const { pid } = seen();
      writeFileSync(join(home, "config.toml"), "model_reasoning_summary = \"auto\"\n");
      await runTurn({ threadId: "t-toml", text: "two", resumeCursor: "codex-thread-1" });
      expect(seen().pid).not.toBe(pid);
      expect(closes("t-toml")).toEqual([{ close: "spawn contract changed", contractChanged: ["config"] }]);
    });

    it("resumes in a new process when the kept one died while idle", async () => {
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-died", text: "one" });
      const { pid } = seen();
      process.kill(pid, "SIGKILL");
      await expect.poll(() => closes("t-died").map((entry) => entry.close)).toEqual(["exited while idle"]);
      const second = await runTurn({ threadId: "t-died", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });
      expect(seen().pid).not.toBe(pid);
      expect(methods("thread/resume")).toHaveLength(1);
      expect(fx.recorder.events.some((event) => event.type === "runtime.error" || event.type === "turn.retrying")).toBe(false);
    });

    it("resumes in a new process when the kept one dies as the next turn reaches it", async () => {
      vi.stubEnv("FAKE_CODEX_DIE_ON_TURN", "2");
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-race", text: "one" });
      const { pid } = seen();
      const second = await runTurn({ threadId: "t-race", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
      expect(methods("turn/start").map((call) => call.params.input)).toEqual([[{ type: "text", text: "two" }]]);
      expect(second.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(second.events.some((event) => event.type === "runtime.error" || event.type === "turn.retrying")).toBe(false);
    });

    it("ends the process when a turn on it is stopped, and the next turn resumes in a new one", async () => {
      const gate = join(fx.scratch, "turn-gate");
      writeFileSync(gate, "");
      vi.stubEnv("FAKE_CODEX_COMMAND_GATE", gate);
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-stop", text: "one" });
      const { pid } = seen();
      await removeTempDir(gate);
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-stop", text: "two", resumeCursor: "codex-thread-1" });
      await expect.poll(() => methods("turn/start")).toHaveLength(2);
      expect(fx.instance.adapter.enginePid?.("t-stop")).toBe(pid);
      await fx.instance.adapter.interruptTurn("t-stop");
      await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(methods("turn/interrupt")).toHaveLength(1);
      expect(processIsAlive(pid)).toBe(false);
      writeFileSync(gate, "");
      const third = await runTurn({ threadId: "t-stop", text: "three", resumeCursor: "codex-thread-1" });
      expect(third.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
    });

    it("answers a permission request on a later turn of the same process", async () => {
      await fx.create({ mode: "approval" });
      for (const [index, text] of ["one", "two"].entries()) {
        const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-ask", text, ...(index ? { resumeCursor: "codex-thread-1" } : {}) });
        const opened = await fx.recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
        await fx.instance.adapter.respondToRequest("t-ask", opened.requestId!, { behavior: "allow" });
        await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: true });
      }
      expect(methods("initialize")).toHaveLength(1);
      expect(methods("turn/start")).toHaveLength(2);
    });

    it("does not keep a process whose turn failed", async () => {
      vi.stubEnv("FAKE_CODEX_TRANSIENTS", "9");
      vi.stubEnv("FAKE_CODEX_PARTIAL_FAILS", "1");
      vi.stubEnv("FAKE_CODEX_STATE", join(fx.scratch, "failed-launches"));
      await fx.create();
      const failed = await runTurn({ threadId: "t-failed", text: "one" });
      expect(failed.done).toMatchObject({ ok: false });
      expect(processIsAlive(seen().pid)).toBe(false);
    });

    it("leaves no process once every engine is stopped", async () => {
      await fx.create();
      await runTurn({ threadId: "t-shutdown-a", text: "one" });
      const a = seen().pid;
      await runTurn({ threadId: "t-shutdown-b", text: "one" });
      const b = seen().pid;
      expect([a, b].map(processIsAlive)).toEqual([true, true]);
      await fx.instance.adapter.stopAll();
      expect([a, b].map(processIsAlive)).toEqual([false, false]);
    });

    it.skipIf(process.platform === "win32").each(["stopped", "killed while idle"])("leaves none of a kept process's children running once it is %s", async (how) => {
      const childPid = join(fx.scratch, "tool-server.pid");
      const cli = join(fx.scratch, "codex-with-tool-server.mjs");
      writeFileSync(cli, [
        "#!/usr/bin/env node",
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'if (process.argv[2] === "app-server" && process.env.FAKE_CODEX_TOOL_SERVER_PID) {',
        '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        "  writeFileSync(process.env.FAKE_CODEX_TOOL_SERVER_PID, String(child.pid));",
        "}",
        `await import(${JSON.stringify(new URL(`file://${FAKE_CLI}`).href)});`,
      ].join("\n"), { mode: 0o755 });
      await fx.create({ cli });
      vi.stubEnv("FAKE_CODEX_TOOL_SERVER_PID", childPid);
      await runTurn({ threadId: "t-tree", text: "one" });
      const root = seen().pid, child = Number(readFileSync(childPid, "utf8"));
      expect([root, child].map(processIsAlive)).toEqual([true, true]);
      if (how === "stopped") await fx.instance.adapter.stopAll();
      else process.kill(root, "SIGKILL");
      await expect.poll(() => [root, child].map(processIsAlive), { timeout: 10_000 }).toEqual([false, false]);
    });

    it("ends every process with its turn when keeping is switched off", async () => {
      vi.stubEnv("OMB_CODEX_SESSION_KEEP", "0");
      await fx.create();
      await runTurn({ threadId: "t-off", text: "one" });
      expect(processIsAlive(seen().pid)).toBe(false);
    });
  });

  it("steers the running turn through turn/steer without killing the child", async () => {
    const dump = join(fx.scratch, "codex-steer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "approval" }); // parks the turn open mid-flight
    expect(fx.instance.adapter.capabilities.queueing).toBe(true);

    await fx.instance.adapter.sendTurn({ threadId: "t-codex-steer", text: "one" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    await expect(fx.instance.adapter.steer?.("t-codex-steer", "and also this")).resolves.toBe("steered");

    const snapshot = JSON.parse(readFileSync(dump, "utf8"));
    expect(snapshot.calls.find((c: any) => c.method === "turn/steer")?.params).toEqual({
      threadId: "codex-thread-1",
      input: [{ type: "text", text: "and also this" }],
      expectedTurnId: "turn-1",
    });
    expect(processIsAlive(snapshot.pid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);

    await fx.instance.adapter.respondToRequest("t-codex-steer", opened.requestId!, { behavior: "deny" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    await fx.instance.dispose();
    expect(processIsAlive(snapshot.pid)).toBe(false);
  }, 20_000);

  it("reports an explicitly refused steer as refused so the caller queues, and keeps the child alive", async () => {
    const dump = join(fx.scratch, "codex-steer-refused.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_STEER_ERROR = JSON.stringify({ code: -32000, message: "active turn is not steerable" });
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-steer-refused", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");

    await expect(fx.instance.adapter.steer?.("t-codex-steer-refused", "queued words")).resolves.toBe("refused");
    expect(processIsAlive(JSON.parse(readFileSync(dump, "utf8")).pid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);

    await fx.instance.adapter.interruptTurn("t-codex-steer-refused");
    await fx.recorder.until((e) => e.type === "turn.completed");
  }, 20_000);

  it("a refused steer queues, and the follow-up turn needs no mid-turn kill", async () => {
    // killCliTree legitimately reaps the catalog probe and a finished turn server, never the running turn's child.
    const dump = join(fx.scratch, "codex-queue-nokill.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_STEER_ERROR = JSON.stringify({ code: -32000, message: "active turn is not steerable" });
    const kills = vi.spyOn(procs, "killCliTree");
    const killed = (pid: number) => kills.mock.calls.some((c: any[]) => c[0]?.pid === pid);
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-queue-nokill", text: "one" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    const turnPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    await expect(fx.instance.adapter.steer?.("t-codex-queue-nokill", "queued words")).resolves.toBe("refused");
    expect(killed(turnPid)).toBe(false);
    expect(processIsAlive(turnPid)).toBe(true);
    await fx.instance.adapter.respondToRequest("t-codex-queue-nokill", opened.requestId!, { behavior: "deny" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-queue-nokill", text: "queued words" });
    await fx.recorder.until((e) => e.type === "turn.started");
    // Take the pid inside the wait: a second read raced the fake's next rewrite of the dump on Windows.
    let drainPid = turnPid;
    await expect.poll(() => (drainPid = JSON.parse(readFileSync(dump, "utf8")).pid), { timeout: 5_000 }).not.toBe(turnPid);
    expect(killed(drainPid)).toBe(false);
    expect(processIsAlive(drainPid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    await fx.instance.adapter.interruptTurn("t-codex-queue-nokill");
    await fx.recorder.until((e) => e.type === "turn.completed");
    kills.mockRestore();
  }, 20_000);

  it("steer is refused with no running turn", async () => {
    await fx.create();
    await expect(fx.instance.adapter.steer?.("t-codex-idle", "hi")).resolves.toBe("refused");
  });

  it("a steer that times out after delivery is indeterminate, never a re-queueable refusal", async () => {
    const dump = join(fx.scratch, "codex-steer-hang.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_STEER_HANG = "1";
    process.env.FAKE_CODEX_STEER_TIMEOUT_MS = "150";
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-steer-hang", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");

    await expect(fx.instance.adapter.steer?.("t-codex-steer-hang", "maybe folded words")).resolves.toBe("indeterminate");
    expect(processIsAlive(JSON.parse(readFileSync(dump, "utf8")).pid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);

    await fx.instance.adapter.interruptTurn("t-codex-steer-hang");
    await fx.recorder.until((e) => e.type === "turn.completed");
  }, 20_000);

  it("Stop interrupts through the protocol and reports no signal error", async () => {
    const dump = join(fx.scratch, "codex-interrupt.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-stop-clean", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");

    await fx.instance.adapter.interruptTurn("t-codex-stop-clean");
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({
      ok: false,
      stopReason: "interrupted",
    });
    expect(JSON.parse(readFileSync(dump, "utf8")).calls.some((c: any) => c.method === "turn/interrupt")).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  }, 20_000);

  it("escalates to a kill when the server ignores turn/interrupt, still without the signal error", async () => {
    process.env.FAKE_CODEX_DUMP = join(fx.scratch, "codex-interrupt-silent.json");
    process.env.FAKE_CODEX_INTERRUPT_SILENT = "1";
    process.env.FAKE_CODEX_INTERRUPT_GRACE_MS = "60";
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-stop-wedged", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");

    await fx.instance.adapter.interruptTurn("t-codex-stop-wedged");
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({
      ok: false,
      stopReason: "interrupted",
    });
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  }, 20_000);

  it.each([false, true])("keeps ownership after an uncertain stop even when root close arrives (before failure: %s)", async (closeFirst) => {
    await fx.create();
    vi.stubEnv("OMB_CODEX_SESSION_KEEP", "0");
    const stopping = vi.spyOn(procs, "killCliTree").mockImplementation(async (child) => {
      if (closeFirst && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed;
      }
      return false;
    });
    try {
      await fx.instance.adapter.sendTurn({ threadId: "t-uncertain-stop", text: "one" });
      await fx.recorder.until((event) => event.type === "runtime.error" && event.message.includes("did not shut down"));
      const child = stopping.mock.calls[0]![0];
      if (!closeFirst) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed;
        await expect.poll(() => stopping.mock.calls.length).toBeGreaterThan(1);
      }
      expect(fx.recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
      expect(fx.instance.adapter.hasSession("t-uncertain-stop")).toBe(true);
      await expect(fx.instance.adapter.sendTurn({ threadId: "t-uncertain-stop", text: "two" })).rejects.toThrow(/already running/);
    } finally {
      stopping.mockRestore();
      await fx.instance.adapter.interruptTurn("t-uncertain-stop");
    }
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.instance.adapter.hasSession("t-uncertain-stop")).toBe(false);
  });

  it("a missing binary surfaces as a failed turn, and snapshot says unavailable", async () => {
    fx.instance = await CodexDriver.create({
      instanceId: "codex-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: join(fx.scratch, "does-not-exist"), fullAuto: false },
    });
    fx.recorder = recordEvents(fx.instance.adapter);

    await fx.instance.adapter.sendTurn({ threadId: "t-missing", text: "go" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    expect(await fx.instance.snapshot()).toMatchObject({ state: "unavailable" });
  });

  it("reports whether the installed Codex CLI is signed in", async () => {
    await fx.create();
    await expect(fx.instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: true,
    });

    await fx.instance.dispose();
    fx.recorder.stop();
    await fx.create({ mode: "logged-out" });
    await expect(fx.instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: false,
    });
  });

  it("counts an API-key login as signed in, marked as an API key so Settings offers no ChatGPT sign-out", async () => {
    await fx.create({ mode: "api-key-configured" });
    await expect(fx.instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: true,
      account: { method: "api-key" },
    });
  });

  it("does not mark a ChatGPT login as an API key", async () => {
    await fx.create({ mode: "logged-in-stdout" });
    expect((await fx.instance.snapshot()).account?.method).toBeUndefined();
  });

  it("also accepts login status from older Codex versions that used stdout", async () => {
    await fx.create({ mode: "logged-in-stdout" });
    await expect(fx.instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: true,
    });
  });

  it("offers the exact stable release update command without blocking older Codex models", async () => {
    process.env.FAKE_CODEX_VERSION = "codex-cli 0.152.1";
    await fx.create();

    await expect(fx.instance.snapshot()).resolves.toMatchObject({
      state: "available",
      update: {
        title: "Update Codex to 0.156.1",
        command: codexUpdateCommand(FAKE_CLI),
      },
    });
  });

  it("does not show an update prompt for the current stable version", async () => {
    process.env.FAKE_CODEX_VERSION = "codex-cli 0.156.1";
    await fx.create();

    expect((await fx.instance.snapshot()).update).toBeUndefined();
  });

  it("offers newer releases even when Astra is already available", async () => {
    process.env.FAKE_CODEX_VERSION = "codex-cli 0.153.0";
    process.env.FAKE_CODEX_ASTRA = "1";
    await fx.create();

    expect(fx.instance.models.options.map((model) => model.id)).toContain("gpt-6-astra");
    expect((await fx.instance.snapshot()).update?.title).toBe("Update Codex to 0.156.1");
  });

  it("reads the model list again when the Codex CLI is updated in place", async () => {
    const updatedFile = join(fx.scratch, "updated");
    await fx.create({ environment: { FAKE_CODEX_VERSION: "codex-cli 0.155.1", FAKE_CODEX_UPDATED_FILE: updatedFile } });
    expect((await fx.instance.snapshot()).version).toBe("codex-cli 0.155.1");
    expect(fx.instance.models.options.map((model) => model.id)).not.toContain("gpt-6.1-sol");

    writeFileSync(updatedFile, "");
    expect((await fx.instance.snapshot()).version).toBe("codex-cli 0.162.1");
    expect(fx.instance.models.options.map((model) => model.id)).toContain("gpt-6.1-sol");
  });

  it("passes -c overrides from the CLI setting after app-server, before its own", async () => {
    const dump = join(fx.scratch, "cli-overrides.json"); process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({
      cli: `${FAKE_CLI} -c 'skills.config=[{name="docs",enabled=false}]' --config=model_verbosity=low`,
      environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") },
    });
    await fx.instance.adapter.sendTurn({ threadId: "cli-overrides", text: "Fixture" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const { argv } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
    expect(argv.slice(0, 5)).toEqual(["app-server", "-c", 'skills.config=[{name="docs",enabled=false}]', "-c", "model_verbosity=low"]);
    // The driver's own overrides still come later, so they keep the last word.
    expect(argv.indexOf("features.computer_use=false")).toBeGreaterThan(4);
  });

  it("splits Codex config overrides from the rest of the CLI setting", () => {
    expect(codexCliOverrides("codex")).toEqual({ cli: "codex", overrides: [] });
    expect(codexCliOverrides("npx -y @openai/codex")).toEqual({ cli: "npx -y @openai/codex", overrides: [] });
    expect(codexCliOverrides("codex -c a.b=1 --config c=2 --config=d=x -p work")).toEqual({
      cli: "codex -p work", overrides: ["-c", "a.b=1", "-c", "c=2", "-c", "d=x"],
    });
    expect(codexCliOverrides("'/Applications/My Codex/codex' -c a=1")).toEqual({
      cli: '"/Applications/My Codex/codex"', overrides: ["-c", "a=1"],
    });
    // Not a key=value override (npx's own -c), so it stays with the launcher.
    expect(codexCliOverrides("npx -c 'codex'")).toEqual({ cli: "npx -c 'codex'", overrides: [] });
  });

  it("updates the selected Codex executable instead of installing a second copy", () => {
    expect(codexUpdateCommand("codex", "darwin")).toBe("codex update");
    expect(codexUpdateCommand("'/Applications/My Codex/codex'", "darwin")).toBe(
      "'/Applications/My Codex/codex' update",
    );
    expect(codexUpdateCommand("'C:\\Program Files\\Codex\\codex.exe'", "win32")).toBe(
      "& 'C:\\Program Files\\Codex\\codex.exe' update",
    );
    expect(codexUpdateCommand("/usr/local/bin/ag codex", "darwin")).toBe(
      "'/usr/local/bin/ag' 'codex' update",
    );
    expect(codexUpdateCommand("'C:\\Program Files\\ag.exe' codex", "win32")).toBe(
      "& 'C:\\Program Files\\ag.exe' 'codex' update",
    );
  });

  it("shows no update card on My Cloud, whose Codex updates with the Cloud", async () => {
    expect(await codexReleaseUpdate("0.150.0", "codex", false)).toMatchObject({ title: "Update Codex to 0.156.1", command: "codex update" });
    expect(await codexReleaseUpdate("0.150.0", "codex", true)).toBeUndefined();
    expect(await codexReleaseUpdate("0.156.1", "codex", true)).toBeUndefined();
  });

  it("marks a Codex 401 as setup so the UI offers sign-in instead of Retry", async () => {
    await fx.create({ mode: "unauthorized" });
    await fx.instance.adapter.sendTurn({ threadId: "t-unauthorized", text: "hi" });

    const error = await fx.recorder.until((event) => event.type === "runtime.error");
    expect(error).toMatchObject({ setup: true });
    await expect(fx.recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({
      ok: false,
      stopReason: "auth_required",
    });
  });

  it.each(["safety-rpc", "safety-completion", "safety-notification"])("surfaces %s once without retrying or asking for login", async (mode) => {
    await fx.create({ mode });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-safety", text: "Deploy my site", approvalMode: "full" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "provider_safety" });
    const errors = fx.recorder.events.filter((e) => e.type === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: expect.stringContaining("blocked by our safety systems") });
    expect(errors[0]).not.toHaveProperty("setup");
    expect(fx.recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  });
});
