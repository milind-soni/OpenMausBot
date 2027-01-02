import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { engineHomes } from "../engine-homes/engine-homes.ts";
import { audienceHome } from "../engine-homes/layout.ts";
import * as procs from "../procs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import {
  MuseCodeDriver, cleanupMuseTempDir, museApprovalMode, museCatalog, museChoice, museModelLabel, museQuestions,
  museServeArgs, museToolOutput, museToolStart,
} from "./muse-code.ts";

const choices = [
  { choiceId: "c-once", label: "Allow once", decision: "approved", scope: "once" },
  { choiceId: "c-session", label: "Allow for this session", decision: "approvedForSession", scope: "session" },
  { choiceId: "c-abort", label: "Reject", decision: "abort", scope: "once" },
];

describe("Muse Code driver", () => {
  it("installs with Meta's installer, signs in with `muse login`, and starts on Muse Wonder", () => {
    expect(MuseCodeDriver.install?.command?.darwin).toBe("curl -fsSL https://dev.meta.ai/install.sh | bash");
    expect(MuseCodeDriver.install?.signInCommand).toBe("muse login");
    expect(MuseCodeDriver.defaultConfig()).toEqual({ cli: "muse" });
    expect(MuseCodeDriver.models.default).toBe("muse-wonder-1.0");
  });

  it("builds the picker from the account's own model list", () => {
    // Muse Code 1.4.9 without a sessionId: isActive marks a session's model, so it is false on every row.
    const listed = museCatalog({ models: [
      { modelId: "muse-wonder-1.0", displayLabel: "muse-wonder-1.0", isDefault: true, isActive: false, contextLimit: null },
      { modelId: "muse-wonder-full-1.0", displayLabel: "muse-wonder-full-1.0", isDefault: false, isActive: false },
      { modelId: "muse-spark-1.3", displayLabel: "Muse Spark 1.3", isActive: false, contextLimit: 500_000 },
      { modelId: "muse-spark-1.3" }, { modelId: 7 }, null,
    ] });
    expect(listed).toEqual({ default: "muse-wonder-1.0", options: [
      { id: "muse-wonder-1.0", label: "Muse Wonder 1.0", contextWindow: 1_048_576 },
      { id: "muse-wonder-full-1.0", label: "Muse Wonder Full 1.0", contextWindow: 1_048_576 },
      { id: "muse-spark-1.3", label: "Muse Spark 1.3", contextWindow: 500_000 },
    ] });
    expect(museCatalog({ models: [{ modelId: "muse-spark-1.3" }] }, "muse-next")?.default).toBe("muse-next");
    expect(museCatalog({ models: [] })).toBeNull();
    expect(museCatalog(null)).toBeNull();
    expect(museModelLabel("muse-spark-1.3-contributor")).toBe("Muse Spark 1.3 Contributor");
  });

  it("runs Full without asking or sandbox, and lets Muse ask on every other level", () => {
    expect(museApprovalMode("full")).toBe("allowAll");
    expect(museServeArgs("full")).toEqual(["serve", "--trust-workspace", "--disable-sandbox"]);
    for (const mode of ["ask", "auto", undefined] as const) {
      expect(museApprovalMode(mode)).toBe("promptUnmatched");
      expect(museServeArgs(mode)).toEqual(["serve", "--trust-workspace"]);
    }
  });

  it("answers an approval with the narrowest matching native choice", () => {
    expect(museChoice(choices, "allow")?.choiceId).toBe("c-once");
    expect(museChoice(choices, "allow", true)?.choiceId).toBe("c-session");
    // A shell ask offers no deny, only Reject.
    expect(museChoice(choices, "deny")?.choiceId).toBe("c-abort");
    expect(museChoice([...choices, { choiceId: "c-deny", label: "Deny", decision: "denied", scope: "once" }], "deny")?.choiceId).toBe("c-deny");
    expect(museChoice(choices.slice(2), "allow")).toBeUndefined();
  });

  it("shows a shell call as its command and reports its exit", () => {
    const item = { itemId: "i1", kind: "toolCall", status: "completed", tool: "bash", args: JSON.stringify({ command: "echo hi\nls" }), visibleOutput: "hi", exitCode: 0 };
    expect(museToolStart(item)).toMatchObject({ title: "bash", summary: "echo hi ls" });
    expect(museToolOutput(item)).toEqual({ ok: true, output: "hi" });
    expect(museToolOutput({ ...item, exitCode: 1 })).toMatchObject({ ok: false });
    expect(museToolOutput({ ...item, status: "failed", failureReason: "denied by policy", visibleOutput: undefined }))
      .toEqual({ ok: false, output: "denied by policy", resultReceipt: "failed" });
    expect(museToolStart({ itemId: "i2", kind: "subagent", status: "inProgress", objective: "Review the diff" }).title).toBe("Review the diff");
  });

  it.each(["verified", "pending", "unknown"])("keeps a compact long tool receipt (%s)", result => {
    const saved = museToolOutput({ itemId: "verify", kind: "toolCall", status: "completed", visibleOutput: JSON.stringify({ padding: "x".repeat(5000), result }) });
    expect(saved.output?.length).toBe(4000);
    expect(saved.resultReceipt).toBe(result === "unknown" ? "uncertain" : result);
  });

  it.each([{ status: "completed", exitCode: 1 }, { status: "failed" }])("retains a failed execution with a partial receipt (%j)", failure => {
    expect(museToolOutput({ itemId: "verify", kind: "toolCall", ...failure, visibleOutput: '{"result":"partial","verified":false}' })).toMatchObject({ ok: false, resultReceipt: "failed" });
  });

  it("turns Muse's questions into card questions keyed by Muse's ids", () => {
    const parsed = museQuestions([
      { id: "q1", header: "City", question: "Which city?", options: [{ label: "Pune" }, { label: "Mumbai" }], selection: { mode: "single" } },
      { id: "q2", header: "Days", question: "Which days?", options: [{ label: "Mon" }, { label: "Tue" }], selection: { mode: "multiple" } },
    ]);
    expect(parsed?.map(({ id, question }) => [id, question.question, question.multiSelect ?? false])).toEqual([
      ["q1", "Which city?", false], ["q2", "Which days?", true],
    ]);
    expect(museQuestions("nope")).toBeNull();
  });

  it("retries temp directory cleanup and logs removal errors without rejecting", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-muse-cleanup-"));
    writeFileSync(join(dir, "probe.txt"), "ok");
    const calls: Array<{ path: string; options: unknown }> = [];
    const warn = vi.fn();
    cleanupMuseTempDir(dir, ((path, options) => {
      calls.push({ path: String(path), options });
    }) as typeof import("node:fs").rmSync, warn);
    expect(calls).toEqual([{ path: dir, options: { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } }]);
    expect(warn).not.toHaveBeenCalled();

    cleanupMuseTempDir(dir, undefined, warn);
    expect(existsSync(dir)).toBe(false);
    expect(warn).not.toHaveBeenCalled();

    const error = Object.assign(new Error("EPERM"), { code: "EPERM" });
    expect(() => cleanupMuseTempDir("ignored-dir", () => {
      throw error;
    }, warn)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[muse-code] Failed to remove temp directory ignored-dir:", error);
  });
});

const FAKE_MUSE_SERVE = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(process.env.FAKE_MUSE_LOG, JSON.stringify({ argv: process.argv.slice(2), home: process.env.HOME }) + "\\n");
const { FAKE_MUSE_TURN, FAKE_MUSE_INTERRUPT, FAKE_MUSE_EXIT_DELAY_MS } = process.env;
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const input = createInterface({ input: process.stdin });
if (FAKE_MUSE_EXIT_DELAY_MS) input.on("close", () => setTimeout(() => process.exit(0), Number(FAKE_MUSE_EXIT_DELAY_MS)));
input.on("line", (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { schema: { fingerprint: "sha256:fake" }, grantedCapabilities: [] } });
  if (method === "model/list") return send({ id, result: { models: [{ modelId: "muse-fake-1.0", isDefault: true }] } });
  if (method === "session/start") return send({ id, result: { session: { sessionId: "s-1", modelId: "muse-fake-1.0" } } });
  if (method === "turn/interrupt" && FAKE_MUSE_INTERRUPT === "refuse") {
    return send({ id, error: { code: -32000, message: "interrupt refused", data: { kind: "invalidState" } } });
  }
  if (method === "turn/interrupt" && FAKE_MUSE_INTERRUPT === "silent") return;
  send({ id, result: { commandId: params.commandId } });
  if (method !== "turn/start" || FAKE_MUSE_TURN === "hang") return;
  const { sessionId, commandId: turnId } = params;
  for (const [method, item] of JSON.parse(process.env.FAKE_MUSE_ITEMS || "[]")) {
    send({ method, params: { sessionId, item: { kind: "toolCall", turnId, tool: "lookup_data", status: "inProgress", ...item } } });
  }
  send({ method: "item/completed", params: { sessionId, item: { itemId: "m1", kind: "agentMessage", status: "completed", turnId, text: "hello" } } });
  send({ method: "turn/completed", params: { sessionId, turnId, terminal: "completed" } });
});
`;

describe.skipIf(process.platform === "win32")("Muse Code's process", () => {
  let root = "";
  afterEach(async () => {
    engineHomes.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeTempDir(root);
  });

  const fakeMuse = () => {
    root = mkdtempSync(join(tmpdir(), "omb-muse-launch-"));
    const log = join(root, "launches.jsonl");
    writeFileSync(join(root, "fake-muse.mjs"), FAKE_MUSE_SERVE);
    const cli = join(root, "muse");
    writeFileSync(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(root, "fake-muse.mjs"))} "$@"\n`, { mode: 0o755 });
    vi.stubEnv("FAKE_MUSE_LOG", log);
    return { cli, log };
  };

  it("emits each new sanitized tool summary once, including one first seen at completion", async () => {
    const { cli } = fakeMuse();
    const partial = '{"toolSummary":';
    const args = JSON.stringify({ command: "lookup", toolSummary: "Find   alpha" });
    const changed = JSON.stringify({ toolSummary: "Find beta" });
    vi.stubEnv("FAKE_MUSE_ITEMS", JSON.stringify([
      ["item/started", { itemId: "stream", args: partial }],
      ["item/started", { itemId: "ready", args }],
      ["item/updated", { itemId: "stream", args }],
      ["item/updated", { itemId: "stream", args: partial }],
      ["item/updated", { itemId: "stream", args }],
      ["item/completed", { itemId: "ready", args, status: "completed" }],
      ["item/completed", { itemId: "stream", args: changed, status: "completed" }],
      ["item/started", { itemId: "late", args: partial }],
      ["item/completed", { itemId: "late", args, status: "completed" }],
    ]));
    const instance = await MuseCodeDriver.create({ instanceId: "museCode", displayName: "Muse Code", enabled: true,
      environment: {}, config: MuseCodeDriver.decodeConfig({ cli }) });
    try {
      const recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ threadId: "summaries", text: "lookup", cwd: root });
      await recorder.until((e) => e.type === "turn.completed");
      const tools = recorder.events.filter((e) => "itemType" in e && e.itemType === "tool");
      expect(tools.map((e) => [e.itemId, e.type, "displaySummary" in e ? e.displaySummary : undefined])).toEqual([
        ["stream", "item.started", undefined],
        ["ready", "item.started", "Find alpha"],
        ["stream", "item.updated", "Find alpha"],
        ["ready", "item.completed", undefined],
        ["stream", "item.updated", "Find beta"],
        ["stream", "item.completed", undefined],
        ["late", "item.started", undefined],
        ["late", "item.updated", "Find alpha"],
        ["late", "item.completed", undefined],
      ]);
      expect(tools.some((e) => "summary" in e && e.summary)).toBe(false);
    } finally {
      await instance.dispose();
    }
  });

  it("keeps discovery failures from an unavailable temp directory inside the instance and can retry", async () => {
    const { cli } = fakeMuse();
    const previousTmp = process.env.TMPDIR;
    vi.stubEnv("TMPDIR", join(root, "missing-temp-directory"));
    const instance = await MuseCodeDriver.create({ instanceId: "museCode", displayName: "Muse Code", enabled: true,
      environment: {}, config: MuseCodeDriver.decodeConfig({ cli }) });
    try {
      await expect(instance.refreshModels!()).resolves.toBeUndefined();
      expect(instance.models.default).toBe(MuseCodeDriver.models.default);
      vi.stubEnv("TMPDIR", previousTmp);
      await instance.refreshModels!();
      expect(instance.models.default).toBe("muse-fake-1.0");
    } finally {
      await instance.dispose();
    }
  });

  it("starts through the shared launcher, in the conversation's engine home, and stops with the instance", async () => {
    const { cli, log } = fakeMuse();
    const home = join(root, "home");
    const dataDir = join(home, ".openmausbot");
    mkdirSync(dataDir, { recursive: true });
    engineHomes.start({ dataDir, serverHome: home, audienceOf: () => "member:p_bob", threads: () => [], log: () => {} });
    const spawned = vi.spyOn(procs, "spawnCli");

    const instance = await MuseCodeDriver.create({ instanceId: "museCode", displayName: "Muse Code", enabled: true,
      environment: { HOME: home }, config: MuseCodeDriver.decodeConfig({ cli }) });
    let engine: ReturnType<typeof procs.spawnCli> | undefined;
    try {
      const completed = new Promise<RuntimeEvent>((resolve) => instance.adapter.onEvent((event) => {
        if (event.type === "turn.completed") resolve(event);
      }));
      await engineHomes.within("t-bob", () => instance.adapter.sendTurn({ threadId: "t-bob", text: "hi", cwd: root }));
      expect(await completed).toMatchObject({ ok: true });

      const bot = spawned.mock.calls.findIndex((call) => call[3] === "bot");
      expect(bot).toBeGreaterThanOrEqual(0);
      expect(spawned.mock.calls[bot]![1]).toEqual(["serve", "--trust-workspace"]);
      expect(spawned.mock.calls[bot]![2]).toMatchObject({ cwd: root, box: { allowEnv: ["HOME"] } });
      engine = spawned.mock.results[bot]!.value;
      const launches = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { argv: string[]; home: string });
      expect(launches.find((launch) => launch.argv.includes("--trust-workspace"))?.home).toBe(audienceHome(dataDir, "member:p_bob"));
    } finally {
      await instance.dispose();
    }
    expect(engine!.exitCode !== null || engine!.signalCode !== null).toBe(true);
  }, 20_000);

  describe("Stop", () => {
    const runningTurn = async (interrupt: "ack" | "refuse" | "silent") => {
      const { cli } = fakeMuse();
      vi.stubEnv("FAKE_MUSE_TURN", "hang");
      vi.stubEnv("FAKE_MUSE_INTERRUPT", interrupt);
      const spawned = vi.spyOn(procs, "spawnCli");
      const instance = await MuseCodeDriver.create({ instanceId: "museCode", displayName: "Muse Code", enabled: true,
        environment: {}, config: MuseCodeDriver.decodeConfig({ cli }) });
      const exited = () => {
        const bot = spawned.mock.calls.findIndex((call) => call[3] === "bot");
        const engine: ReturnType<typeof procs.spawnCli> = spawned.mock.results[bot]!.value;
        return engine.exitCode !== null || engine.signalCode !== null;
      };
      const settled: { completed?: RuntimeEvent; hostExited?: boolean } = {};
      instance.adapter.onEvent((event) => {
        if (event.type !== "turn.completed") return;
        settled.completed = event;
        settled.hostExited = exited();
      });
      const events = recordEvents(instance.adapter);
      try {
        await instance.adapter.sendTurn({ threadId: "t-stop", text: "work", cwd: root, approvalMode: "full" });
        await events.until((event) => event.type === "turn.started");
      } catch (error) {
        await instance.dispose();
        throw error;
      } finally {
        events.stop();
      }
      return { instance, settled, exited };
    };

    it("ends the host before it reports a turn stopped whose interrupt Muse refused", async () => {
      const { instance, settled } = await runningTurn("refuse");
      try {
        await instance.adapter.interruptTurn("t-stop");
        expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
        expect(settled.hostExited).toBe(true);
      } finally {
        await instance.dispose();
      }
    }, 20_000);

    it("waits for the same host shutdown when Stop is pressed again", async () => {
      vi.stubEnv("FAKE_MUSE_EXIT_DELAY_MS", "500");
      const { instance, settled, exited } = await runningTurn("refuse");
      try {
        const first = instance.adapter.interruptTurn("t-stop");
        await new Promise((resolve) => setTimeout(resolve, 50));
        await instance.adapter.interruptTurn("t-stop");
        expect(exited()).toBe(true);
        expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
        expect(settled.hostExited).toBe(true);
        await first;
      } finally {
        await instance.dispose();
      }
    }, 20_000);

    it("disposes only after a Stop's host shutdown ends", async () => {
      vi.stubEnv("FAKE_MUSE_EXIT_DELAY_MS", "500");
      const { instance, settled, exited } = await runningTurn("refuse");
      const stopped = instance.adapter.interruptTurn("t-stop");
      await new Promise((resolve) => setTimeout(resolve, 50));
      await instance.dispose();
      expect(exited()).toBe(true);
      expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(settled.hostExited).toBe(true);
      await stopped;
    }, 20_000);

    it("ends the host when an acknowledged interrupt is never confirmed", async () => {
      const { instance, settled } = await runningTurn("ack");
      try {
        await instance.adapter.interruptTurn("t-stop");
        expect(settled.completed).toBeUndefined();
        await vi.waitFor(() => expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" }), { timeout: 8_000 });
        expect(settled.hostExited).toBe(true);
      } finally {
        await instance.dispose();
      }
    }, 20_000);

    it("waits for the shutdown of an acknowledged interrupt when Stop is pressed again", async () => {
      const { instance, settled } = await runningTurn("ack");
      try {
        await instance.adapter.interruptTurn("t-stop");
        await instance.adapter.interruptTurn("t-stop");
        expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
        expect(settled.hostExited).toBe(true);
      } finally {
        await instance.dispose();
      }
    }, 20_000);

    it("disposes after an acknowledged interrupt only once the host has ended", async () => {
      const { instance, settled } = await runningTurn("ack");
      await instance.adapter.interruptTurn("t-stop");
      await instance.dispose();
      expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(settled.hostExited).toBe(true);
    }, 20_000);

    it("ends the host before dispose reports a running turn stopped", async () => {
      const { instance, settled } = await runningTurn("ack");
      await instance.dispose();
      expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(settled.hostExited).toBe(true);
    }, 20_000);

    it("lets overlapping shutdowns and Stop wait for the same host shutdown", async () => {
      vi.stubEnv("FAKE_MUSE_EXIT_DELAY_MS", "500");
      const { instance, settled, exited } = await runningTurn("ack");
      const first = instance.adapter.stopAll();
      await Promise.all([instance.adapter.stopAll(), instance.adapter.interruptTurn("t-stop")]);
      expect(exited()).toBe(true);
      expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(settled.hostExited).toBe(true);
      await first;
      await instance.dispose();
    }, 20_000);

    it("ends the host when Muse never answers the interrupt", async () => {
      const { instance, settled } = await runningTurn("silent");
      try {
        await instance.adapter.interruptTurn("t-stop");
        expect(settled.completed).toMatchObject({ ok: false, stopReason: "interrupted" });
        expect(settled.hostExited).toBe(true);
      } finally {
        await instance.dispose();
      }
    }, 20_000);

    it("ends a host that finishes starting after Stop", async () => {
      const { cli } = fakeMuse();
      vi.stubEnv("FAKE_MUSE_INIT_DELAY_MS", "500");
      const spawned = vi.spyOn(procs, "spawnCli");
      const instance = await MuseCodeDriver.create({ instanceId: "museCode", displayName: "Muse Code", enabled: true,
        environment: {}, config: MuseCodeDriver.decodeConfig({ cli }) });
      await instance.adapter.sendTurn({ threadId: "t-early", text: "hi", cwd: root });
      await vi.waitFor(() => expect(spawned.mock.calls.some((call) => call[3] === "bot")).toBe(true));
      const engine: ReturnType<typeof procs.spawnCli> = spawned.mock.results[spawned.mock.calls.findIndex((call) => call[3] === "bot")]!.value;
      try {
        await instance.adapter.interruptTurn("t-early");
        await instance.dispose();
        await vi.waitFor(() => expect(engine.exitCode !== null || engine.signalCode !== null).toBe(true), { timeout: 5_000 });
      } finally {
        engine.kill("SIGKILL");
      }
    }, hostTimeout(20_000));
  });
});
