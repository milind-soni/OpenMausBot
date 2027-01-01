// Claude turns on the fake CLI, part 4; the fixture is server/testing/claude-driver-turns.ts.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { STEERED_CONTINUATION_GRACE_MS } from "./claude.ts";
import { TEAM_TOOLS_FAILED } from "./team-tools.ts";
import * as procs from "../procs.ts";
import { askAnswers, dumpedPid, fakeAsks, useClaudeTurns } from "../testing/claude-driver-turns.ts";
describe("ClaudeDriver turns (fake CLI)", () => {
  const fx = useClaudeTurns();

  it("mounts the user's connected apps and claims the capability that gates them", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    expect(fx.instance.adapter.capabilities.composioMcp).toBe(true);
    await fx.instance.adapter.sendTurn({
      threadId: "t-composio",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { OMB_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
        },
      },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.composio).toMatchObject({
      command: process.execPath,
      args: ["/tmp/connector-proxy.js"],
      env: { OMB_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp" },
    });
    expect(JSON.stringify(seen.argv)).not.toContain("ak_test");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__composio");
  });

  it.each([
    ["a completed turn", "happy"],
    ["a crashed turn", "exit-early"],
  ])("keeps MCP credentials off argv and deletes the private files after %s", async (_label, mode) => {
    await fx.create(mode);
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-cleanup",
      text: "hi",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { OMB_CONNECTOR_UPSTREAM_URL: "https://example.test/mcp-secret-upstream" },
        },
      },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    // The servers reach the CLI in a private file named on argv, never on argv itself (readable through `ps`).
    const configPath = seen.argv[seen.argv.indexOf("--mcp-config") + 1] as string;
    expect(configPath).toMatch(/omb-claude-/);
    expect(JSON.stringify(seen.argv)).not.toContain("mcp-secret-upstream");
    expect(seen.mcpConfig.mcpServers.composio).toBeTruthy();
    expect(seen.argv[seen.argv.indexOf("--settings") + 1]).toBe(join(dirname(configPath), "settings.json"));
    if (process.platform !== "win32") expect(seen.settingsMode).toBe(0o600); // Windows keeps no POSIX mode
    await vi.waitFor(() => expect(existsSync(dirname(configPath))).toBe(false));
  });

  it("mounts local CUA without pre-allowing its computer namespace", async () => {
    await fx.create();
    const dump = join(fx.scratch, "local-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "t-local",
      text: "inspect the desktop",
      integrations: {
        localComputer: {
          command: "/opt/cua driver/cua-driver",
          args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
          env: { CUA_DRIVER_EMBEDDED: "1" },
          platform: "linux",
          generation: "generation-1",
          scope: "local-computer",
        },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.computer).toEqual({
      command: "/opt/cua driver/cua-driver",
      args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
      env: { CUA_DRIVER_EMBEDDED: "1" },
    });
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).not.toContain("mcp__computer");
    expect(fx.instance.adapter.capabilities.localComputerMcp).toBe(true);
  });

  it("mounts a cloud computer without pre-allowing its tools", async () => {
    await fx.create();
    const dump = join(fx.scratch, "cloud-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.instance.adapter.sendTurn({
      threadId: "t-cloud",
      text: "fill in the form",
      approvalMode: "ask",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: ["/fake/harness-mcp", "computer"],
          env: { OMB_HARNESS_URL: "http://127.0.0.1:1" },
          platform: "linux",
        },
      },
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.computer).toBeDefined();
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1];
    expect(allowed).not.toContain("mcp__computer");
  });

  it("asks before a cloud computer acts, with session allowance like a command", async () => {
    fakeAsks([{ tool_name: "mcp__computer__click", input: { x: 1, y: 2 } }]);
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({
      threadId: "t-cloud-ask",
      text: "go",
      approvalMode: "ask",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: ["/fake/harness-mcp", "computer"],
          env: {},
          platform: "linux",
        },
      },
    });
    await fx.recorder.until((e) => e.type === "session.started");

    const opened = await fx.recorder.until((e) => e.type === "request.opened") as { requestId: string };
    expect(opened).toMatchObject({ requestType: "permission", tool: "mcp__computer__click" });
    expect(opened).toHaveProperty("allowSession", true);
    expect(opened).toHaveProperty("approvalScope", undefined);
    await fx.instance.adapter.respondToRequest("t-cloud-ask", opened.requestId, { behavior: "deny" });

    await fx.instance.adapter.interruptTurn("t-cloud-ask");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("resumes with --resume when a cursor exists and reports that session id", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const image = Buffer.from([0x47, 0x49, 0x46, 0x38]);
    const imagePath = join(fx.scratch, "resume.gif");
    writeFileSync(imagePath, image);

    await fx.instance.adapter.sendTurn({
      threadId: "t-resume",
      text: "",
      images: [{ path: imagePath, mime: "image/gif", bytes: image.length }],
      resumeCursor: "sess-123",
    });
    const started = await fx.recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "sess-123" });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--resume");
    expect(seen.argv).not.toContain("--session-id");
    expect(seen.prompt.message.content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/gif", data: image.toString("base64") },
      },
    ]);
  });

  it("rejects a second turn while one is in flight", async () => {
    await fx.create("hang");
    await fx.instance.adapter.sendTurn({ threadId: "t-busy", text: "one" });
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-busy", text: "reset", sessionReset: true })).rejects.toThrow(/already running/);
    expect(fx.instance.adapter.hasSession("t-busy")).toBe(true);
    await fx.instance.adapter.interruptTurn("t-busy");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  it("ends a stopped turn with the CLI's own result and runs the next turn on the same process", async () => {
    const release = join(fx.scratch, "stop-keeps-release");
    const dump = join(fx.scratch, "stop-keeps-dump.json");
    const interrupts = join(fx.scratch, "stop-keeps-interrupts.log");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create("hang", { FAKE_CLAUDE_RELEASE: release, FAKE_CLAUDE_INTERRUPT_LOG: interrupts });
    const threadId = "t-stop-keeps";
    const first = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "session.started" && e.turnId === first.turnId);
    const firstPid = dumpedPid(dump);
    void fx.instance.adapter.interruptTurn(threadId);
    const second = fx.instance.adapter.sendTurn({ threadId, text: "second" });
    expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(readFileSync(interrupts, "utf8").trim()).toBe(String(firstPid));
    writeFileSync(release, "go");
    const { turnId } = await second;
    expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    expect(dumpedPid(dump)).toBe(firstPid);
    const order = fx.recorder.events.filter((e) => (e.type === "turn.completed" && e.turnId === first.turnId) || (e.type === "turn.started" && e.turnId === turnId));
    expect(order.map((e) => e.type)).toEqual(["turn.completed", "turn.started"]);
    expect(fx.recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  it("resumes the next turn on a fresh process when the warm one is gone before it takes it", async () => {
    const gone = join(fx.scratch, "gone-after-turn");
    const dump = join(fx.scratch, "gone-after-turn-dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.create(undefined, { FAKE_CLAUDE_GONE_AFTER_TURN: gone });
    const threadId = "t-gone-after-turn";
    const first = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const firstPid = dumpedPid(dump);
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    const sessionId = argv[argv.indexOf("--session-id") + 1];
    await expect.poll(() => existsSync(`${gone}.closed`)).toBe(true);
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "second", resumeCursor: sessionId });
    writeFileSync(gone, "go");
    expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.pid).not.toBe(firstPid);
    expect(seen.argv[seen.argv.indexOf("--resume") + 1]).toBe(sessionId);
    expect(seen.prompt.message.content).toBe("second");
    expect(fx.recorder.events.filter((e) => e.type === "runtime.error" || e.type === "turn.retrying")).toEqual([]);
  });

  it.each([false, true])("interrupt kills the turn and settles it as interrupted, not hung (retained: %s)", async (retained) => {
    const gate = join(fx.scratch, "stop-interrupt.gate");
    const dump = join(fx.scratch, "stop-interrupt-dump.json");
    await fx.create("slow", { FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_DUMP: dump });
    const threadId = `t-int-${retained}`;
    let retainedPid: number | undefined;
    if (retained) {
      writeFileSync(gate, "finish");
      const first = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      rmSync(gate);
      retainedPid = dumpedPid(dump);
    }
    const running = await fx.instance.adapter.sendTurn({ threadId, text: "go" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === running.turnId);
    const spawnedItsOwnProcess = dumpedPid(dump) !== retainedPid;
    expect(spawnedItsOwnProcess).toBe(!retained);

    await fx.instance.adapter.interruptTurn(threadId);
    const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === running.turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(fx.recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
  });

  it("refuses steering and retires approvals once interrupted, then keeps the process", async () => {
    const finishGate = join(fx.scratch, "finish-gate");
    const dump = join(fx.scratch, "interrupt-dump.json");
    const log = join(fx.scratch, "interrupt-asks.jsonl");
    const threadId = "t-stop-steer";
    fakeAsks([{ tool_name: "Bash", input: { command: "sleep 60" } }], log);
    await fx.create("slow", { FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate, FAKE_CLAUDE_DUMP: dump });
    const running = await fx.instance.adapter.sendTurn({ threadId, text: "stop this turn" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened" && e.turnId === running.turnId) as { requestId: string };
    const stoppedPid = fx.instance.adapter.enginePid!(threadId);
    const openedBefore = fx.recorder.events.filter((e) => e.type === "request.opened").length;
    await fx.instance.adapter.interruptTurn(threadId);
    await expect(fx.instance.adapter.steer!(threadId, "replacement")).resolves.toBe("refused");
    expect(fx.recorder.events).toContainEqual(expect.objectContaining({
      type: "request.resolved", requestId: opened.requestId, behavior: "deny", source: "system",
    }));
    await expect.poll(() => askAnswers(log)[0]?.answer).toMatchObject({ behavior: "deny", message: "OpenMausBot: the turn ended" });
    await expect(fx.instance.adapter.respondToRequest(threadId, opened.requestId, { behavior: "allow" })).resolves.toBe("unavailable");
    expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === running.turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(fx.recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(openedBefore);

    writeFileSync(finishGate, "finish");
    const replacement = await fx.instance.adapter.sendTurn({ threadId, text: "replacement" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === replacement.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).pid).toBe(stoppedPid);
    expect(fx.recorder.events).toContainEqual(expect.objectContaining({
      type: "item.completed", turnId: replacement.turnId, text: "reply to: replacement",
    }));
  });

  it.each([false, true])("settles an interrupted turn once the root closes, even with tree uncertainty (retained: %s)", async (retained) => {
    const gate = join(fx.scratch, "retry-stop.gate");
    // A CLI that does not end the turn when interrupted is stopped once the wait for it lapses.
    vi.stubEnv("FAKE_CLAUDE_INTERRUPT_SCALE", "0.05");
    await fx.create("slow", { FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_IGNORE_INTERRUPT: "1" });
    const threadId = `t-retry-stop-${retained}`;
    if (retained) {
      writeFileSync(gate, "finish");
      const first = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
      await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
      rmSync(gate);
    }
    const running = await fx.instance.adapter.sendTurn({ threadId, text: "stop then retry" });
    await fx.recorder.until((event) => event.type === "item.completed" && event.itemType === "tool" && event.turnId === running.turnId);
    const kill = procs.killCliTree;
    const uncertain = vi.spyOn(procs, "killCliTree").mockImplementation(async (child) => {
      await kill(child, 0); // The root closes, but tree verification is uncertain.
      return false;
    });
    try {
      await fx.instance.adapter.interruptTurn(threadId);
      await fx.recorder.until((event) => event.type === "runtime.error" && event.message.includes("could not be confirmed stopped"));
      expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === running.turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(fx.instance.adapter.hasSession(threadId)).toBe(false);
      expect(fx.recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === running.turnId)).toHaveLength(1);
    } finally {
      uncertain.mockRestore();
    }

    writeFileSync(gate, "finish");
    const replacement = await fx.instance.adapter.sendTurn({ threadId, text: "replacement" });
    expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === replacement.turnId)).toMatchObject({ ok: true });
  });

  it("closes an interrupted turn even when the tool call's tree stays unconfirmed", async () => {
    const release = join(fx.scratch, "unconfirmed-release");
    vi.stubEnv("FAKE_CLAUDE_INTERRUPT_SCALE", "0.05");
    await fx.create(undefined, {
      FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Bash", input: { command: "sleep 60" }, hold: "idle" }]),
      FAKE_CLAUDE_RELEASE: release, FAKE_CLAUDE_IGNORE_INTERRUPT: "1",
    });
    const threadId = "t-unconfirmed-stop";
    const running = await fx.instance.adapter.sendTurn({ threadId, text: "hold the tool" });
    await fx.recorder.until((event) => event.type === "item.started" && event.itemType === "tool" && event.turnId === running.turnId);
    const kill = procs.killCliTree;
    const uncertain = vi.spyOn(procs, "killCliTree").mockImplementation(async (child) => {
      await kill(child, 0); // the engine itself is gone; only the tree answer stays unknown
      return false;
    });
    try {
      await fx.instance.adapter.interruptTurn(threadId);
      await fx.recorder.until((event) => event.type === "runtime.error" && event.message.includes("could not be confirmed stopped"));
      expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === running.turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(fx.instance.adapter.hasSession(threadId)).toBe(false);
      expect(fx.recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === running.turnId)).toHaveLength(1);
    } finally {
      uncertain.mockRestore();
      writeFileSync(release, "go");
    }
    const replacement = await fx.instance.adapter.sendTurn({ threadId, text: "replacement" });
    expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === replacement.turnId)).toMatchObject({ ok: true });
  });

  it("warns only once when the late close also fails to confirm the stop", async () => {
    const release = join(fx.scratch, "unconfirmed-warn-once");
    vi.stubEnv("FAKE_CLAUDE_INTERRUPT_SCALE", "0.05");
    await fx.create(undefined, {
      FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Bash", input: { command: "sleep 60" }, hold: "idle" }]),
      FAKE_CLAUDE_RELEASE: release, FAKE_CLAUDE_IGNORE_INTERRUPT: "1",
    });
    const threadId = "t-unconfirmed-warn-once";
    const running = await fx.instance.adapter.sendTurn({ threadId, text: "hold the tool" });
    await fx.recorder.until((event) => event.type === "item.started" && event.itemType === "tool" && event.turnId === running.turnId);
    const kill = procs.killCliTree;
    const uncertain = vi.spyOn(procs, "killCliTree").mockImplementation(async (child) => {
      await kill(child, 0); // the engine itself is gone; only the tree answer stays unknown
      return false;
    });
    try {
      await fx.instance.adapter.interruptTurn(threadId);
      expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === running.turnId)).toMatchObject({ ok: false, stopReason: "interrupted" });
      // The root's late close finalizes through the same unconfirmed tree; the warning must not repeat.
      await vi.waitFor(() => expect(uncertain.mock.results.length).toBeGreaterThanOrEqual(2));
      await uncertain.mock.results[1].value;
      expect(fx.recorder.events.filter((event) => event.type === "runtime.error" && event.message.includes("could not be confirmed stopped"))).toHaveLength(1);
    } finally {
      uncertain.mockRestore();
      writeFileSync(release, "go");
    }
    const replacement = await fx.instance.adapter.sendTurn({ threadId, text: "replacement" });
    expect(await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === replacement.turnId)).toMatchObject({ ok: true });
  });

  it("a message sent mid-turn is steered into the running turn", async () => {
    const finishGate = join(fx.scratch, "steer-finish.gate");
    const received = join(fx.scratch, "steer-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-steer", text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    expect(fx.instance.adapter.capabilities.queueing).toBe(true);
    await expect(fx.instance.adapter.steer!("t-steer", "and also this")).resolves.toBe("steered");
    // An 800ms timer can finish before a loaded CI runner resumes this test's continuation.
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    const reply = fx.recorder.events.find(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.startsWith("reply to:"),
    ) as { text: string };
    expect(reply.text).toContain("steered: and also this");
    expect(fx.recorder.events.every((e) => e.turnId === turnId)).toBe(true);
    await expect(fx.instance.adapter.steer!("t-steer", "late")).resolves.toBe("refused");
  });

  it("steers messages sent while the turn's process is still being prepared into that turn, in their order", async () => {
    const finishGate = join(fx.scratch, "early-steer-finish.gate");
    const steers = join(fx.scratch, "early-steers.jsonl");
    await fx.create("slow", { FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate, FAKE_CLAUDE_STEER_LOG: steers });
    const started = fx.instance.adapter.sendTurn({ threadId: "t-early-steer", text: "first" });
    const early = ["second", "third"].map((text) => fx.instance.adapter.steer!("t-early-steer", text));
    await expect(Promise.all(early)).resolves.toEqual(["steered", "steered"]);
    await expect.poll(() => existsSync(steers) ? readFileSync(steers, "utf8").trim().split("\n") : []).toEqual([JSON.stringify("second"), JSON.stringify("third")]);
    writeFileSync(finishGate, "finish");
    expect(await fx.recorder.until((e) => e.type === "turn.completed")).toMatchObject({ turnId: (await started).turnId, ok: true });
  });

  it("ends a turn that is stopped before it has its process, and leaves the messages sent into it for the next one", async () => {
    await fx.create("hang");
    const started = fx.instance.adapter.sendTurn({ threadId: "t-early-stop", text: "first" });
    const sentBefore = fx.instance.adapter.steer!("t-early-stop", "second");
    await fx.instance.adapter.interruptTurn("t-early-stop");
    const sentAfter = fx.instance.adapter.steer!("t-early-stop", "third");
    const { turnId } = await started;
    await expect(Promise.all([sentBefore, sentAfter])).resolves.toEqual(["refused", "refused"]);
    expect(await fx.recorder.until((e) => e.type === "turn.completed")).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
  });

  it("refuses a message sent into a turn that then could not start", async () => {
    await fx.create();
    const started = fx.instance.adapter.sendTurn({ threadId: "t-no-start", text: "first", images: [{ path: join(fx.scratch, "gone.png"), mime: "image/png", bytes: 1 }] });
    const early = fx.instance.adapter.steer!("t-no-start", "second");
    await expect(started).rejects.toThrow();
    await expect(early).resolves.toBe("refused");
  });

  it("steers images into the running turn as native blocks, and refuses a picture it cannot read", async () => {
    const finishGate = join(fx.scratch, "steer-images-finish.gate");
    const received = join(fx.scratch, "steer-images-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    expect(fx.instance.adapter.capabilities.steerImages).toBe(true);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
    const pngPath = join(fx.scratch, "steered.png");
    writeFileSync(pngPath, png);
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-steer-images", text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");

    await expect(fx.instance.adapter.steer!("t-steer-images", "gone", [
      { path: join(fx.scratch, "missing.png"), mime: "image/png", bytes: 4 },
    ])).resolves.toBe("refused");
    await expect(fx.instance.adapter.steer!("t-steer-images", "look at this", [
      { path: pngPath, mime: "image/png", bytes: png.length },
    ])).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    const reply = fx.recorder.events.find(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text.startsWith("reply to:"),
    ) as { text: string };
    expect(reply.text).toContain("steered: [image] look at this");
    expect(reply.text).not.toContain("gone");
    expect(fx.recorder.events.every((e) => e.turnId === turnId)).toBe(true);

    await flushNativeLog("t-steer-images");
    const nativeLog = readFileSync(join(NATIVE_DIR, "t-steer-images.ndjson"), "utf8");
    expect(nativeLog).not.toContain(png.toString("base64"));
    const steer = nativeLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((row) => row.dir === "out" && row.source === "claude.sdk.message")
      .at(-1)?.msg;
    expect(steer.uuid).toEqual(expect.any(String));
    expect(steer.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: `[image data: ${png.toString("base64").length} base64 chars]` } },
      { type: "text", text: "look at this" },
    ]);
  });

  it("keeps the turn open while a steered message the CLI could not fold runs as its next native turn", async () => {
    // The CLI folds a mid-turn message only before a model call that has not started; words landing during
    // the last call run as its next turn. This fake sends no queued_turn_count, like an older CLI.
    const finishGate = join(fx.scratch, "late-steer-first.gate");
    const continuationGate = join(fx.scratch, "late-steer-continuation.gate");
    const received = join(fx.scratch, "late-steer-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-late-steer", text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!("t-late-steer", "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await fx.recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.indexOf(completed)).toBeGreaterThan(fx.recorder.events.indexOf(answered));
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toHaveLength(2);
    expect(fx.recorder.events.every((e) => e.turnId === turnId)).toBe(true);
    expect(completed).toMatchObject({ ok: true, cost: 0.02, usage: { input: 24, output: 10, cachedInput: 4 } });
    await expect(fx.instance.adapter.steer!("t-late-steer", "late")).resolves.toBe("refused");
  });

  it("books a steered continuation on a retained process's second turn at that turn's share", async () => {
    // Process totals 0.01, 0.02 (held for the steer), then 0.03: the second logical turn cost 0.02.
    const finishGate = join(fx.scratch, "retained-steer-finish.gate");
    const continuationGate = join(fx.scratch, "retained-steer-continuation.gate");
    const received = join(fx.scratch, "retained-steer-received");
    const dump = join(fx.scratch, "retained-steer-dump.json");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_DUMP: dump,
    });
    const threadId = "t-retained-steer";
    writeFileSync(finishGate, "finish");
    const first = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    const firstDone = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(firstDone).toMatchObject({ ok: true, cost: 0.01 });
    const launch = dumpedPid(dump);
    rmSync(finishGate);

    const second = await fx.instance.adapter.sendTurn({ threadId, text: "second" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool" && e.turnId === second.turnId);
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(dumpedPid(dump)).toBe(launch);
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
    expect(done).toMatchObject({ ok: true, cost: 0.02, usage: { input: 24, output: 10, cachedInput: 4 } });
  });

  it("holds on queued_turn_count 0 too: 2.1.282 reports 0 for words waiting on stdin, then runs them next", async () => {
    const finishGate = join(fx.scratch, "zero-first.gate");
    const continuationGate = join(fx.scratch, "zero-continuation.gate");
    const received = join(fx.scratch, "zero-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "zero",
    });
    const threadId = "t-late-steer-zero";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await fx.recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.indexOf(completed)).toBeGreaterThan(fx.recorder.events.indexOf(answered));
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.every((e) => e.turnId === turnId)).toBe(true);
  });

  it("holds on the CLI's own queued_turn_count after a fold seam the steer had already missed", async () => {
    const finishGate = join(fx.scratch, "count-first.gate");
    const continuationGate = join(fx.scratch, "count-continuation.gate");
    const received = join(fx.scratch, "count-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "count",
    });
    const threadId = "t-late-steer-count";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await fx.recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.indexOf(completed)).toBeGreaterThan(fx.recorder.events.indexOf(answered));
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "tool")).toHaveLength(4);
    expect(fx.recorder.events.every((e) => e.turnId === turnId)).toBe(true);
  });

  it("holds for a steer that the next tool result did not take in, without the CLI's count", async () => {
    const finishGate = join(fx.scratch, "seam-first.gate");
    const continuationGate = join(fx.scratch, "seam-continuation.gate");
    const received = join(fx.scratch, "seam-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "zero",
    });
    const threadId = "t-late-steer-seam";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(continuationGate, "finish");
    writeFileSync(finishGate, "finish");
    const answered = await fx.recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and also this",
    );
    const completed = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.indexOf(completed)).toBeGreaterThan(fx.recorder.events.indexOf(answered));
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.every((e) => e.turnId === turnId)).toBe(true);
  });

  it("closes the turn at once on a steer the CLI echoed as taken in", async () => {
    const finishGate = join(fx.scratch, "folded-first.gate");
    const received = join(fx.scratch, "folded-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_VERSION: "2.1.282", // CLAUDE_REPLAY_FLOOR: the CLI echoes steers
    });
    const threadId = "t-folded-steer";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const completed = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({ turnId, ok: true });
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    await flushNativeLog(threadId);
    const nativeLog = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(nativeLog).toContain('"isReplay":true');
    expect(nativeLog).not.toContain('"hold"');
  });

  it("holds a folded steer's result for the grace on a CLI that does not echo", async () => {
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "0.05";
    const finishGate = join(fx.scratch, "folded-old-first.gate");
    const received = join(fx.scratch, "folded-old-received");
    const dump = join(fx.scratch, "folded-old-dump.json");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_SLOW_TAIL_TOOL: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_DUMP: dump,
      FAKE_CLAUDE_VERSION: "2.1.281",
    });
    await fx.instance.snapshot();
    const threadId = "t-folded-steer-old";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const completed = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({ turnId, ok: true });
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--replay-user-messages");
    await flushNativeLog(threadId);
    expect(readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")).toContain('"hold"');
  });

  it("does not end the turn before the continuation of a steered message that the CLI announces late", async () => {
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "0.05"; // the 2 s grace as 100 ms
    const finishGate = join(fx.scratch, "late-init-first.gate");
    const continuationGate = join(fx.scratch, "late-init-continuation.gate");
    const initGate = join(fx.scratch, "late-init-init.gate");
    const received = join(fx.scratch, "late-init-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_VERSION: "2.1.282",
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "zero",
    });
    const threadId = "t-late-init";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fx.recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
    writeFileSync(initGate, "go");
    writeFileSync(continuationGate, "finish");
    const done = await fx.recorder.until((event) => event.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: true });
    expect(fx.recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text" && event.text === "reply to: and also this")).toBe(true);
  });

  it("closes a session whose pending steer never starts", async () => {
    process.env.FAKE_CLAUDE_STEER_SILENCE_SCALE = "0.01";
    const finishGate = join(fx.scratch, "missing-steer-first.gate");
    const initGate = join(fx.scratch, "missing-steer-init.gate");
    const continuationGate = join(fx.scratch, "missing-steer-continuation.gate");
    const received = join(fx.scratch, "missing-steer-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_VERSION: "2.1.282",
      FAKE_CLAUDE_QUEUED_TURN_COUNT: "zero",
    });
    const threadId = "t-missing-steer";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((event) => event.type === "item.completed" && event.itemType === "tool");
    expect(await fx.instance.adapter.steer!(threadId, "and also this")).toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const done = await fx.recorder.until((event) => event.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "steer_timeout" });
    const ended = fx.recorder.events.length;
    writeFileSync(initGate, "go");
    writeFileSync(continuationGate, "finish");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fx.recorder.events.slice(ended).filter((event) => "turnId" in event && event.turnId === turnId)).toEqual([]);
  });

  it("Stop during the held window, before the continuation's init, settles the one turn as interrupted", async () => {
    // a long grace so the hold cannot lapse on its own while the test looks
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "5";
    const finishGate = join(fx.scratch, "held-stop-first.gate");
    const continuationGate = join(fx.scratch, "held-stop-continuation.gate");
    const initGate = join(fx.scratch, "held-stop-init.gate");
    const received = join(fx.scratch, "held-stop-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const threadId = "t-held-stop";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const nativeLog = join(NATIVE_DIR, `${threadId}.ndjson`);
    await expect.poll(() => existsSync(nativeLog) && readFileSync(nativeLog, "utf8").includes('"hold"')).toBe(true);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
    expect(fx.recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    await fx.instance.adapter.interruptTurn(threadId);
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.filter((e) => e.type === "session.started")).toHaveLength(1);
  });

  it("keeps a Stop in the held window an interrupt when the grace lapses before the CLI exits", async () => {
    // taskkill is asynchronous on Windows: the lapsing grace must leave the turn to the Stop.
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "0.5";
    const finishGate = join(fx.scratch, "held-slow-stop-first.gate");
    const continuationGate = join(fx.scratch, "held-slow-stop-continuation.gate");
    const initGate = join(fx.scratch, "held-slow-stop-init.gate");
    const received = join(fx.scratch, "held-slow-stop-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
      FAKE_CLAUDE_EXIT_DELAY_MS: String(STEERED_CONTINUATION_GRACE_MS),
    });
    const threadId = "t-held-slow-stop";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const nativeLog = join(NATIVE_DIR, `${threadId}.ndjson`);
    await expect.poll(() => existsSync(nativeLog) && readFileSync(nativeLog, "utf8").includes('"hold"')).toBe(true);
    await fx.instance.adapter.interruptTurn(threadId);
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("gives a steer that lands while a result is held the whole grace", async () => {
    // Grace 3 s, the second steer 2 s in, the continuations let out 3.8 s in.
    process.env.FAKE_CLAUDE_STEER_GRACE_SCALE = "1.5";
    const finishGate = join(fx.scratch, "regrace-first.gate");
    const continuationGate = join(fx.scratch, "regrace-continuation.gate");
    const initGate = join(fx.scratch, "regrace-init.gate");
    const received = join(fx.scratch, "regrace-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_INIT_GATE: initGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const threadId = "t-held-regrace";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    const nativeLog = join(NATIVE_DIR, `${threadId}.ndjson`);
    await expect.poll(() => existsSync(nativeLog) && readFileSync(nativeLog, "utf8").includes('"hold"'), { interval: 20 }).toBe(true);
    const heldAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await expect(fx.instance.adapter.steer!(threadId, "and one more")).resolves.toBe("steered");
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, heldAt + 3_800 - Date.now())));
    writeFileSync(continuationGate, "finish");
    writeFileSync(initGate, "init");
    const second = await fx.recorder.until(
      (e) => e.type === "item.completed" && e.itemType === "assistant_text" && (e as { text: string }).text === "reply to: and one more",
    );
    const completed = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(completed).toMatchObject({ turnId, ok: true });
    expect(fx.recorder.events.indexOf(completed)).toBeGreaterThan(fx.recorder.events.indexOf(second));
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("closes a steered continuation that announces itself and then stays silent", async () => {
    // Only the silence bound is scaled down (30 s → 600 ms); the 2 s grace before `init` stays, so a slow
    // worker cannot lapse the hold before the driver reads the init frame.
    process.env.FAKE_CLAUDE_STEER_SILENCE_SCALE = "0.02";
    const finishGate = join(fx.scratch, "silent-first.gate");
    const continuationGate = join(fx.scratch, "silent-continuation.gate");
    const received = join(fx.scratch, "silent-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_LATE_STEER_SILENT: "1",
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const threadId = "t-silent-continuation";
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!(threadId, "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    await fx.recorder.until(() => fx.recorder.events.filter((e) => e.type === "session.started").length === 2);
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: true, stopReason: "end_turn" });
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error" && e.message.includes("steered"))).toBe(true);
    await expect(fx.instance.adapter.steer!(threadId, "late")).resolves.toBe("refused");
  });

  it("Stop during a steered continuation settles the one turn as interrupted", async () => {
    const finishGate = join(fx.scratch, "late-steer-stop-first.gate");
    const continuationGate = join(fx.scratch, "late-steer-stop-continuation.gate");
    const received = join(fx.scratch, "late-steer-stop-received");
    await fx.create("slow", {
      FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate,
      FAKE_CLAUDE_LATE_STEER_GATE: continuationGate,
      FAKE_CLAUDE_STEER_RECEIVED: received,
    });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-late-steer-stop", text: "first" });
    await fx.recorder.until((e) => e.type === "item.completed" && e.itemType === "tool");
    await expect(fx.instance.adapter.steer!("t-late-steer-stop", "and also this")).resolves.toBe("steered");
    await expect.poll(() => existsSync(received)).toBe(true);
    writeFileSync(finishGate, "finish");
    await expect.poll(() => fx.recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "tool").length).toBe(2);
    await fx.instance.adapter.interruptTurn("t-late-steer-stop");
    const done = await fx.recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ turnId, ok: false, stopReason: "interrupted" });
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it.each([false, true])("reuses the live process for the next compatible turn, explicit cursor: %s", async (withCursor) => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-live", text: "one" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const dumpBefore = dumpedPid(dump);
    const announced = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const second = await fx.instance.adapter.sendTurn({ threadId: "t-live", text: "two", ...(withCursor ? { resumeCursor: announced } : {}) });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(dumpedPid(dump)).toBe(dumpBefore);
    expect(fx.recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
  });

  it("says when its team tools did not start, and starts the next turn in a new process that reconnects them", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_MCP_FAILED: "agents" });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const first = await fx.instance.adapter.sendTurn({ threadId: "t-team-tools", text: "one" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(fx.recorder.events.filter((e) => e.type === "runtime.notice").map((e) => (e as { message: string }).message)).toEqual([TEAM_TOOLS_FAILED]);
    const failedLaunch = dumpedPid(dump);
    const second = await fx.instance.adapter.sendTurn({ threadId: "t-team-tools", text: "two" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(dumpedPid(dump)).not.toBe(failedLaunch);
  });

  it("reports which of the turn's own MCP servers did not connect, and none of OpenMausBot's", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_MCP_FAILED: "agents,blender,stranger" });
    const custom = { blender: { command: "/usr/bin/python3", args: ["/srv/blender.py"], env: {} }, notes: { command: "npx", args: ["notes-mcp"], env: {} } };
    const turn = await fx.instance.adapter.sendTurn({ threadId: "t-custom-failed", text: "one", integrations: { custom } });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turn.turnId);
    expect(fx.recorder.events.filter((e) => e.type === "session.started").map((e) => (e as { mcpFailed?: string[] }).mcpFailed)).toEqual([["blender"]]);
  });

  it("starts the next turn in a new process after a configured server did not connect, so it reconnects", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_MCP_FAILED: "blender" });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const custom = { blender: { command: "/usr/bin/python3", args: ["/srv/blender.py"], env: {} } };
    const first = await fx.instance.adapter.sendTurn({ threadId: "t-custom-reconnect", text: "one", integrations: { custom } });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const failedLaunch = dumpedPid(dump);
    const second = await fx.instance.adapter.sendTurn({ threadId: "t-custom-reconnect", text: "two", integrations: { custom } });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(dumpedPid(dump)).not.toBe(failedLaunch);
  });

  it("lets the app's own try of an address count once a first turn waited for it in vain, unless a proxy is set", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_MCP_FAILED: "office" });
    const office = { type: "http" as const, url: "https://tools.office.example/mcp", headers: {} };
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const countsAfter = async (threadId: string, waitedMs: number) => {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "one", integrations: { custom: { office } } });
      vi.setSystemTime(Date.now() + waitedMs);
      await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      return fx.instance.adapter.connectsUrlMcp?.("office", office);
    };
    expect(await countsAfter("t-office-refused", 0)).toBe(false);
    expect(await countsAfter("t-office-silent", 30_000)).toBe(true);
    vi.stubEnv("HTTPS_PROXY", "http://proxy.example.test:3128");
    expect(fx.instance.adapter.connectsUrlMcp?.("office", office)).toBe(false);
  });

  it("books each turn of a retained process at its own cost, not the process's running total", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const costs: unknown[] = [];
    let launch: number | undefined;
    for (const text of ["one", "two", "three"]) {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-running-total", text });
      costs.push((await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId) as { cost?: unknown }).cost);
      launch ??= dumpedPid(dump);
      expect(dumpedPid(dump)).toBe(launch);
    }
    expect(costs).toEqual([0.01, 0.01, 0.01]);
  });

  it.each([false, true])("books a resumed session's first turn at its own cost, not the total the CLI restored (driver restarted: %s)", async (restarted) => {
    const costState = join(fx.scratch, "cost-state");
    mkdirSync(costState);
    await fx.create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
    const threadId = `t-resumed-cost-${restarted}`;
    const first = await fx.instance.adapter.sendTurn({ threadId, text: "one", system: "Before.", systemStable: "Before." });
    const firstDone = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const announced = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    if (restarted) {
      // an app restart: nothing the driver held in memory survives
      fx.recorder.stop();
      await fx.instance.dispose();
      await fx.create(undefined, { FAKE_CLAUDE_COST_STATE: costState });
    }
    const second = await fx.instance.adapter.sendTurn({ threadId, text: "two", effort: "high", system: "Before.", systemStable: "Before.", resumeCursor: announced });
    const secondDone = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(JSON.parse(readFileSync(join(costState, `${announced}.json`), "utf8")).total).toBe(0.02);
    expect([firstDone, secondDone].map((e) => (e as { cost?: unknown }).cost)).toEqual([0.01, 0.01]);
  });

  it("measures a resumed process from the restored cost even when its first result has none", async () => {
    // An overloaded API answers the first turn after --resume with an error result carrying no total_cost_usd.
    const costState = join(fx.scratch, "cost-state-error");
    mkdirSync(costState);
    const dump = join(fx.scratch, "resumed-error-dump.json");
    await fx.create(undefined, { FAKE_CLAUDE_COST_STATE: costState, FAKE_CLAUDE_RESUMED_API_ERROR: "1", FAKE_CLAUDE_DUMP: dump });
    const threadId = "t-resumed-error-cost";
    const first = await fx.instance.adapter.sendTurn({ threadId, text: "one", system: "Before.", systemStable: "Before." });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    const announced = (fx.recorder.events.find((e) => e.type === "session.started") as { sessionId: string }).sessionId;
    const failed = await fx.instance.adapter.sendTurn({ threadId, text: "two", effort: "high", system: "Before.", systemStable: "Before.", resumeCursor: announced });
    expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === failed.turnId)).toMatchObject({ ok: false, cost: null });
    const launch = dumpedPid(dump);
    const third = await fx.instance.adapter.sendTurn({ threadId, text: "three", effort: "high", system: "Before.", systemStable: "Before.", resumeCursor: announced });
    const thirdDone = await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === third.turnId);
    expect(dumpedPid(dump)).toBe(launch);
    expect(JSON.parse(readFileSync(join(costState, `${announced}.json`), "utf8")).total).toBe(0.02);
    expect(thirdDone).toMatchObject({ ok: true, cost: 0.01 });
  });
});
