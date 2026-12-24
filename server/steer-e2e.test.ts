// POSIX-gated like the other CLI e2es: the fakes are shebang scripts.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { splitLaunchNote } from "./testing/launch-note.ts";
import { withoutTurnClock } from "./testing/turn-clock-text.ts";
import { workerPort } from "./testing/worker-port.ts";
import { readRegistry } from "./testing/registry.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
const PORT = workerPort(18800, 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("mid-turn steering e2e", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  let steerFinishGate: string;
  let lateSteerFinishGate: string;
  let lateSteerContinuationGate: string;
  let lateSteerDump: string;
  let codexSteerGate: string;
  let hermesGate: string;
  let opencodeGate: string;
  let opencodeSteerHold: string;
  let opencodeRpc: string;

  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const getBot = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);
  const askedAt = (botId: string, threadId: string) => (readRegistry(join(home, ".openmausbot")).bots as any[])
    .find((bot) => bot.id === botId).tasks.find((task: any) => task.threadId === threadId).askedAt;
  const PAIRED = { name: "Safari on Mac", id: expect.stringMatching(/^p_[\w-]{22}$/) };
  /** A codex turn's command started, so the turn is live with no card waiting. */
  const codexCommandRunning = (threadId: string) => {
    try {
      return readFileSync(join(home, ".openmausbot", "native", `${threadId}.ndjson`), "utf8").trim().split("\n")
        .some((line) => { const row = JSON.parse(line); return row.dir === "in" && row.msg?.method === "item/started"; });
    } catch {
      return false;
    }
  };
  const asPairedPerson = async () => {
    const opened = await api("POST", "/api/auth/pairing", {});
    expect(opened.status).toBe(200);
    const paired = await fetch(`${BASE}/api/auth/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Safari/605.1" },
      body: JSON.stringify({ code: opened.body.code }),
    });
    const session = await paired.json() as any;
    expect(paired.status).toBe(200);
    expect(session.session.label).toBe(PAIRED.name);
    return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${session.token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    };
  };
  const waitFor = async (predicate: () => Promise<boolean>, what: string, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    chmodSync(FAKE_ACP, 0o755);
    chmodSync(FAKE_CODEX, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-steer-"));
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    steerFinishGate = join(home, "finish-steered-turn.gate");
    lateSteerFinishGate = join(home, "finish-late-steered-turn.gate");
    lateSteerContinuationGate = join(home, "finish-late-steer-continuation.gate");
    lateSteerDump = join(home, "late-steer-dump.json");
    codexSteerGate = join(home, "codex-steer-refused.gate");
    hermesGate = join(home, "finish-hermes-turn.gate");
    opencodeGate = join(home, "finish-opencode-turn.gate");
    opencodeSteerHold = join(home, "hold-opencode-steer.gate");
    opencodeRpc = join(home, "opencode-rpc.jsonl");
    writeFileSync(codexSteerGate, "refuse live steers until the queue test clears this gate");
    writeFileSync(
      join(home, ".openmausbot", "config.json"),
      JSON.stringify({
        instances: {
          claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "slow" }, config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" } },
          claudeSteer: {
            driver: "claudeAgent",
            environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: steerFinishGate },
            config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" },
          },
          // Results say queued_turn_count: 0 throughout, as Claude 2.1.282's did: words waiting on stdin are not in the queue that field counts.
          claudeLateSteer: {
            driver: "claudeAgent",
            environment: {
              FAKE_CLAUDE_MODE: "slow",
              FAKE_CLAUDE_SLOW_FINISH_GATE: lateSteerFinishGate,
              FAKE_CLAUDE_LATE_STEER_GATE: lateSteerContinuationGate,
              FAKE_CLAUDE_QUEUED_TURN_COUNT: "zero",
              FAKE_CLAUDE_DUMP: lateSteerDump,
            },
            config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" },
          },
          acp: { driver: "customAcp", environment: { FAKE_ACP_MODELS: "fake-model", FAKE_ACP_MODE: "hang" }, config: { cli: FAKE_ACP, fullAuto: true } },
          hermes: {
            driver: "hermesAgent",
            environment: { FAKE_ACP_MODE: "hermes-steer", FAKE_ACP_GATE_FILE: hermesGate, OPENMAUSBOT_PROBE_LOCAL_INJECT: "0" },
            config: { cli: FAKE_ACP, fullAuto: true },
          },
          // codex parks its turn on an unanswered question; turn/steer folds new input into that live turn without ending it.
          codex: { driver: "codex", environment: { FAKE_CODEX_MODE: "question", FAKE_CODEX_ASK_HOLD: "1" }, config: { cli: FAKE_CODEX } },
          // A codex turn held mid-command, with no card: a question card waiting would take a typed line as its answer.
          codexHold: { driver: "codex", environment: { FAKE_CODEX_COMMAND_GATE: join(home, "codex-hold.never") }, config: { cli: FAKE_CODEX } },
          codexRace: {
            driver: "codex",
            environment: { FAKE_CODEX_COMMAND_GATE: join(home, "codex-hold.never"), FAKE_CODEX_STEER_ERROR_FILE: codexSteerGate },
            config: { cli: FAKE_CODEX },
          },
          // OpenCode 2.3 steers over _session/steering; its answer can be held until after the turn ends.
          opencode: {
            driver: "opencodeGo",
            environment: {
              FAKE_ACP_MODE: "opencode-steer",
              FAKE_ACP_MODELS: "fixture-steer",
              FAKE_ACP_GATE_FILE: opencodeGate,
              FAKE_ACP_STEER_HOLD_FILE: opencodeSteerHold,
              FAKE_ACP_RPC_APPEND_FILE: opencodeRpc,
            },
            config: { cli: FAKE_ACP },
          },
        },
      }),
    );
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(PORT) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${BASE}/api/health`)).ok) break;
      } catch {
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 30_000);

  afterAll(async () => {
    child?.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (!child || child.exitCode !== null) return resolve();
      child.on("close", () => resolve());
      setTimeout(() => (child.kill("SIGKILL"), resolve()), 5_000).unref?.();
    });
    rmSync(home, { recursive: true, force: true });
  });

  it(
    "a message during a Claude turn is steered into it: 202, in the transcript in order and marked, folded into the reply",
    async () => {
      rmSync(steerFinishGate, { force: true });
      const created = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeSteer", model: "claude-fake" } });
      const instances = (await api("GET", "/api/instances")).body.instances;
      expect(instances.find((i: any) => i.instanceId === "claudeSteer").capabilities).toMatchObject({ queueing: true, steerImages: true });

      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
      await waitFor(async () => (await getBot(created.id)).busy === true, "the turn to start");
      // the fake pauses after its tool result; this lands inside that gap
      await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.kind === "activity"), "the tool chip");
      let second: Awaited<ReturnType<typeof api>>;
      try {
        second = await api("POST", `/api/bots/${created.id}/messages`, { text: "and also this" });
      } finally {
        writeFileSync(steerFinishGate, "finish");
      }
      expect(second.status).toBe(202);
      expect(second.body.steered).toBe(true);

      await waitFor(async () => (await getBot(created.id)).busy === false, "the turn to settle");
      const bot = await getBot(created.id);
      const texts = bot.messages.filter((m: any) => m.kind === "text").map((m: any) => `${m.role}:${m.role === "bot" ? withoutTurnClock(m.text) : m.text}`);
      expect(texts.slice(1)).toEqual([
        "user:first",
        "bot:hello from fake claude",
        "user:and also this",
        "bot:reply to: first + steered: and also this",
      ]);
      const steered = bot.messages.find((m: any) => m.text === "and also this");
      expect(steered.steered).toBe(true);
      expect(askedAt(created.id, created.threadId)).toBe(steered.at);
      expect(bot.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && m.text.startsWith("reply to:"))).toHaveLength(1);
      const chip = bot.messages.find((m: any) => m.kind === "activity" && m.tool?.name === "Bash");
      expect(chip.tool).toMatchObject({ ok: true, summary: "echo hi" });
    },
    40_000,
  );

  it.each(["direct", "queued"])("keeps a recorded %s steer successful when journal cleanup fails", async (delivery) => {
    rmSync(steerFinishGate, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    const path = `/api/bots/${created.id}`;
    await api("PATCH", path, { modelSelection: { instanceId: "claudeSteer", model: "claude-fake" } });
    await api("POST", `${path}/messages`, { text: "first" });
    await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.kind === "activity"), "the tool chip");
    const body = { text: "also this", sendId: "cleanup_steer_123456789", threadId: created.threadId };
    const queued = delivery === "queued" ? await api("POST", `${path}/messages`, { ...body, followUp: "queue" }) : undefined;
    const db = new DatabaseSync(join(home, ".openmausbot", "messages.db"));
    const claim = () => db.prepare("SELECT status FROM chat_followups WHERE thread_id = ? AND send_id = ?").get(created.threadId, body.sendId);
    try {
      db.exec(`CREATE TRIGGER fail_steer_cleanup BEFORE DELETE ON chat_followups
        WHEN OLD.send_id = 'cleanup_steer_123456789' BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`);
      const sent = queued
        ? await api("POST", `${path}/queue/${queued.body.queueId}/steer`, { threadId: created.threadId })
        : await api("POST", `${path}/messages`, body);
      db.exec("DROP TRIGGER fail_steer_cleanup");
      expect(sent.status).toBe(queued ? 200 : 202);
      expect(sent.body.steered).toBe(true);
      expect(claim()).toEqual({ status: "dispatching" });
      const message = queued ? sent.body.messages[0] : sent.body.message;
      expect(askedAt(created.id, created.threadId)).toBe(message.at);
      const retry = await api("POST", `${path}/messages`, body);
      expect(retry.body.message.id).toBe(message.id);
      if (!queued) expect(claim()).toBeUndefined();
      expect((await getBot(created.id)).messages.filter((m: any) => m.sendId === body.sendId)).toHaveLength(1);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS fail_steer_cleanup");
      db.close();
      writeFileSync(steerFinishGate, "finish");
    }
    await waitFor(async () => (await getBot(created.id)).busy === false, "the steered turn to settle");
  }, 40_000);

  it.each(["direct", "queued", "queued timeout"])("records a %s steer with a late acknowledgement without sending it again", async (delivery) => {
    rmSync(opencodeGate, { force: true });
    rmSync(opencodeSteerHold, { force: true });
    rmSync(opencodeRpc, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "opencode", model: "fixture-steer" } });

    const calls = () => {
      try {
        return readFileSync(opencodeRpc, "utf8").trim().split("\n").filter(Boolean)
          .map((line) => JSON.parse(line) as { method?: string });
      } catch {
        return [] as { method?: string }[];
      }
    };
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the turn to start");
    // busy flips before the engine's own prompt goes out; only a sent prompt can take a steer.
    await waitFor(async () => calls().some((call) => call.method === "session/prompt"), "the turn's prompt");

    const body = { text: "steer me", sendId: "replay_steer_123456789", threadId: created.threadId };
    const claim = () => {
      const db = new DatabaseSync(join(home, ".openmausbot", "messages.db"), { readOnly: true });
      try { return db.prepare("SELECT status FROM chat_followups WHERE thread_id = ? AND send_id = ?").all(created.threadId, body.sendId); }
      finally { db.close(); }
    };
    const queued = delivery !== "direct"
      ? await api("POST", `/api/bots/${created.id}/messages`, { ...body, followUp: "queue" })
      : undefined;
    if (queued) expect(queued.body).toMatchObject({ queued: true, queueId: expect.any(String) });
    writeFileSync(opencodeSteerHold, "hold the steering answer");
    const second = queued
      ? api("POST", `/api/bots/${created.id}/queue/${queued.body.queueId}/steer`, { threadId: created.threadId })
      : api("POST", `/api/bots/${created.id}/messages`, body);
    await waitFor(async () => calls().some((call) => call.method === "_session/steering"), "the steering request");
    const inFlight = claim();
    const retry = api("POST", `/api/bots/${created.id}/messages`, queued ? { ...body, followUp: "queue" } : body);
    const conflict = await api("POST", `/api/bots/${created.id}/messages`, { ...body, text: "different", followUp: "queue" });
    if (queued) expect((await retry).body).toMatchObject({ queued: true, queueId: queued.body.queueId, at: queued.body.at });
    const timedOut = delivery === "queued timeout";
    if (timedOut) await second;
    else {
      const archived = await api("PATCH", `/api/bots/${created.id}/tasks/${created.threadId}`, { archivedAt: 1 });
      expect(archived.status).toBe(200);
    }
    writeFileSync(opencodeGate, "finish");
    await waitFor(async () => (await getBot(created.id)).busy === false, "the turn to settle");
    rmSync(opencodeSteerHold);

    const sent = await second;
    expect(inFlight).toEqual([{ status: "dispatching" }]);
    expect(conflict.status).toBe(409);
    if (!queued) expect((await retry).body.message.id).toBe(sent.body.message.id);
    expect(claim()).toEqual([]);
    expect(calls().filter((call) => call.method === "_session/steering")).toHaveLength(1);
    expect(sent.status).toBe(queued ? 200 : 202);
    expect(sent.body).toMatchObject({ ok: true, steered: true, threadId: created.threadId });
    const message = { role: "user", kind: "text", text: "steer me", steered: true };
    if (queued) expect(sent.body).toMatchObject({ queueIds: [queued.body.queueId], messages: [message] });
    else expect(sent.body.message).toMatchObject(message);

    const bot = await getBot(created.id);
    if (!timedOut) expect(bot.tasks.find((task: any) => task.threadId === created.threadId).archivedAt).toBe(1);
    expect(bot.messages.filter((m: any) => m.steerUnconfirmed)).toHaveLength(timedOut ? 1 : 0);
    expect((queued ? sent.body.messages[0] : sent.body.message).steerUnconfirmed).toBe(timedOut ? true : undefined);
    expect(bot.messages.filter((m: any) => m.role === "user" && m.kind === "text").map((m: any) => m.text)).toEqual(["first", "steer me"]);
    expect(bot.messages.find((m: any) => m.text === "steer me").steered).toBe(true);
    // The finishing turn already took the words; a second prompt would deliver them again.
    expect(bot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && withoutTurnClock(m.text).includes("steered: steer me"))).toBe(true);
    expect(calls().filter((call) => call.method === "session/prompt")).toHaveLength(1);
  }, 40_000);

  it("a message sent with followUp: queue during a Claude turn waits for it instead of steering, then runs as its own turn", async () => {
    rmSync(steerFinishGate, { force: true });
    let queued: Awaited<ReturnType<typeof api>>;
    const created = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeSteer", model: "claude-fake" } });
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
      await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.kind === "activity"), "the tool chip");
      queued = await api("POST", `/api/bots/${created.id}/messages`, { text: "a new task for later", followUp: "queue" });
      expect((await getBot(created.id)).busy).toBe(true);
    } finally {
      writeFileSync(steerFinishGate, "finish");
    }
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ ok: true, queued: true, queueId: expect.any(String) });
    expect(queued.body.steered).toBeUndefined();

    await waitFor(async () => {
      const bot = await getBot(created.id);
      return !bot.busy && bot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && withoutTurnClock(m.text).startsWith("reply to: a new task for later"));
    }, "the queued message to run after the first turn");
    const bot = await getBot(created.id);
    expect(bot.messages.find((m: any) => m.role === "user" && m.text === "a new task for later").steered).toBeUndefined();
    expect(bot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && m.text.includes("steered: a new task for later"))).toBe(false);
    expect(bot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && withoutTurnClock(m.text).startsWith("reply to: first"))).toBe(true);
    expect(bot.messages.filter((m: any) => m.role === "user" && m.kind === "text").map((m: any) => m.text)).toEqual(["first", "a new task for later"]);
    // The first turn's end was not the end: the queued message ran next. One "done", for the turn that finished last.
    await waitFor(async () => ((await api("GET", "/api/notifications")).body.notifications ?? []).some((n: any) => n.botId === created.id && n.kind === "done"), "the done notification");
    const dones = ((await api("GET", "/api/notifications")).body.notifications as any[]).filter((n) => n.botId === created.id && n.kind === "done");
    expect(dones).toHaveLength(1);
    expect(dones[0].body).toContain("a new task for l");
  }, 40_000);

  it("a message sent with followUp: restart during a Claude turn stops that turn and runs as the next one, never steered", async () => {
    rmSync(steerFinishGate, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeSteer", model: "claude-fake" } });
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
      await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.kind === "activity"), "the tool chip");
      const restarted = await api("POST", `/api/bots/${created.id}/messages`, { text: "start over with this", followUp: "restart" });
      expect(restarted.status).toBe(202);
      expect(restarted.body).toMatchObject({ ok: true, queued: true, queueId: expect.any(String) });
      await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.role === "user" && m.text === "start over with this"),
        "the restarted turn to begin with the message");
    } finally {
      writeFileSync(steerFinishGate, "finish");
    }
    await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.role === "bot" && m.kind === "text" && withoutTurnClock(m.text).startsWith("reply to: start over with this")),
      "the restarted turn's reply");
    await waitFor(async () => (await getBot(created.id)).busy === false, "the restarted turn to settle");
    const bot = await getBot(created.id);
    expect(bot.messages.find((m: any) => m.role === "user" && m.text === "start over with this").steered).toBeUndefined();
    expect(bot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && withoutTurnClock(m.text).startsWith("reply to: first"))).toBe(false);
    expect(bot.messages.filter((m: any) => m.role === "user" && m.kind === "text").map((m: any) => m.text)).toEqual(["first", "start over with this"]);
  }, 40_000);

  it("a message sent with followUp: restart to an engine that cannot steer stops the turn and runs next", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "acp", model: "fake-model" } });
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the hung turn to start");
    const restarted = await api("POST", `/api/bots/${created.id}/messages`, { text: "second", followUp: "restart" });
    expect(restarted.body).toMatchObject({ ok: true, queued: true });
    await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.text === "second"), "the message to begin its own turn");
    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(async () => (await getBot(created.id)).busy === false, "the restarted turn to settle");
  }, 30_000);

  it("refuses a followUp that is not steer, queue or restart, and one on a message that is not typed", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    for (const followUp of ["later", true]) {
      const refused = await api("POST", `/api/bots/${created.id}/messages`, { text: "hi", followUp });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe("followUp must be steer, queue or restart");
    }
    const pressed = await api("POST", `/api/bots/${created.id}/messages`, { text: "hi", followUp: "queue", widgetAction: { messageId: "m", action: "a" } });
    expect(pressed.status).toBe(400);
    expect(pressed.body.error).toBe("only a typed message can choose how it meets the running turn");
  });

  it("a typed stop during a Claude turn ends it like Stop, and a longer message that starts with stop is still steered", async () => {
    rmSync(steerFinishGate, { force: true });
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeSteer", model: "claude-fake" } });
      expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
      await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.kind === "activity"), "the tool chip");

      const longer = await api("POST", `/api/bots/${created.id}/messages`, { text: "stop using tabs and indent with spaces" });
      expect(longer.body.steered).toBe(true);
      expect((await getBot(created.id)).busy).toBe(true);

      const stop = await api("POST", `/api/bots/${created.id}/messages`, { text: "Stop now!" });
      expect(stop.status).toBe(202);
      await waitFor(async () => (await getBot(created.id)).busy === false, "the typed stop to end the turn", 10_000);
      const bot = await getBot(created.id);
      expect(bot.messages.some((m: any) => m.role === "user" && m.text === "Stop now!")).toBe(true);
      expect(bot.messages.some((m: any) => m.role === "bot" && m.kind === "text" && m.text.includes("steered: Stop now!"))).toBe(false);
    } finally {
      writeFileSync(steerFinishGate, "finish");
    }
  }, 40_000);

  it("a typed stop to an engine that cannot steer ends the turn instead of waiting in the queue", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "acp", model: "fake-model" } });
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the hung turn to start");

    const stop = await api("POST", `/api/bots/${created.id}/messages`, { text: "stop" });
    expect(stop.status).toBe(202);
    expect(stop.body.queued).toBeUndefined();
    await waitFor(async () => (await getBot(created.id)).busy === false, "the typed stop to end the hung turn", 10_000);
    expect((await getBot(created.id)).messages.filter((m: any) => m.role === "user" && m.kind === "text").map((m: any) => m.text)).toEqual(["first", "stop"]);
  }, 30_000);

  it("a steer the CLI runs as its next native turn keeps the turn, its busy state and its internal tool pass until that reply lands", async () => {
    rmSync(lateSteerFinishGate, { force: true });
    rmSync(lateSteerContinuationGate, { force: true });
    rmSync(lateSteerDump, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeLateSteer", model: "claude-fake" } });

    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the turn to start");
    await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.kind === "activity"), "the tool chip");
    let dump: any;
    await waitFor(async () => {
      try {
        dump = JSON.parse(readFileSync(lateSteerDump, "utf8"));
        return true;
      } catch {
        return false;
      }
    }, "the fake's spawn dump");
    const token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN as string;
    expect(token).toMatch(/^[a-f0-9]{48}$/);
    const internalTools = async () =>
      (await fetch(`${BASE}/api/internal/agents`, { headers: { authorization: `Bearer ${token}` } })).status;
    expect(await internalTools()).toBe(200);

    const second = await api("POST", `/api/bots/${created.id}/messages`, { text: "and also this" });
    expect(second.status).toBe(202);
    expect(second.body.steered).toBe(true);
    writeFileSync(lateSteerFinishGate, "finish");
    await waitFor(
      async () => (await getBot(created.id)).messages.filter((m: any) => m.kind === "activity").length === 2,
      "the continuation's tool chip",
    );
    expect((await getBot(created.id)).busy).toBe(true);
    expect(await internalTools()).toBe(200);

    writeFileSync(lateSteerContinuationGate, "finish");
    await waitFor(async () => (await getBot(created.id)).busy === false, "the turn to settle");
    expect(await internalTools()).toBe(401);
    const bot = await getBot(created.id);
    const texts = bot.messages.filter((m: any) => m.kind === "text").map((m: any) => `${m.role}:${m.role === "bot" ? withoutTurnClock(m.text) : m.text}`);
    expect(texts.slice(1)).toEqual([
      "user:first",
      "bot:hello from fake claude",
      "user:and also this",
      "bot:reply to: first",
      "bot:hello from fake claude",
      "bot:reply to: and also this",
    ]);
    const events = readFileSync(join(home, ".openmausbot", "events", `${created.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    const completed = events.filter((e) => e.type === "turn.completed");
    expect(completed).toHaveLength(1);
    const answered = events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "reply to: and also this");
    expect(answered).toBeGreaterThan(-1);
    expect(events.indexOf(completed[0])).toBeGreaterThan(answered);
  }, 40_000);

  it("keeps two queued attachment messages as two native images in one follow-up turn", async () => {
    // The opener holds the bot's one slot on the gated slow instance, so both sends queue; a timed opener could settle between them.
    rmSync(steerFinishGate, { force: true });
    const previousLimit = (await api("GET", "/api/config")).body.threads.maxConcurrentPerBot as number;
    await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } });
    try {
      const created = (await api("POST", "/api/bots")).body.bot;
      await api("PATCH", `/api/bots/${created.id}`, {
        modelSelection: { instanceId: "claudeSteer", model: "claude-fake" },
      });
      const waiting = (await api("POST", `/api/bots/${created.id}/tasks`, { title: "Images" })).body.task.threadId as string;
      const waitingMessages = async () =>
        (await api("GET", `/api/threads/${waiting}/messages?limit=20`)).body.messages as any[];
      expect((await api("POST", `/api/bots/${created.id}/messages`, { threadId: created.threadId, text: "first image task" })).status)
        .toBe(202);
      const openerMessages = async () =>
        (await api("GET", `/api/threads/${created.threadId}/messages?limit=20`)).body.messages as any[];
      await waitFor(
        async () => (await openerMessages()).some((message: any) => message.kind === "activity"),
        "the image queue tool chip",
      );

      const attachments = join(home, ".openmausbot", "attachments");
      mkdirSync(attachments, { recursive: true });
      const firstImagePath = join(attachments, "123e4567-e89b-42d3-a456-426614174000.png");
      const secondImagePath = join(attachments, "123e4567-e89b-42d3-a456-426614174001.png");
      writeFileSync(firstImagePath, "first png");
      writeFileSync(secondImagePath, "second png");
      const firstAttachedText = `look at this\n\n<attached-image path="${firstImagePath}" name="first.png" />`;
      const secondAttachedText = `and this\n\n<attached-image path="${secondImagePath}" name="second.png" />`;
      try {
        const firstReceipt = await api("POST", `/api/bots/${created.id}/messages`, { threadId: waiting, text: firstAttachedText });
        const secondReceipt = await api("POST", `/api/bots/${created.id}/messages`, { threadId: waiting, text: secondAttachedText });

        expect(firstReceipt.status).toBe(202);
        expect(firstReceipt.body).toMatchObject({ ok: true, queued: true, reason: "capacity" });
        expect(firstReceipt.body.steered).toBeUndefined();
        expect(secondReceipt.status).toBe(202);
        expect(secondReceipt.body).toMatchObject({ ok: true, queued: true, reason: "capacity" });
        expect(secondReceipt.body.steered).toBeUndefined();
        expect(
          (await waitingMessages()).some(
            (message: any) => message.text === firstAttachedText || message.text === secondAttachedText,
          ),
        ).toBe(false);
      } finally {
        writeFileSync(steerFinishGate, "finish");
      }

      await waitFor(
        async () => {
          const messages = await waitingMessages();
          return [firstAttachedText, secondAttachedText].every((text) =>
            messages.some((message: any) => message.text === text),
          );
        },
        "both attached messages to drain",
      );
      await waitFor(
        async () => (await getBot(created.id)).tasks.every((task: any) => !task.busy),
        "the attached follow-up to settle",
      );

      const nativeRows = readFileSync(
        join(home, ".openmausbot", "native", `${waiting}.ndjson`),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      // A new session's first message also carries the volatile half of the bot's instructions: read it as the prompt.
      const followUp = splitLaunchNote(nativeRows
        .filter((row) => row.dir === "out" && row.source === "claude.sdk.message")
        .at(-1)?.msg).prompt;
      expect(followUp.message.content.map((block: any) => block.type === "text" ? { ...block, text: withoutTurnClock(block.text) } : block)).toEqual([
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "[image data: 12 base64 chars]" },
        },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "[image data: 16 base64 chars]" },
        },
        // Each image keeps a file reference beside its pixels, so a file tool can use the upload.
        { type: "text", text: `look at this\n\n<attached-file path="${firstImagePath}" name="first.png" />\n\nand this\n\n<attached-file path="${secondImagePath}" name="second.png" />` },
      ]);
    } finally {
      await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: previousLimit } });
    }
  }, 40_000);

  it("an attachment sent during a Claude turn is steered into it as native images", async () => {
    rmSync(steerFinishGate, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeSteer", model: "claude-fake" } });

    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the turn to start");
    await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.kind === "activity"), "the tool chip");

    const attachments = join(home, ".openmausbot", "attachments");
    mkdirSync(attachments, { recursive: true });
    const imagePath = join(attachments, "123e4567-e89b-42d3-a456-426614174006.png");
    writeFileSync(imagePath, "steered png");
    const imageText = `and look at this\n\n<attached-image path="${imagePath}" name="shot.png" />`;
    let second: Awaited<ReturnType<typeof api>>;
    try {
      second = await api("POST", `/api/bots/${created.id}/messages`, { text: imageText });
    } finally {
      writeFileSync(steerFinishGate, "finish");
    }
    expect(second.status).toBe(202);
    expect(second.body.steered).toBe(true);

    await waitFor(async () => (await getBot(created.id)).busy === false, "the turn to settle");
    const bot = await getBot(created.id);
    const steered = bot.messages.find((m: any) => m.text === imageText);
    expect(steered.steered).toBe(true);
    const replies = bot.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && m.text.startsWith("reply to:"));
    expect(replies).toHaveLength(1);
    expect(withoutTurnClock(replies[0].text)).toBe(`reply to: first + steered: [image] and look at this\n\n<attached-file path="${imagePath}" name="shot.png" />`);

    const nativeRows = readFileSync(join(home, ".openmausbot", "native", `${created.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    const steerRow = nativeRows.filter((row) =>
      row.dir === "out" && row.source === "claude.sdk.message" && Array.isArray(row.msg?.message?.content),
    ).at(-1)?.msg;
    expect(steerRow.uuid).toEqual(expect.any(String));
    expect(steerRow.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "[image data: 16 base64 chars]" } },
      { type: "text", text: `and look at this\n\n<attached-file path="${imagePath}" name="shot.png" />` },
    ]);
  }, 40_000);

  it("delivers a queued room burst's non-last image natively in the coalesced turn", async () => {
    rmSync(steerFinishGate, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, {
      modelSelection: { instanceId: "claudeSteer", model: "claude-fake" },
    });
    const room = (await api("POST", "/api/groups", {
      name: "Burst image room",
      memberIds: [created.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
    })).body.group;
    const getGroup = async () =>
      (await api("GET", "/api/bots?messages=30")).body.groups.find((g: any) => g.id === room.id);

    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "start the room" })).status).toBe(202);
    await waitFor(async () => (await getGroup())?.busyBotId === created.id, "the room turn to start");

    // Loopback API sends never merge (each is its own identity), so the burst comes from one paired person; the gated opener cannot settle early.
    const person = await asPairedPerson();
    const attachments = join(home, ".openmausbot", "attachments");
    mkdirSync(attachments, { recursive: true });
    const imagePath = join(attachments, "123e4567-e89b-42d3-a456-426614174004.png");
    writeFileSync(imagePath, "room png");
    const imageText = `look at the room screenshot\n\n<attached-image path="${imagePath}" name="shot.png" />`;
    const firstReceipt = await person("POST", `/api/groups/${room.id}/messages`, { text: imageText });
    expect((await getGroup())?.working).toBe(true);
    const secondReceipt = await person("POST", `/api/groups/${room.id}/messages`, { text: "and summarize it" });
    writeFileSync(steerFinishGate, "finish");
    expect(firstReceipt.status).toBe(202);
    expect(firstReceipt.body).toMatchObject({ ok: true, queued: true });
    expect(secondReceipt.status).toBe(202);
    expect(secondReceipt.body).toMatchObject({ ok: true, queued: true });

    await waitFor(
      async () => (await getGroup())?.messages.some((m: any) => m.text === "and summarize it"),
      "the coalesced burst to drain",
    );
    await waitFor(async () => (await getGroup())?.working === false, "the burst turn to settle");
    expect(
      (await getGroup())?.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && m.text?.startsWith("reply to:")),
    ).toHaveLength(2);

    const nativeRows = readFileSync(
      join(home, ".openmausbot", "native", `${room.threadId}.ndjson`),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const followUp = nativeRows
      .filter((row) => row.dir === "out" && row.source === "claude.sdk.message")
      .at(-1)?.msg;
    expect(followUp.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "[image data: 12 base64 chars]" } },
      expect.objectContaining({ type: "text" }),
    ]);
    const textBlock = followUp.message.content.find((block: any) => block.type === "text").text;
    expect(textBlock).toContain("look at the room screenshot");
    expect(textBlock).toContain("and summarize it");
    expect(textBlock).not.toContain("<attached-image");
  }, 40_000);

  it("an engine without a live session preserves the message in the server-side queue", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "acp", model: "fake-model" } });
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the hung turn to start");
    const person = await asPairedPerson();
    const queued = await person("POST", `/api/bots/${created.id}/messages`, { text: "second" });
    expect(queued.status).toBe(202);
    expect(queued.body.queued).toBe(true);
    expect(typeof queued.body.queueId).toBe("string");
    expect(queued.body.threadId).toBe(created.threadId);
    expect((await getBot(created.id)).messages.some((m: any) => m.text === "second")).toBe(false);
    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(
      async () => (await getBot(created.id)).messages.some((m: any) => m.text === "second"),
      "the queued message to begin its turn",
    );
    const drained = (await getBot(created.id)).messages.find((m: any) => m.text === "second");
    expect(drained.queueId).toBe(queued.body.queueId);
    expect(drained.sender).toEqual(PAIRED);
    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(async () => (await getBot(created.id)).busy === false, "the queued turn to settle");
  }, 30_000);

  it("a message waiting for a free slot still names the paired person once it runs", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "acp", model: "fake-model" } });
    const limit = (await api("GET", "/api/config")).body.threads.maxConcurrentPerBot as number;
    const threads: string[] = [created.threadId];
    for (let i = 0; i < limit; i++) {
      threads.push((await api("POST", `/api/bots/${created.id}/tasks`, { title: `Slot ${i + 2}` })).body.task.threadId);
    }
    const waiting = threads.at(-1)!;
    const busy = async () =>
      (await getBot(created.id)).tasks.filter((task: any) => task.busy).map((task: any) => task.threadId) as string[];
    try {
      for (const threadId of threads.slice(0, limit)) {
        expect((await api("POST", `/api/bots/${created.id}/messages`, { threadId, text: "hold a slot" })).status).toBe(202);
      }
      await waitFor(async () => (await busy()).length === limit, "every slot to be taken");

      const person = await asPairedPerson();
      const queued = await person("POST", `/api/bots/${created.id}/messages`, { threadId: waiting, text: "when a slot frees up" });
      expect(queued.status).toBe(202);
      expect(queued.body).toMatchObject({ queued: true, reason: "capacity", threadId: waiting });

      await api("POST", `/api/bots/${created.id}/interrupt`, { threadId: threads[0] });
      const line = async () =>
        (await api("GET", `/api/threads/${waiting}/messages?limit=20`)).body.messages.find((m: any) => m.text === "when a slot frees up");
      await waitFor(async () => Boolean(await line()), "the waiting message to start its turn");
      expect((await line()).sender).toEqual(PAIRED);
    } finally {
      for (const threadId of threads) await api("POST", `/api/bots/${created.id}/interrupt`, { threadId });
      await waitFor(async () => (await busy()).length === 0, "every slot to settle");
    }
  }, 40_000);

  it("a message during a Hermes turn is steered into it through Hermes's /steer, and Hermes's answer never shows", async () => {
    rmSync(hermesGate, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    const hermes = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "hermes");
    expect(hermes.capabilities.queueing).toBe(true);
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "hermes", model: hermes.models.default } });

    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    const nativeRows = () => {
      try {
        return readFileSync(join(home, ".openmausbot", "native", `${created.threadId}.ndjson`), "utf8")
          .trim().split("\n").map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    };
    await waitFor(async () => nativeRows().some((row) => row.dir === "in" && row.msg?.params?.update?.content?.text === "working. "), "Hermes to work on the turn");
    let second: Awaited<ReturnType<typeof api>>;
    try {
      second = await api("POST", `/api/bots/${created.id}/messages`, { text: "and also this" });
    } finally {
      writeFileSync(hermesGate, "finish");
    }
    expect(second.status).toBe(202);
    expect(second.body.steered).toBe(true);
    const steerRow = nativeRows().find((row) => row.dir === "out" && row.msg?.method === "session/prompt" && row.msg.params.prompt[0].text.startsWith("/steer "));
    expect(steerRow?.msg.params.prompt[0].text).toContain("and also this");

    await waitFor(async () => (await getBot(created.id)).busy === false, "the steered Hermes turn to settle");
    const bot = await getBot(created.id);
    const texts = bot.messages.filter((m: any) => m.kind === "text").map((m: any) => `${m.role}:${m.role === "bot" ? withoutTurnClock(m.text) : m.text}`);
    expect(texts.slice(1, 3)).toEqual(["user:first", "user:and also this"]);
    expect(texts[3]).toMatch(/^bot:working\. done; steered: [\s\S]*and also this/);
    expect(texts).toHaveLength(4);
    expect(JSON.stringify(bot.messages)).not.toContain("Steer queued");
    expect(bot.messages.find((m: any) => m.text === "and also this").steered).toBe(true);
  }, 40_000);

  it("a codex message during a live turn is steered into it via turn/steer, and Stop never reports SIGTERM", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    const instances = (await api("GET", "/api/instances")).body.instances;
    const codexInstance = instances.find((i: any) => i.instanceId === "codexHold");
    expect(codexInstance.capabilities.queueing).toBe(true);
    await api("PATCH", `/api/bots/${created.id}`, {
      modelSelection: { instanceId: "codexHold", model: codexInstance.models.default },
    });

    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first codex turn" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the codex turn to start");
    await waitFor(async () => codexCommandRunning(created.threadId), "the codex turn's held command");

    const second = await api("POST", `/api/bots/${created.id}/messages`, { text: "and also this" });
    expect(second.status).toBe(202);
    expect(second.body.steered).toBe(true);
    const steered = (await getBot(created.id)).messages.find((m: any) => m.text === "and also this");
    expect(steered.steered).toBe(true);

    const nativeRows = readFileSync(join(home, ".openmausbot", "native", `${created.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    const steerRow = nativeRows.find((row) => row.dir === "out" && row.msg?.method === "turn/steer")?.msg;
    expect(steerRow?.params).toMatchObject({
      threadId: "codex-thread-1",
      input: [{ type: "text", text: "and also this" }],
      expectedTurnId: "turn-1",
    });

    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(async () => (await getBot(created.id)).busy === false, "the steered codex turn to settle");
    const bot = await getBot(created.id);
    expect(JSON.stringify(bot.messages)).not.toContain("SIGTERM");
    expect(stderr).not.toContain("signal SIGTERM");
  }, 40_000);

  it("the queue steer endpoint pulls a codex queue into the running turn once the engine can steer", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    const instances = (await api("GET", "/api/instances")).body.instances;
    const model = instances.find((i: any) => i.instanceId === "codexRace").models.default;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codexRace", model } });

    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first gated turn" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the gated turn to start");
    await waitFor(async () => codexCommandRunning(created.threadId), "the gated turn's held command");

    // the gate file makes the live steer lose: the words queue instead
    const person = await asPairedPerson();
    const queued = await person("POST", `/api/bots/${created.id}/messages`, { text: "steer these queued words" });
    expect(queued.body).toMatchObject({ ok: true, queued: true });
    expect((await getBot(created.id)).messages.some((m: any) => m.text === "steer these queued words")).toBe(false);

    rmSync(codexSteerGate, { force: true });
    const steered = await api("POST", `/api/bots/${created.id}/queue/${queued.body.queueId}/steer`, {
      threadId: created.threadId,
    });
    expect(steered.status).toBe(200);
    expect(steered.body.steered).toBe(true);
    expect(steered.body.queueIds).toEqual([queued.body.queueId]);
    const folded = (await getBot(created.id)).messages.find((m: any) => m.text === "steer these queued words");
    expect(folded.steered).toBe(true);
    expect(folded.sender).toEqual(PAIRED);
    expect(steered.body.messages[0].sender).toEqual(PAIRED);
    expect(askedAt(created.id, created.threadId)).toBe(folded.at);

    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(async () => (await getBot(created.id)).busy === false, "the queue-steered turn to settle");
    expect(stderr).not.toContain("signal SIGTERM");
  }, 40_000);

  it("an engine without live steering keeps its queue through the steer endpoint, then drains after Stop", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "acp", model: "fake-model" } });
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the hung turn to start");
    const queued = await api("POST", `/api/bots/${created.id}/messages`, { text: "second" });
    expect(queued.body.queued).toBe(true);

    const still = await api("POST", `/api/bots/${created.id}/queue/${queued.body.queueId}/steer`, {
      threadId: created.threadId,
    });
    expect(still.status).toBe(200);
    expect(still.body).toMatchObject({ ok: true, queued: true });
    expect((await getBot(created.id)).busy).toBe(true);
    expect((await getBot(created.id)).messages.some((m: any) => m.text === "second")).toBe(false);

    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(
      async () => (await getBot(created.id)).messages.some((m: any) => m.text === "second"),
      "the preserved queue to drain",
    );
    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(async () => (await getBot(created.id)).busy === false, "the drained turn to settle");
  }, 40_000);

  it("a room steer folds the queued head into the running codex turn, and room Stop reports no SIGTERM", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    const instances = (await api("GET", "/api/instances")).body.instances;
    const model = instances.find((i: any) => i.instanceId === "codex").models.default;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model } });
    const room = (await api("POST", "/api/groups", {
      name: "Steer room",
      memberIds: [created.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
    })).body.group;
    const getGroup = async () =>
      (await api("GET", "/api/bots?messages=30")).body.groups.find((g: any) => g.id === room.id);

    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "first room turn" })).status).toBe(202);
    await waitFor(async () => (await getGroup())?.busyBotId === created.id, "the room turn to start");
    await waitFor(async () => (await getGroup())?.messages.some((m: any) => m.card), "the room question card");

    const person = await asPairedPerson();
    const queued = await person("POST", `/api/groups/${room.id}/messages`, { text: "steer these room words" });
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ ok: true, queued: true });
    expect((await getGroup())?.messages.some((m: any) => m.text === "steer these room words")).toBe(false);

    const steered = await api("POST", `/api/groups/${room.id}/queue/${queued.body.queueId}/steer`, {
      threadId: room.threadId,
    });
    expect(steered.status).toBe(200);
    expect(steered.body).toMatchObject({ ok: true, steered: true });
    expect(steered.body.queueIds).toEqual([queued.body.queueId]);
    const folded = (await getGroup())?.messages.find((m: any) => m.text === "steer these room words");
    expect(folded?.steered).toBe(true);
    expect(folded?.sender).toEqual(PAIRED);

    const nativeRows = readFileSync(join(home, ".openmausbot", "native", `${room.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    const steerRow = nativeRows.find((row) => row.dir === "out" && row.msg?.method === "turn/steer")?.msg;
    expect(steerRow?.params).toMatchObject({ input: [{ type: "text", text: "steer these room words" }] });

    await api("POST", `/api/groups/${room.id}/interrupt`, {});
    await waitFor(async () => (await getGroup())?.working === false, "the steered room turn to settle");
    expect(JSON.stringify((await getGroup())?.messages)).not.toContain("SIGTERM");
    expect(stderr).not.toContain("signal SIGTERM");
  }, 40_000);

  it("a room whose engine cannot steer keeps its queue, then drains after Stop", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "acp", model: "fake-model" } });
    const room = (await api("POST", "/api/groups", {
      name: "Queue room",
      memberIds: [created.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
    })).body.group;
    const getGroup = async () =>
      (await api("GET", "/api/bots?messages=30")).body.groups.find((g: any) => g.id === room.id);

    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "first" })).status).toBe(202);
    await waitFor(async () => (await getGroup())?.busyBotId === created.id, "the hung room turn to start");
    const person = await asPairedPerson();
    const queued = await person("POST", `/api/groups/${room.id}/messages`, { text: "second" });
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ ok: true, queued: true });

    const still = await api("POST", `/api/groups/${room.id}/queue/${queued.body.queueId}/steer`, {
      threadId: room.threadId,
    });
    expect(still.status).toBe(200);
    expect(still.body).toMatchObject({ ok: true, queued: true });
    expect((await getGroup())?.working).toBe(true);
    expect((await getGroup())?.messages.some((m: any) => m.text === "second")).toBe(false);

    await api("POST", `/api/groups/${room.id}/interrupt`, {});
    await waitFor(
      async () => (await getGroup())?.messages.some((m: any) => m.text === "second"),
      "the preserved room queue to drain",
    );
    expect((await getGroup())?.messages.find((m: any) => m.text === "second")?.sender).toEqual(PAIRED);
    await api("POST", `/api/groups/${room.id}/interrupt`, {});
    await waitFor(async () => (await getGroup())?.working === false, "the drained room turn to settle");
  }, 40_000);

  it("a room steer keeps each burst line's own reply context in the fold", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    const instances = (await api("GET", "/api/instances")).body.instances;
    const model = instances.find((i: any) => i.instanceId === "codex").models.default;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model } });
    const room = (await api("POST", "/api/groups", {
      name: "Reply burst room",
      memberIds: [created.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
    })).body.group;
    const getGroup = async () =>
      (await api("GET", "/api/bots?messages=30")).body.groups.find((g: any) => g.id === room.id);

    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "first room turn" })).status).toBe(202);
    await waitFor(async () => (await getGroup())?.busyBotId === created.id, "the room turn to start");
    await waitFor(async () => (await getGroup())?.messages.some((m: any) => m.card), "the room question card");
    const firstTurnId = (await getGroup())?.messages.find(
      (m: any) => m.role === "user" && m.text === "first room turn",
    )?.id;
    expect(firstTurnId).toBeTruthy();

    const person = await asPairedPerson();
    const replying = await person("POST", `/api/groups/${room.id}/messages`, {
      text: "steer this reply line",
      replyToId: firstTurnId,
    });
    const plain = await person("POST", `/api/groups/${room.id}/messages`, { text: "and this plain line" });
    expect(replying.body).toMatchObject({ ok: true, queued: true });
    expect(plain.body).toMatchObject({ ok: true, queued: true });

    const steered = await api("POST", `/api/groups/${room.id}/queue/${replying.body.queueId}/steer`, {
      threadId: room.threadId,
    });
    expect(steered.status).toBe(200);
    expect(steered.body.steered).toBe(true);
    expect(steered.body.queueIds).toEqual([replying.body.queueId, plain.body.queueId]);

    const nativeRows = readFileSync(join(home, ".openmausbot", "native", `${room.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    const foldRow = nativeRows.find((row) => row.dir === "out" && row.msg?.method === "turn/steer")?.msg;
    const foldedText = foldRow?.params.input.map((block: any) => block.text).join("\n") ?? "";
    expect(foldedText).toContain("steer this reply line");
    expect(foldedText).toContain("and this plain line");
    expect(foldedText.match(/The current message is a reply to/g)).toHaveLength(1);
    expect(foldedText).toContain("first room turn");

    await api("POST", `/api/groups/${room.id}/interrupt`, {});
    await waitFor(async () => (await getGroup())?.working === false, "the steered room turn to settle");
  }, 40_000);

  it("a queued room attachment refuses the fold and waits for a real turn", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    const instances = (await api("GET", "/api/instances")).body.instances;
    const model = instances.find((i: any) => i.instanceId === "codex").models.default;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model } });
    const room = (await api("POST", "/api/groups", {
      name: "Attachment steer room",
      memberIds: [created.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
    })).body.group;
    const getGroup = async () =>
      (await api("GET", "/api/bots?messages=30")).body.groups.find((g: any) => g.id === room.id);

    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "first room turn" })).status).toBe(202);
    await waitFor(async () => (await getGroup())?.busyBotId === created.id, "the room turn to start");
    await waitFor(async () => (await getGroup())?.messages.some((m: any) => m.card), "the room question card");

    const attachments = join(home, ".openmausbot", "attachments");
    mkdirSync(attachments, { recursive: true });
    const imagePath = join(attachments, "123e4567-e89b-42d3-a456-426614174005.png");
    writeFileSync(imagePath, "clip png");
    const imageText = `look at the clip\n\n<attached-image path="${imagePath}" name="clip.png" />`;

    const person = await asPairedPerson();
    const queued = await person("POST", `/api/groups/${room.id}/messages`, { text: imageText });
    expect(queued.body).toMatchObject({ ok: true, queued: true });

    const steered = await api("POST", `/api/groups/${room.id}/queue/${queued.body.queueId}/steer`, {
      threadId: room.threadId,
    });
    expect(steered.status).toBe(200);
    expect(steered.body).toMatchObject({ ok: true, queued: true, blockedBy: "images" });
    expect(steered.body.steered).toBeUndefined();
    expect((await getGroup())?.working).toBe(true);
    expect((await getGroup())?.messages.some((m: any) => m.text === imageText)).toBe(false);

    await api("POST", `/api/groups/${room.id}/interrupt`, {});
    await waitFor(
      async () => (await getGroup())?.messages.some((m: any) => m.text === imageText),
      "the attachment line to drain",
    );
    await api("POST", `/api/groups/${room.id}/interrupt`, {});
    await waitFor(async () => (await getGroup())?.working === false, "the drained attachment turn to settle");

    const nativeRows = readFileSync(join(home, ".openmausbot", "native", `${room.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(nativeRows.filter((row) => row.dir === "out" && row.msg?.method === "turn/steer")).toHaveLength(0);
  }, 40_000);

  it("a room steer folds a queued attachment into the running Claude turn as native images", async () => {
    rmSync(steerFinishGate, { force: true });
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeSteer", model: "claude-fake" } });
    const room = (await api("POST", "/api/groups", {
      name: "Image steer room",
      memberIds: [created.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: created.id } },
    })).body.group;
    const getGroup = async () =>
      (await api("GET", "/api/bots?messages=30")).body.groups.find((g: any) => g.id === room.id);

    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "start the room" })).status).toBe(202);
      await waitFor(async () => (await getGroup())?.busyBotId === created.id, "the room turn to start");
      await waitFor(async () => (await getGroup())?.messages.some((m: any) => m.kind === "activity" && m.tool?.name === "Bash"), "the room tool chip");

      const attachments = join(home, ".openmausbot", "attachments");
      mkdirSync(attachments, { recursive: true });
      const imagePath = join(attachments, "123e4567-e89b-42d3-a456-426614174007.png");
      writeFileSync(imagePath, "room steer png");
      const imageText = `what about this one\n\n<attached-image path="${imagePath}" name="room.png" />`;
      const person = await asPairedPerson();
      const queued = await person("POST", `/api/groups/${room.id}/messages`, { text: imageText });
      expect(queued.body).toMatchObject({ ok: true, queued: true });

      const steered = await api("POST", `/api/groups/${room.id}/queue/${queued.body.queueId}/steer`, {
        threadId: room.threadId,
      });
      expect(steered.status).toBe(200);
      expect(steered.body).toMatchObject({ ok: true, steered: true });
      expect(steered.body.queueIds).toEqual([queued.body.queueId]);
      expect(steered.body.blockedBy).toBeUndefined();
      const folded = (await getGroup())?.messages.find((m: any) => m.text === imageText);
      expect(folded?.steered).toBe(true);
      expect(folded?.sender).toEqual(PAIRED);
    } finally {
      writeFileSync(steerFinishGate, "finish");
    }
    await waitFor(async () => (await getGroup())?.working === false, "the steered room turn to settle");
    const replies = (await getGroup())?.messages.filter((m: any) => m.role === "bot" && m.kind === "text" && m.text?.startsWith("reply to:"));
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toContain("+ steered: [image] what about this one");

    const nativeRows = readFileSync(join(home, ".openmausbot", "native", `${room.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    const steerRow = nativeRows.filter((row) =>
      row.dir === "out" && row.source === "claude.sdk.message" && Array.isArray(row.msg?.message?.content),
    ).at(-1)?.msg;
    expect(steerRow.uuid).toEqual(expect.any(String));
    expect(steerRow.message.content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "[image data: 20 base64 chars]" } },
      { type: "text", text: `what about this one\n\n<attached-file path="${join(home, ".openmausbot", "attachments", "123e4567-e89b-42d3-a456-426614174007.png")}" name="room.png" />` },
    ]);
  }, 40_000);

  it("the queue steer endpoint keeps a codex attachment queued and says why", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    const instances = (await api("GET", "/api/instances")).body.instances;
    const codexInstance = instances.find((i: any) => i.instanceId === "codex");
    expect(codexInstance.capabilities.queueing).toBe(true);
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "codex", model: codexInstance.models.default } });

    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "first codex turn" })).status).toBe(202);
    await waitFor(async () => (await getBot(created.id)).busy === true, "the codex turn to start");
    await waitFor(async () => (await getBot(created.id)).messages.some((m: any) => m.card), "the codex question card");

    const attachments = join(home, ".openmausbot", "attachments");
    mkdirSync(attachments, { recursive: true });
    const imagePath = join(attachments, "123e4567-e89b-42d3-a456-426614174008.png");
    writeFileSync(imagePath, "codex png");
    const imageText = `see this\n\n<attached-image path="${imagePath}" name="codex.png" />`;
    const sendId = "codex_image_steer_retry_123456";
    const queued = await api("POST", `/api/bots/${created.id}/messages`, { text: imageText, followUp: "steer", sendId });
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ ok: true, queued: true, blockedBy: "images" });
    expect(queued.body.steered).toBeUndefined();
    const retried = await api("POST", `/api/bots/${created.id}/messages`, { text: imageText, followUp: "steer", sendId });
    expect(retried.status).toBe(202);
    expect(retried.body).toMatchObject({ ok: true, queued: true, queueId: queued.body.queueId, blockedBy: "images" });
    expect(retried.body.steered).toBeUndefined();

    const still = await api("POST", `/api/bots/${created.id}/queue/${queued.body.queueId}/steer`, {
      threadId: created.threadId,
    });
    expect(still.status).toBe(200);
    expect(still.body).toMatchObject({ ok: true, queued: true, blockedBy: "images" });
    expect(still.body.steered).toBeUndefined();
    expect((await getBot(created.id)).busy).toBe(true);
    expect((await getBot(created.id)).messages.some((m: any) => m.text === imageText)).toBe(false);
    const nativeRows = readFileSync(join(home, ".openmausbot", "native", `${created.threadId}.ndjson`), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    expect(nativeRows.filter((row) => row.dir === "out" && row.msg?.method === "turn/steer")).toHaveLength(0);

    expect((await api("DELETE", `/api/bots/${created.id}/queue/${queued.body.queueId}`, { threadId: created.threadId })).status).toBe(200);
    await api("POST", `/api/bots/${created.id}/interrupt`);
    await waitFor(async () => (await getBot(created.id)).busy === false, "the codex turn to settle");
  }, 40_000);
});
