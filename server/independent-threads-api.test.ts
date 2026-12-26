// Gates are per model, so two tasks on one bot stay in flight until the test completes or stops each.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { handleToolCall, request } from "../scripts/mcp-server.ts";
import { openSse } from "./testing/sse.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { memoryDate } from "./workspace.ts";

describe("independent bot tasks through the isolated control surface", () => {
  let session: VerificationServer;
  const cuaRecordDir = mkdtempSync(join(tmpdir(), "omb-independent-cua-"));
  const cuaRecord = join(cuaRecordDir, "cua-connection.json");
  let models: string[];
  /** What the server started with: its own bot, and how many threads one bot runs at once. */
  let starters: Set<string>, threads: unknown;
  /** This test's own folder for the engine's dumps and gates, which are named by model. */
  let turns: string;
  const sockets: Socket[] = [];
  const evidence: Array<Record<string, unknown>> = [];

  const api = async (method: string, path: string, body?: unknown, fromApp = false) => {
    const response = await fetch(`${session.info.url}${path}`, {
      method, headers: { "content-type": "application/json", ...(fromApp ? { origin: session.info.url } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (method !== "GET") evidence.push({ method, path, ...(path.startsWith("/api/auth/") ? {} : { body }), status: response.status });
    return { status: response.status, body: await response.json() as any };
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result: any = await handleToolCall(name, args, (path, options) => request(path, options, session.info.url));
    if (name !== "list_bots" && name !== "list_available_models") evidence.push({ tool: name, args, result });
    return result;
  };
  const control = async (args: string[]) => {
    const result = await runControlOmb([...args, "--url", session.info.url]);
    evidence.push({ command: args, result });
    return result as any;
  };
  const internal = async (token: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${session.info.url}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const result = { status: response.status, body: await response.json() as any };
    // Record the exercised authorization boundary, never the bearer itself.
    evidence.push({ authority: "captured provider capability", method, path, body, result });
    return result;
  };
  const botState = async (botId: string) => (await tool("list_bots", {})).bots.find((bot: any) => bot.id === botId);
  const modelFile = (model: string, extension: string) => join(turns, `${model.replace(/[^\w-]/g, "_")}.${extension}`);
  const dump = async (model: string) => {
    await expect.poll(() => existsSync(modelFile(model, "json")), { timeout: 15_000 }).toBe(true);
    return JSON.parse(readFileSync(modelFile(model, "json"), "utf8"));
  };
  const permission = async (model: string, id: string, input: Record<string, unknown> = { command: "ls -la ./dist" }) => {
    const launched = await dump(model);
    const socketPath = launched.askSocket;
    const socket = connect(socketPath);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const answers: any[] = [];
    createInterface({ input: socket }).on("line", (line) => answers.push(JSON.parse(line)));
    socket.write(`${JSON.stringify({ t: "ask", id, kind: "permission", tool: "Bash", input })}\n`);
    return answers;
  };

  // One server for all: every test has bots, threads and gates of its own.
  beforeAll(async () => {
    // The approval deadline fires only on a marker file.
    // The server hears the desktop app's driver record from its parent, as the app's own server does; absent, there is none.
    // The gated fake goes into the configuration before the first start: set through the API afterwards, the server set
    // Claude up a second time.
    const gated = (config: Record<string, any>, dataDir: string) => {
      const wrapper = join(dataDir, "gated-claude.mjs");
      writeFileSync(join(dataDir, "turns"), dataDir);
      const fake = pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href;
      writeFileSync(wrapper, [
        "#!/usr/bin/env node",
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        `const turns = readFileSync(${JSON.stringify(join(dataDir, "turns"))}, "utf8");`,
        'const at = process.argv.indexOf("--model");',
        'const model = (at < 0 ? "probe" : process.argv[at + 1]).replace(/[^\\w-]/g, "_");',
        'process.env.FAKE_CLAUDE_MODE = "slow";',
        'process.env.OMB_FIXTURE_CWD = process.cwd();',
        'process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(turns, model + ".gate");',
        'process.env.FAKE_CLAUDE_DUMP = join(turns, model + ".json");',
        `await import(${JSON.stringify(fake)});`,
      ].join("\n"), { mode: 0o700 });
      config.instances.claude.config.cli = wrapper;
    };
    session = await launchVerificationServer({ ...process.env, OMB_TEST_APPROVAL_CLOCK: "1", OMB_TEST_DESKTOP_CUA_CONNECTION: cuaRecord },
      undefined, undefined, undefined, undefined, undefined, [], undefined, undefined, gated);
    evidence.push({ fixture: session.info });
    starters = new Set((await api("GET", "/api/bots?messages=0")).body.bots.map((bot: any) => bot.id));
    threads = (await api("GET", "/api/config")).body.threads;
    const catalog = await tool("list_available_models", {});
    models = catalog.instances.find((instance: any) => instance.instanceId === "claude").models.options.map((model: any) => model.id);
    expect(models.length).toBeGreaterThanOrEqual(2);
  }, 30_000);

  afterAll(async () => {
    rmSync(cuaRecordDir, { recursive: true, force: true });
    if (!session) return;
    const evidencePath = `${session.info.logPath}.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.info(JSON.stringify({ ...session.info, evidencePath }));
    await session.close();
  });

  beforeEach(({ task }) => {
    evidence.push({ test: task.name });
    turns = mkdtempSync(join(session.info.dataDir, "turns-"));
    writeFileSync(join(session.info.dataDir, "turns"), turns);
  });

  // Nothing of a test's runs on into the next: its rooms and bots are stopped and deleted.
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const left of [cuaRecord, join(session.info.dataDir, "expire-approvals")]) rmSync(left, { force: true });
    await expect.poll(async () => {
      const { groups, bots } = (await api("GET", "/api/bots?messages=0")).body;
      for (const group of groups) {
        await api("POST", `/api/groups/${group.id}/interrupt`, {});
        await api("DELETE", `/api/groups/${group.id}`);
      }
      const made = bots.filter((bot: any) => !starters.has(bot.id));
      for (const bot of made) {
        for (const task of bot.tasks) if (task.busy) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: task.threadId });
        await api("DELETE", `/api/bots/${bot.id}`);
      }
      return groups.length + made.length;
    }, { timeout: 20_000 }).toBe(0);
    expect((await api("PATCH", "/api/config", { threads })).status).toBe(200);
  }, 30_000);

  it("denies the permission from its desktop notification once and ignores a replay", async () => {
    const bot = (await tool("create_bot", { name: "Scout", instance_id: "claude", model: models[0] })).bot;
    const threadId = bot.activeTaskId;
    await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { approvalMode: "ask" });
    const stream = await openSse(`${session.info.url}/api/events`);
    try {
      await control(["send", "--bot", bot.id, "--text", "Check the build."]);
      const answers = await permission(models[0], "banner-request");
      const { notification } = await stream.until((frame) => frame.kind === "notify" && frame.notification.kind === "approval", 10_000);
      expect(notification.denial).toMatchObject({ threadId, requestId: "banner-request", messageId: expect.any(String) });
      const tap = { requestId: notification.denial.requestId, notificationMessageId: notification.denial.messageId, behavior: "deny", message: "Denied by the user." };
      const respond = () => api("POST", `/api/threads/${threadId}/respond`, tap);
      expect((await respond()).status).toBe(200);
      await expect.poll(() => answers).toMatchObject([{ id: "banner-request", behavior: "deny" }]);
      expect((await respond()).body.outcome).toBe("unavailable");
      expect(answers).toHaveLength(1);

      const replacement = await permission(models[0], tap.requestId, { command: "pwd" });
      const next = await stream.until((frame) => frame.kind === "notify" && frame.notification.denial?.requestId === tap.requestId
        && frame.notification.denial.messageId !== tap.notificationMessageId, 10_000);
      expect((await respond()).body.outcome).toBe("unavailable");
      expect(replacement).toHaveLength(0);
      const fresh = { ...tap, notificationMessageId: next.notification.denial.messageId };
      expect((await api("POST", `/api/threads/${threadId}/respond`, fresh)).body.outcome).toBe("rejected");
      await expect.poll(() => replacement).toMatchObject([{ id: tap.requestId, behavior: "deny" }]);
    } finally {
      stream.close();
    }
  }, 30_000);

  it("holds coordinated work behind a peer's approval only while that card holds its last slot, says so, and delivers it once", async () => {
    const chief = (await tool("create_bot", { name: "Mailbox Chief", instance_id: "claude", model: models[0] })).bot;
    const peer = (await tool("create_bot", { name: "Mailbox Peer", instance_id: "claude", model: models[1] })).bot;
    await api("PATCH", `/api/bots/${peer.id}/tasks/${peer.activeTaskId}`, { approvalMode: "ask" });
    await control(["send", "--bot", peer.id, "--text", "Hold this review until I approve the check."]);
    const answers = await permission(models[1], "mailbox-approval");
    await expect.poll(async () => (await botState(peer.id)).activity).toBe("waiting-on-you");
    // One thread per bot: the card's thread holds the peer's only slot.
    expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
    await control(["send", "--bot", chief.id, "--text", "Ask the reviewer to check the release notes, then return the result here."]);
    const token = (await dump(models[0])).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const roster = await internal(token, "GET", "/api/internal/agents");
    expect(roster.status).toBe(200);
    expect(roster.body.bots.find((bot: any) => bot.id === peer.id)).toMatchObject({
      status: "waiting-on-user", statusText: "waiting on the user", busy: true,
    });
    const queued = await internal(token, "POST", "/api/internal/coordinate-bots", {
      botIds: [peer.id], message: "MAILBOX_REVIEW: check the release notes.",
    });
    expect(queued.status).toBe(200);
    const requestId = queued.body.receipts[0].requestId;
    expect(queued.body.receipts).toEqual([{
      botId: peer.id,
      botName: "Mailbox Peer",
      outcome: "queued",
      detail: "sent to \"@Mailbox Chief · work\"; it runs after anything still running there",
      requestId: expect.any(String),
      threadId: expect.any(String),
    }]);
    const handoff = () => readHandoffs(session.info.dataDir).find((node) => node.id === requestId);
    const peerThread = handoff()!.threadId;
    expect(peerThread).not.toBe(peer.activeTaskId);
    expect(queued.body.receipts[0].threadId).toBe(peerThread);
    writeFileSync(modelFile(models[0], "gate"), "finish");
    const chiefMessages = async () => (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === chief.id).messages as any[];
    const queuedChips = async () => (await chiefMessages()).filter((message: any) => message.tool?.name?.startsWith("Queued for @Mailbox Peer"));
    await expect.poll(async () => (await queuedChips()).length).toBe(1);
    const [chip] = await queuedChips();
    expect(chip.threadRef).toMatchObject({ botId: peer.id, threadId: peer.activeTaskId });
    expect(chip.tool.name).toBe(`Queued for @Mailbox Peer behind your approval in “${chip.threadRef.title}”`);
    expect(chip.tool.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(handoff()?.status).toBe("queued");
    expect(await queuedChips()).toHaveLength(1);
    expect((await chiefMessages()).filter((message: any) => message.tool?.name === "Sent to Mailbox Peer")).toHaveLength(1);
    await expect.poll(async () => (await botState(chief.id)).busy).toBe(false);
    await control(["send", "--bot", chief.id, "--text", "Is the review moving?"]);
    const told = async () => JSON.stringify((await dump(models[0])).prompt ?? "");
    await expect.poll(told).toContain("waiting for a free slot: that teammate is waiting on the person's approval in its thread");
    expect(await told()).toContain(chip.threadRef.title);
    await expect.poll(async () => (await botState(chief.id)).busy).toBe(false);
    expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 3 } })).status).toBe(200);
    await expect.poll(() => handoff()?.status, { timeout: 10_000 }).toBe("running");
    const peerNow = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === peer.id);
    expect(peerNow.tasks.find((task: any) => task.threadId === peer.activeTaskId)?.activity).toBe("waiting-on-you");
    expect(answers).toEqual([]);
    await control(["messages", "--bot", chief.id, "--limit", "10"]);
    const allowed = await api("POST", `/api/threads/${peer.activeTaskId}/respond`, { requestId: "mailbox-approval", behavior: "allow" });
    expect(allowed.body.outcome).toBe("allowed-once");
    await expect.poll(() => answers.some((answer) => answer.id === "mailbox-approval")).toBe(true);
    writeFileSync(modelFile(models[1], "gate"), "finish");
    await expect.poll(async () => {
      const bots = (await api("GET", "/api/bots")).body.bots;
      const current = bots.find((bot: any) => bot.id === chief.id);
      return !current.busy && current.messages.some((message: any) =>
        message.from?.botId === peer.id && message.roomRequest?.id === requestId && message.roomRequest.phase === "result");
    }, { timeout: 20_000 }).toBe(true);
    const bots = (await api("GET", "/api/bots")).body.bots;
    const peerState = bots.find((bot: any) => bot.id === peer.id);
    expect(peerState.threadId).toBe(peer.activeTaskId);
    expect(peerState.messages.some((message: any) => message.text?.includes("MAILBOX_REVIEW"))).toBe(false);
    const targetMessages = (await api("GET", `/api/threads/${peerThread}/messages?limit=100`)).body.messages;
    expect(targetMessages.filter((message: any) => message.roomRequest?.id === requestId && message.roomRequest.phase === "request")).toHaveLength(1);
    expect(targetMessages.some((message: any) => message.text?.includes("MAILBOX_REVIEW"))).toBe(true);
    await expect.poll(() => handoff()?.status, { timeout: 10_000 }).toBe("completed");
    expect(await queuedChips()).toHaveLength(1);
    expect((await control(["wait", "--bot", peer.id, "--timeout", "15"])).status).toBe("settled");
    await control(["messages", "--bot", peer.id, "--limit", "10"]);
    await control(["messages", "--bot", chief.id, "--limit", "15"]);
  }, 60_000);

  it("tells the Chief what became of each teammate approval, and that an unanswered one did not run", async () => {
    const chief = (await tool("create_bot", { name: "Release Chief", instance_id: "claude", model: models[0] })).bot;
    const peer = (await tool("create_bot", { name: "Release Peer", instance_id: "claude", model: models[1] })).bot;
    expect((await api("PATCH", `/api/bots/${peer.id}`, { approvalMode: "ask" })).status).toBe(200);
    await control(["send", "--bot", chief.id, "--text", "Ask the reviewer to run the release checks, then report back."]);
    const token = (await dump(models[0])).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const sent = await internal(token, "POST", "/api/internal/coordinate-bots", {
      botIds: [peer.id], message: "RELEASE_CHECKS: run the release checks.",
    });
    expect(sent.status).toBe(200);
    const requestId = sent.body.receipts[0].requestId;
    const handoff = () => readHandoffs(session.info.dataDir).find((node) => node.id === requestId);
    const workThread = handoff()!.threadId;
    writeFileSync(modelFile(models[0], "gate"), "finish");
    const chiefChips = async () => (await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=100`)).body.messages
      .filter((message: any) => message.kind === "activity" && message.from?.botId === peer.id && message.threadRef?.threadId === workThread
        && message.tool && !message.roomRequest) as any[];
    const card = async (id: string) => (await api("GET", `/api/threads/${workThread}/messages?limit=100`)).body.messages
      .find((message: any) => message.card?.requestId === id);

    const deniedAnswers = await permission(models[1], "denied-approval", { command: "git push --force" });
    await expect.poll(async () => (await chiefChips()).map((chip) => chip.tool.name)).toEqual(["Waiting on your approval in @Release Peer"]);
    expect((await api("POST", `/api/threads/${workThread}/respond`, { requestId: "denied-approval", behavior: "deny" })).status).toBeLessThan(300);
    await expect.poll(() => deniedAnswers.some((answer) => answer.id === "denied-approval" && answer.behavior === "deny")).toBe(true);
    await expect.poll(async () => (await chiefChips()).map((chip) => [chip.tool.name, chip.tool.ok]))
      .toEqual([["@Release Peer's request was denied", false]]);

    const unanswered = await permission(models[1], "unanswered-approval", { command: "npm run release-check" });
    await expect.poll(async () => Boolean(await card("unanswered-approval"))).toBe(true);
    expect((await chiefChips()).at(-1).tool.name).toBe("Waiting on your approval in @Release Peer");
    const expiry = join(session.info.dataDir, "expire-approvals");
    writeFileSync(expiry, "expire");
    await expect.poll(() => unanswered.find((answer) => answer.id === "unanswered-approval")).toMatchObject({ behavior: "deny", message: expect.stringContaining("nobody answered this permission request in time") });
    rmSync(expiry, { force: true });
    await expect.poll(async () => (await chiefChips()).map((chip) => [chip.tool.name, chip.tool.ok])).toEqual([
      ["@Release Peer's request was denied", false],
      ["Nobody answered @Release Peer's approval in time — that step did not run", false],
    ]);
    expect((await card("unanswered-approval")).card).toMatchObject({ answered: "deny", dismissed: true });

    const lint = await permission(models[1], "lint-approval", { command: "npm run lint" });
    await expect.poll(async () => Boolean(await card("lint-approval"))).toBe(true);
    writeFileSync(expiry, "expire");
    await expect.poll(() => lint.find((answer) => answer.id === "lint-approval")).toMatchObject({ behavior: "deny", message: expect.stringContaining("nobody answered this permission request in time") });
    rmSync(expiry, { force: true });
    const retried = await permission(models[1], "lint-retry", { command: "npm run lint" });
    await expect.poll(async () => Boolean(await card("lint-retry"))).toBe(true);
    expect((await api("POST", `/api/threads/${workThread}/respond`, { requestId: "lint-retry", behavior: "allow" })).status).toBeLessThan(300);
    await expect.poll(() => retried.find((answer) => answer.id === "lint-retry")).toMatchObject({ behavior: "allow" });
    await expect.poll(async () => (await chiefChips()).map((chip) => [chip.tool.name, chip.tool.ok])).toEqual([
      ["@Release Peer's request was denied", false],
      ["Nobody answered @Release Peer's approval in time — that step did not run", false],
      ["Nobody answered @Release Peer's approval in time — that step did not run", false],
      ["@Release Peer got your approval", true],
    ]);

    writeFileSync(modelFile(models[1], "gate"), "finish");
    await expect.poll(() => handoff()?.status, { timeout: 20_000 }).toBe("waiting");
    const question = handoff()!.question ?? "";
    expect(question).toContain("“Bash: npm run release-check”");
    expect(question).not.toContain("git push");
    expect(question).not.toContain("npm run lint");
    await expect.poll(async () => (await api("GET", `/api/threads/${workThread}/messages?limit=100`)).body.messages
      .some((message: any) => message.card?.requestId?.startsWith("needs-input-") && message.card.options?.includes("Try again"))).toBe(true);
    await expect.poll(async () => (await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=100`)).body.messages
      .some((message: any) => message.tool?.name?.includes("needs your input") && message.tool.name.includes("npm run release-check"))).toBe(true);
    evidence.push({ requestId, question: question.slice(0, 400) });
  }, 60_000);

  it.each(["finish", "fail"] as const)("tells a delegating bot that its teammate's approval went unanswered, so the step did not run (turn ends: %s)", async (ending) => {
    const chief = (await tool("create_bot", { name: "Delegating Chief", instance_id: "claude", model: models[0] })).bot;
    const peer = (await tool("create_bot", { name: "Delegated Peer", instance_id: "claude", model: models[1] })).bot;
    // The Chief stays at the default Full access: a routine run's conversation hands the peer's new work thread no level, as
    // nobody chose one there, so the peer's own Ask holds.
    expect((await api("PATCH", `/api/bots/${peer.id}`, { approvalMode: "ask" })).status).toBe(200);
    const routine = await api("POST", "/api/routines", {
      name: "Release checks", prompt: "Delegate the release checks to the reviewer.", botId: chief.id, enabled: false,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    });
    expect(routine.status).toBe(201);
    const run = (await api("POST", `/api/routines/${routine.body.routine.id}/run`)).body.run;
    const runThread = async () => (await api("GET", "/api/routines")).body.runs.find((candidate: any) => candidate.id === run.id)?.threadId as string | undefined;
    await expect.poll(runThread).toBeTruthy();
    const token = (await dump(models[0])).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const delegated = await internal(token, "POST", "/api/internal/coordinate-bots", { botIds: [peer.id], message: "RELEASE_CHECKS: run the release checks." });
    expect(delegated.status).toBe(200);
    expect(delegated.body.receipts).toEqual([expect.objectContaining({ botId: peer.id, outcome: "queued", requestId: expect.any(String) })]);
    const requestId = delegated.body.receipts[0].requestId as string;
    const handoff = () => readHandoffs(session.info.dataDir).find((node) => node.id === requestId);
    expect(handoff()).toMatchObject({ botId: peer.id, mode: "work", reply: "resume" });
    writeFileSync(modelFile(models[0], "gate"), "finish");
    const unanswered = await permission(models[1], "unanswered-delegated", { command: "npm run release-check" });
    const peerCard = async () => {
      for (const task of (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === peer.id).tasks as any[]) {
        const found = (await api("GET", `/api/threads/${task.threadId}/messages?limit=100`)).body.messages
          .find((message: any) => message.card?.requestId === "unanswered-delegated");
        if (found) return found;
      }
      return undefined;
    };
    await expect.poll(async () => Boolean(await peerCard()), { timeout: 15_000 }).toBe(true);
    const expiry = join(session.info.dataDir, "expire-approvals");
    writeFileSync(expiry, "expire");
    await expect.poll(() => unanswered.find((answer) => answer.id === "unanswered-delegated")).toMatchObject({ behavior: "deny", message: expect.stringContaining("nobody answered this permission request in time") });
    rmSync(expiry, { force: true });
    // whole, so the engine never reads the gate half-written
    writeFileSync(`${modelFile(models[1], "gate")}.tmp`, ending);
    renameSync(`${modelFile(models[1], "gate")}.tmp`, modelFile(models[1], "gate"));
    const note = "[OpenMausBot: nobody answered the approval for “Bash: npm run release-check” in time, so it did not run.";
    const runMessages = async () => (await api("GET", `/api/threads/${await runThread()}/messages?limit=100`)).body.messages as any[];
    const reported = async () => (await runMessages()).find((message: any) => message.roomRequest?.id === requestId && message.roomRequest.phase === "result")?.tool;
    if (ending === "finish") {
      await expect.poll(reported, { timeout: 20_000 }).toBeTruthy();
      expect(await reported()).toMatchObject({ name: "Delegated Peer replied", ok: true });
      expect(String((await reported())!.output).startsWith(note)).toBe(true);
      await expect.poll(() => handoff()?.status, { timeout: 20_000 }).toBe("completed");
      expect(handoff()!.result.startsWith(note)).toBe(true);
    } else {
      await expect.poll(reported, { timeout: 20_000 }).toBeTruthy();
      expect(await reported()).toMatchObject({ ok: false });
      expect((await reported())!.name).toBe("Delegated Peer — failed: Fixture turn failed. Before it stopped it made 1 tool call: Bash ×1.");
      await expect.poll(() => handoff()?.status, { timeout: 20_000 }).toBe("failed");
    }
    const woken = async () => JSON.stringify((await dump(models[0])).prompt);
    await expect.poll(woken, { timeout: 20_000 }).toContain("[From @Delegated Peer (bot) · report on assignment");
    expect(await woken()).toContain("nobody answered the approval for “Bash: npm run release-check” in time, so it did not run. Do not report it as done; it needs the person's approval.");
  }, 60_000);

  it("tells a room's coordinator that a member's approval went unanswered, so the step did not run", async () => {
    const chief = (await tool("create_bot", { name: "Room Chief", instance_id: "claude", model: models[0] })).bot;
    const peer = (await tool("create_bot", { name: "Room Peer", instance_id: "claude", model: models[1] })).bot;
    expect((await api("PATCH", `/api/bots/${peer.id}`, { approvalMode: "ask" })).status).toBe(200);
    const created = await api("POST", "/api/groups", {
      name: "Release room", memberIds: [chief.id, peer.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: chief.id } },
    });
    expect(created.status).toBe(201);
    const room = created.body.group;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: "Have the reviewer run the release checks." }, true)).status).toBe(202);
    const token = (await dump(models[0])).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const sent = await internal(token, "POST", "/api/internal/coordinate-bots", { botIds: [peer.id], message: "RELEASE_CHECKS: run the release checks." });
    expect(sent.status).toBe(200);
    const requestId = sent.body.receipts[0].requestId;
    const handoff = () => readHandoffs(session.info.dataDir).find((node) => node.id === requestId);
    expect(handoff()).toMatchObject({ groupId: room.id });
    writeFileSync(modelFile(models[0], "gate"), "finish");
    const unanswered = await permission(models[1], "unanswered-room", { command: "npm run release-check" });
    await expect.poll(async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=100`)).body.messages
      .some((message: any) => message.card?.requestId === "unanswered-room"), { timeout: 15_000 }).toBe(true);
    const expiry = join(session.info.dataDir, "expire-approvals");
    writeFileSync(expiry, "expire");
    await expect.poll(() => unanswered.find((answer) => answer.id === "unanswered-room")).toMatchObject({ behavior: "deny", message: expect.stringContaining("nobody answered this permission request in time") });
    rmSync(expiry, { force: true });
    writeFileSync(modelFile(models[1], "gate"), "finish");
    await expect.poll(() => handoff()?.status, { timeout: 20_000 }).toBe("waiting");
    expect(handoff()!.question).toContain("“Bash: npm run release-check”");
  }, 60_000);

  it("ends a one-way notice whose recipient thread was deleted before it started, without restarting the sender", async () => {
    const sender = (await tool("create_bot", { name: "Independent sender", instance_id: "claude", model: models[0] })).bot;
    const recipient = (await tool("create_bot", { name: "Independent recipient", instance_id: "claude", model: models[1] })).bot;
    // One slot, held by the recipient's own turn, so the notice queues.
    const capacity = (await api("GET", "/api/config")).body.threads?.maxConcurrentPerBot ?? 2;
    expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } })).status).toBe(200);
    try {
      await control(["send", "--bot", recipient.id, "--text", "Hold the recipient's slot."]);
      await expect.poll(async () => (await botState(recipient.id)).busy, { timeout: 15_000 }).toBe(true);
      await control(["send", "--bot", sender.id, "--text", "Prepare independent work."]);
      const launched = await dump(models[0]);
      const token = launched.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const sent = await internal(token, "POST", "/api/internal/coordinate-bots", {
        botIds: [recipient.id], message: "Own this work.", thread: "new", reply: "none",
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const receipt = sent.body.receipts[0];
      expect(receipt).toMatchObject({ botId: recipient.id, outcome: "queued", threadId: expect.any(String), requestId: expect.any(String) });
      const threadId = receipt.threadId as string;
      const notice = () => readHandoffs(session.info.dataDir).find((node) => node.id === receipt.requestId);
      expect(notice()).toMatchObject({ mode: "notify", reply: "none", status: "queued", threadId });
      expect((await api("DELETE", `/api/bots/${recipient.id}/tasks/${threadId}`)).status).toBe(200);
      await expect.poll(() => notice()?.status, { timeout: 15_000 }).toMatch(/^(failed|cancelled)$/);
      expect(notice()!.executions).toBe(0);
      writeFileSync(modelFile(models[0], "gate"), "finish sender");
      expect((await control(["wait", "--bot", sender.id, "--timeout", "15"])).status).toBe("settled");
      const after = (await api("GET", `/api/threads/${sender.activeTaskId}/messages`)).body.messages as any[];
      expect(after.filter((message: any) => message.tool?.ok === false)).toEqual([]);
      expect(after.filter((message: any) => message.roomRequest?.phase === "result")).toEqual([]);
      expect((await api("GET", `/api/threads/${threadId}/messages`)).status).toBe(404);
      expect((await botState(recipient.id)).tasks.some((task: any) => task.threadId === threadId)).toBe(false);
      expect((await botState(sender.id)).busy).toBe(false);
      expect((await dump(models[0])).pid).toBe(launched.pid);
      writeFileSync(modelFile(models[1], "gate"), "finish recipient");
      await expect.poll(async () => (await botState(recipient.id)).busy, { timeout: 15_000 }).toBe(false);
    } finally {
      expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: capacity } })).status).toBe(200);
    }
  }, 45_000);

  it("replaces the final worked thread with blank context but refuses to delete it while running", async () => {
    const created = await tool("create_bot", { name: "Last thread fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const threadId = created.bot.activeTaskId;
    await control(["send", "--bot", botId, "--task", threadId, "--text", "LAST_THREAD_WORK"]);
    await dump(models[0]);
    expect((await api("DELETE", `/api/bots/${botId}/tasks/${threadId}`)).status).toBe(409);
    writeFileSync(modelFile(models[0], "gate"), "finish");
    expect((await control(["wait", "--bot", botId, "--task", threadId, "--timeout", "15"])).status).toBe("settled");
    const before = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === botId);
    expect(before.tasks).toHaveLength(1);
    expect(before.messages.some((message: any) => message.role === "user" && message.text === "LAST_THREAD_WORK")).toBe(true);
    const artifact = join(session.info.dataDir, "task-workspaces", botId, threadId, "result.txt");
    writeFileSync(artifact, "Retain generated project files");

    const deleted = await api("DELETE", `/api/bots/${botId}/tasks/${threadId}`);
    expect(deleted.status).toBe(200);
    const fresh = deleted.body.bot;
    expect(fresh.tasks).toHaveLength(1);
    expect(fresh.threadId).not.toBe(threadId);
    // The fresh thread is the bot's main thread, which shows as Main until a person names it.
    expect(fresh.tasks[0]).toMatchObject({ threadId: fresh.threadId, title: "Main", busy: false });
    expect(fresh.messages).toEqual([]);
    expect(fresh.modelSelection).toEqual(before.modelSelection);
    expect(readFileSync(artifact, "utf8")).toBe("Retain generated project files");
    expect((await api("DELETE", `/api/bots/${botId}/tasks/${threadId}`)).status).toBe(404);
    const loaded = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === botId);
    expect(loaded.threadId).toBe(fresh.threadId);
    expect(loaded.messages).toEqual([]);
    await control(["send", "--bot", botId, "--task", fresh.threadId, "--text", "NEW_THREAD_WORK"]);
    expect((await control(["wait", "--bot", botId, "--task", fresh.threadId, "--timeout", "15"])).status).toBe("settled");
    const messages = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === botId).messages;
    expect(messages.some((message: any) => message.text === "NEW_THREAD_WORK")).toBe(true);
    expect(messages.some((message: any) => message.text === "LAST_THREAD_WORK")).toBe(false);
    evidence.push({ deletedThreadId: threadId, replacementThreadId: fresh.threadId, blankReplacement: true, artifactRetained: true });
  }, 30_000);

  it("rejects blank memory replacements, caps new titles, and retains project files after deletion", async () => {
    const created = await tool("create_bot", { name: "Release review fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const task = await api("POST", `/api/bots/${botId}/tasks`, { title: `  ${"t".repeat(120)}  ` });
    expect(task.status).toBe(201);
    expect(task.body.task.title).toBe("t".repeat(80));
    const threadId = task.body.task.threadId;
    await control(["send", "--bot", botId, "--task", threadId, "--text", "REVIEW_MEMORY_OWNER"]);
    const launched = await dump(models[0]);
    const token = launched.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    expect((await internal(token, "POST", "/api/internal/memory", { action: "append", text: "A unique saved fact.", scope: "everywhere" })).status).toBe(200);
    for (const text of ["", " \n\t "]) {
      expect((await internal(token, "POST", "/api/internal/memory", { action: "replace", oldText: "unique saved fact", text })).status).toBe(400);
      expect((await api("GET", `/api/bots/${botId}/memory`)).body.text).toBe(`- ${memoryDate()} · from chat "${"t".repeat(60)}…" · A unique saved fact.\n`);
    }
    const project = join(session.info.dataDir, "task-workspaces", botId, threadId, "result.txt");
    writeFileSync(project, "Generated project files are retained.");
    await control(["interrupt", "--bot", botId, "--task", threadId]);
    await expect.poll(async () => (await botState(botId)).busy, { timeout: 10_000 }).toBe(false);
    expect((await api("DELETE", `/api/bots/${botId}/tasks/${threadId}`)).status).toBe(200);
    expect((await api("DELETE", `/api/bots/${botId}`)).status).toBe(200);
    expect(readFileSync(project, "utf8")).toBe("Generated project files are retained.");
    evidence.push({ cappedTitleLength: 80, blankMemoryReplacementRejected: true, generatedFilesRetained: true });
  }, 30_000);

  it("exposes background waiting threads and pins paired approval answers to the displayed request", async () => {
    const created = await tool("create_bot", { name: "Phone approval fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const threadA = created.bot.activeTaskId;
    await api("PATCH", `/api/bots/${botId}/tasks/${threadA}`, { approvalMode: "ask" });
    await control(["send", "--bot", botId, "--task", threadA, "--text", "Hold thread A for approval"]);
    const answersA = await permission(models[0], "phone-approval-a");

    const second = await tool("create_task", { target_type: "bot", target_id: botId, title: "Phone background B" });
    const threadB = second.task.taskId;
    await control(["set-model", "--bot", botId, "--task", threadB, "--instance", "claude", "--model", models[1]]);
    await api("PATCH", `/api/bots/${botId}/tasks/${threadB}`, { approvalMode: "ask" });
    await control(["send", "--bot", botId, "--task", threadB, "--text", "Hold thread B for approval"]);
    const answersB = await permission(models[1], "phone-approval-b");
    await expect.poll(async () => (await botState(botId)).tasks.filter((task: any) => task.activity === "waiting-on-you").length).toBe(2);
    await tool("switch_task", { target_type: "bot", target_id: botId, task_id: threadA });

    const invitation = await api("POST", "/api/auth/pairing", { label: "Isolated iOS approval fixture", scopes: ["client", "admin"] });
    expect(invitation.status).toBe(200);
    const accepted = await api("POST", "/api/auth/pair", { code: invitation.body.code, label: "Isolated iOS client" });
    expect(accepted.status).toBe(200);
    const paired = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${session.info.url}${path}`, {
        method, headers: { "content-type": "application/json", authorization: `Bearer ${accepted.body.token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const fleet = await paired("GET", "/api/bots?messages=50");
    const bot = fleet.body.bots.find((candidate: any) => candidate.id === botId);
    expect(bot.threadId).toBe(threadA);
    expect(bot.tasks.find((task: any) => task.threadId === threadB)?.activity).toBe("waiting-on-you");
    expect(bot.messages.some((message: any) => message.card?.requestId === "phone-approval-b")).toBe(false);
    const background = await paired("GET", `/api/threads/${threadB}/messages?limit=50`);
    expect(background.body.messages.some((message: any) => message.card?.requestId === "phone-approval-b" && !message.card.answered)).toBe(true);

    const stale = await paired("POST", `/api/threads/${threadA}/respond`, { requestId: "phone-approval-b", behavior: "allow" });
    expect(stale.body.outcome).toBe("unavailable");
    expect(answersA).toEqual([]);
    expect(answersB).toEqual([]);
    const answered = await paired("POST", `/api/threads/${threadB}/respond`, { requestId: "phone-approval-b", behavior: "allow" });
    expect(answered.status).toBe(200);
    expect(answered.body.outcome).toBe("allowed-once");
    await expect.poll(() => answersB.some((answer) => answer.id === "phone-approval-b")).toBe(true);
    expect(answersA).toEqual([]);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === threadA)?.activity).toBe("waiting-on-you");
    evidence.push({ phoneApproval: { botId, threadA, threadB, backgroundActivity: "waiting-on-you", staleOutcome: stale.body.outcome, displayedOutcome: answered.body.outcome } });
    await control(["interrupt", "--bot", botId, "--task", threadA]);
    await control(["interrupt", "--bot", botId, "--task", threadB]);
  }, 45_000);

  it("keeps A and B independent across selection, models, approvals, and stopping A", async () => {
    const created = await tool("create_bot", { name: "Independent fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const taskA = created.bot.activeTaskId;
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${taskA}`, { approvalMode: "ask" })).status).toBe(200);
    await control(["send", "--bot", botId, "--task", taskA, "--text", "ONLY_A"]);
    const launchedA = await dump(models[0]);

    const second = await tool("create_task", { target_type: "bot", target_id: botId, title: "Independent B" });
    const taskB = second.task.taskId;
    await control(["set-model", "--bot", botId, "--task", taskB, "--instance", "claude", "--model", models[1]]);
    // This settings action models the trusted app's same-origin request.
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${taskB}`, { approvalMode: "auto" })).status).toBe(409);
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${taskB}`, { approvalMode: "auto" }, true)).status).toBe(200);
    await control(["send", "--bot", botId, "--task", taskB, "--text", "ONLY_B"]);
    const launchedB = await dump(models[1]);
    expect(launchedA.pid).not.toBe(launchedB.pid);
    expect(launchedA.argv[launchedA.argv.indexOf("--model") + 1]).toBe(models[0]);
    expect(launchedB.argv[launchedB.argv.indexOf("--model") + 1]).toBe(models[1]);
    expect(launchedA.argv[launchedA.argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(launchedB.argv[launchedB.argv.indexOf("--permission-mode") + 1]).toBe("auto");
    evidence.push({ providerSelections: [models[0], models[1]], distinctProcesses: true });
    expect(launchedA.env.OMB_FIXTURE_CWD).toBe(realpathSync(join(session.info.dataDir, "task-workspaces", botId, taskA)));
    expect(launchedB.env.OMB_FIXTURE_CWD).toBe(realpathSync(join(session.info.dataDir, "task-workspaces", botId, taskB)));

    const tokenA = launchedA.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    const tokenB = launchedB.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
    expect(tokenA).not.toBe(tokenB);
    const appended = await Promise.all([
      internal(tokenA, "POST", "/api/internal/memory", { botId, threadId: taskA, action: "append", text: "A remembers apples.", scope: "everywhere" }),
      internal(tokenB, "POST", "/api/internal/memory", { botId, threadId: taskB, action: "append", text: "B remembers berries.", scope: "everywhere" }),
    ]);
    expect(appended.map((result) => result.status)).toEqual([200, 200]);
    const memory = (await api("GET", `/api/bots/${botId}/memory`)).body.text;
    expect(memory).toContain("A remembers apples.");
    expect(memory).toContain("B remembers berries.");
    expect((await internal(tokenA, "POST", "/api/internal/memory", { action: "replace", oldText: "A remembers apples.", text: "A remembers apricots." })).status).toBe(200);
    expect((await internal(tokenB, "POST", "/api/internal/memory", { action: "replace", oldText: "A remembers apples.", text: "stale overwrite" })).status).toBe(409);
    const foreign = await tool("create_bot", { name: "Foreign memory owner" });
    expect((await internal(tokenA, "POST", "/api/internal/memory", { botId: foreign.bot.id, action: "append", text: "foreign write" })).status).toBe(403);
    expect((await internal(tokenA, "POST", "/api/internal/memory", { botId, threadId: taskB, action: "append", text: "wrong conversation" })).status).toBe(403);
    expect((await api("GET", `/api/bots/${foreign.bot.id}/memory`)).body.text).toBe("");

    await tool("switch_task", { target_type: "bot", target_id: botId, task_id: taskA });
    await tool("switch_task", { target_type: "bot", target_id: botId, task_id: taskB });
    expect((await botState(botId)).tasks.filter((task: any) => task.busy)).toHaveLength(2);
    expect((await control(["wait", "--bot", botId, "--task", taskA, "--timeout", "1"])).status).toBe("timed-out");
    const changeBusy = await api("PATCH", `/api/bots/${botId}/tasks/${taskA}`, { modelSelection: { instanceId: "claude", model: models[1] } });
    expect(changeBusy.status).toBe(409);

    const answerA = await permission(models[0], "approval-a");
    await expect.poll(async () => (await botState(botId)).tasks.find((task: any) => task.taskId === taskA)?.activity).toBe("waiting-on-you");
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === taskB)?.activity).toBe("working");
    expect((await api("POST", `/api/bots/${botId}/respond`, { threadId: taskA, requestId: "approval-a", behavior: "allow" })).status).toBe(200);
    await expect.poll(() => answerA.some((answer) => answer.id === "approval-a")).toBe(true);

    await control(["interrupt", "--bot", botId, "--task", taskA]);
    await expect.poll(async () => (await botState(botId)).tasks.find((task: any) => task.taskId === taskA)?.busy).toBe(false);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === taskB)?.busy).toBe(true);
    expect((await internal(tokenA, "POST", "/api/internal/memory", { action: "append", text: "expired write" })).status).toBe(401);
    expect((await internal(tokenB, "POST", "/api/internal/memory", { action: "append", text: "B is still authorized." })).status).toBe(200);
    expect((await control(["wait", "--bot", botId, "--task", taskA, "--timeout", "1"])).status).toBe("settled");
    writeFileSync(modelFile(models[1], "gate"), "finish B");
    expect((await control(["wait", "--bot", botId, "--task", taskB, "--timeout", "10"])).status).toBe("settled");
    const messagesA = await control(["messages", "--bot", botId, "--task", taskA]);
    const messagesB = await control(["messages", "--bot", botId, "--task", taskB]);
    expect(JSON.stringify(messagesA.messages)).not.toContain("ONLY_B");
    expect(JSON.stringify(messagesB.messages)).not.toContain("ONLY_A");
    expect(messagesB.messages.some((message: any) => message.role === "bot" && message.text?.includes("ONLY_B"))).toBe(true);

    const userA = messagesA.messages.find((message: any) => message.role === "user");
    expect((await api("POST", `/api/bots/${botId}/messages/${userA.id}/edit`, { threadId: taskB, text: "wrong task" })).status).toBe(404);
    expect((await api("POST", `/api/bots/${botId}/active-branch`, { threadId: taskB, messageId: userA.id })).status).toBe(404);

    await tool("switch_task", { target_type: "bot", target_id: botId, task_id: taskA });
    const legacyModel = models.at(-1)!;
    expect((await api("PATCH", `/api/bots/${botId}`, { modelSelection: { instanceId: "claude", model: legacyModel } })).status).toBe(200);
    const final = await botState(botId);
    expect(final.tasks.find((task: any) => task.taskId === taskA).modelSelection.model).toBe(legacyModel);
    expect(final.tasks.find((task: any) => task.taskId === taskB).modelSelection.model).toBe(models[1]);
  }, 45_000);

  it("cancels a detached routine on its captured provider after an idle sibling changes the default", async () => {
    const created = await tool("create_bot", { name: "Routine provider fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const selectedThread = created.bot.activeTaskId;
    const routine = await api("POST", "/api/routines", {
      name: "Captured routine provider", prompt: "ROUTINE_PROVIDER_OWNER", botId, runOn: "maus", enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    expect(routine.status).toBe(201);
    const launched = await api("POST", `/api/routines/${routine.body.routine.id}/run`);
    expect(launched.status).toBe(201);
    await dump(models[0]);
    const run = (await api("GET", "/api/routines")).body.runs.find((item: any) => item.id === launched.body.run.id);
    expect(run.threadId).not.toBe(selectedThread);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === run.threadId)?.busy).toBe(true);
    expect((await api("PATCH", `/api/bots/${botId}`, {
      modelSelection: { instanceId: "offline-fixture", model: "offline-model" },
    })).status).toBe(200);
    expect((await api("POST", `/api/routine-runs/${run.id}/cancel`)).status).toBe(200);
    await expect.poll(async () => (await botState(botId)).tasks.find((task: any) => task.taskId === run.threadId)?.busy,
      { timeout: 10_000 }).toBe(false);
    const final = await botState(botId);
    expect(final.tasks.find((task: any) => task.taskId === run.threadId)?.modelSelection.instanceId).toBe("offline-fixture");
    expect(final.tasks.find((task: any) => task.taskId === selectedThread)?.modelSelection.instanceId).toBe("offline-fixture");
    evidence.push({ routineCancelledOnOriginalProvider: true, runId: run.id, taskId: run.threadId });
  }, 30_000);

  it("keeps a Group's profile model fixed while allowing independent idle task settings", async () => {
    const created = await tool("create_bot", { name: "Group model fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const threadId = created.bot.activeTaskId;
    const group = (await api("POST", "/api/groups", { name: "Captured Group provider", memberIds: [botId] })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}/setup`, {
      action: "complete", cwd: null, bulletin: "", defaultResponder: { kind: "member", botId },
    })).status).toBe(200);
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "GROUP_MODEL_OWNER" })).status).toBe(202);
    await dump(models[0]);
    const selection = { instanceId: "claude", model: models[1] };
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { modelSelection: selection })).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${botId}/model`, selection)).status).toBe(409);
    expect((await api("PATCH", `/api/bots/${botId}`, { modelSelection: selection })).status).toBe(409);
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { modelSelection: selection, updateBotDefault: true })).status).toBe(409);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === threadId)?.modelSelection).toEqual(selection);
    const profile = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === botId);
    expect(profile.modelSelection.model).toBe(models[0]);
    expect((await api("POST", `/api/groups/${group.id}/interrupt`, {})).status).toBe(200);
    await expect.poll(async () => (await botState(botId)).busy, { timeout: 10_000 }).toBe(false);
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { modelSelection: selection, updateBotDefault: true })).status).toBe(200);
    expect((await botState(botId)).modelSelection).toEqual(selection);
    evidence.push({ groupDefaultPreservedUntilStop: true, groupId: group.id, selectedTaskId: threadId });
  }, 30_000);

  it("lets a chat-only session change its thread's model, never the bot's default", async () => {
    const created = await tool("create_bot", { name: "Client default fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const threadId = created.bot.activeTaskId;
    const opened = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const token = (await api("POST", "/api/auth/pair", { code: opened.body.code })).body.token as string;
    const asClient = async (method: string, path: string, body: unknown) => {
      const response = await fetch(`${session.info.url}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      evidence.push({ authority: "client-only session", method, path, body, status: response.status });
      return { status: response.status, body: await response.json() as any };
    };
    const selection = { instanceId: "claude", model: models[1] };
    expect((await asClient("PATCH", `/api/bots/${botId}`, { modelSelection: selection })).status).toBe(403);
    const refused = await asClient("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { modelSelection: selection, updateBotDefault: true });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect((await botState(botId)).modelSelection.model).toBe(models[0]);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === threadId)?.modelSelection.model).toBe(models[0]);
    const threadOnly = await asClient("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { modelSelection: selection });
    expect(threadOnly.status, JSON.stringify(threadOnly.body)).toBe(200);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === threadId)?.modelSelection).toEqual(selection);
    expect((await botState(botId)).modelSelection.model).toBe(models[0]);
  }, 30_000);

  it("runs a second engine of the same bot in the selected project folder at the same time", async () => {
    const created = await tool("create_bot", { name: "Shared project fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const taskA = created.bot.activeTaskId;
    const cwd = join(turns, "selected-project");
    mkdirSync(cwd);
    expect((await api("PATCH", `/api/bots/${botId}`, { cwd })).status).toBe(200);
    await control(["send", "--bot", botId, "--task", taskA, "--text", "PROJECT_A"]);
    expect((await dump(models[0])).env.OMB_FIXTURE_CWD).toBe(realpathSync(cwd));
    const second = await tool("create_task", { target_type: "bot", target_id: botId, title: "Project sibling" });
    const taskB = second.task.taskId;
    await control(["set-model", "--bot", botId, "--task", taskB, "--instance", "claude", "--model", models[1]]);
    await control(["send", "--bot", botId, "--task", taskB, "--text", "PROJECT_B_PARALLEL"]);
    expect((await dump(models[1])).env.OMB_FIXTURE_CWD).toBe(realpathSync(cwd));
    const both = await botState(botId);
    expect(both.tasks.find((task: any) => task.taskId === taskA)?.busy).toBe(true);
    expect(both.tasks.find((task: any) => task.taskId === taskB)?.busy).toBe(true);
    expect(JSON.stringify((await control(["messages", "--bot", botId, "--task", taskB])).messages)).not.toContain("project folder");
    await control(["interrupt", "--bot", botId, "--task", taskA]);
    await control(["interrupt", "--bot", botId, "--task", taskB]);
    evidence.push({ parallelThreadsInOneProjectFolder: true, botId, taskA, taskB });
  }, 45_000);

  it.skipIf(process.platform !== "darwin")("claims the shared computer only on first use and keeps a sibling stop from releasing it", async () => {
    // The fake provider only receives this inert descriptor; no UI driver is launched.
    writeFileSync(cuaRecord, JSON.stringify({
      mode: "embedded", socketPath: join(session.info.dataDir, "never-used.sock"),
      mcpCommand: join(session.info.dataDir, "never-launched-computer"), mcpArgs: ["mcp"], mcpEnv: {},
    }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const created = await tool("create_bot", { name: "Computer lease fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    const taskA = created.bot.activeTaskId;
    expect((await api("PATCH", `/api/bots/${botId}`, { computer: "local" })).status).toBe(200);
    await control(["send", "--bot", botId, "--task", taskA, "--text", "COMPUTER_A"]);
    const launchedA = await dump(models[0]);
    const second = await tool("create_task", { target_type: "bot", target_id: botId, title: "Computer sibling" });
    const taskB = second.task.taskId;
    await control(["set-model", "--bot", botId, "--task", taskB, "--instance", "claude", "--model", models[1]]);
    await control(["send", "--bot", botId, "--task", taskB, "--text", "COMPUTER_B"]);
    const launchedB = await dump(models[1]);
    const gate = (launched: any) => {
      const env = launched.mcpConfig.mcpServers.computer.env;
      const url = new URL(env.OMB_CONTROL_URL);
      expect(url.origin).toBe(session.info.url);
      return internal(env.OMB_CONTROL_TOKEN, "GET", `${url.pathname}${url.search}`);
    };
    expect((await gate(launchedB)).body.held).toBe(false);
    const waitingA = gate(launchedA);
    await expect.poll(async () => ((await api("GET", `/api/threads/${taskA}/messages`)).body.messages as any[])
      .some((message) => String(message.tool?.name ?? "").startsWith("Waiting for its turn on this computer")), { timeout: 15_000 }).toBe(true);
    await control(["interrupt", "--bot", botId, "--task", taskA]);
    expect((await waitingA).body.held).toBe(true);
    expect((await gate(launchedA)).status).toBe(401);
    expect((await gate(launchedB)).body.held).toBe(false);
    await control(["interrupt", "--bot", botId, "--task", taskB]);
    expect((await gate(launchedB)).status).toBe(401);

    await control(["send", "--bot", botId, "--task", taskA, "--text", "COMPUTER_A_NEW_GENERATION"]);
    await expect.poll(async () => (await dump(models[0])).pid !== launchedA.pid).toBe(true);
    const relaunchedA = await dump(models[0]);
    expect((await gate(relaunchedA)).body.held).toBe(false);
    await control(["interrupt", "--bot", botId, "--task", taskA]);
  }, 45_000);

  it("runs an unattended task in the bot's own level, still carding what the provider asks, while a sibling runs attended", async () => {
    const created = await tool("create_bot", { name: "Unattended fixture", instance_id: "claude", model: models[0] });
    const botId = created.bot.id;
    expect((await api("PATCH", `/api/bots/${botId}`, { approvalMode: "auto" })).status).toBe(200);
    const hook = await api("POST", "/api/webhooks", { name: "Fixture event", prompt: "UNATTENDED_ONLY", botId, runOn: "maus" });
    expect(hook.status).toBe(201);
    const delivered = await fetch(hook.body.credential.url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(delivered.status).toBe(202);
    const { runId } = await delivered.json() as { runId: string };
    let unattendedTask = "";
    await expect.poll(async () => {
      unattendedTask = (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === runId)?.threadId ?? "";
      return Boolean(unattendedTask);
    }, { timeout: 15_000 }).toBe(true);
    const unattendedLaunch = await dump(models[0]);
    const second = await tool("create_task", { target_type: "bot", target_id: botId, title: "Attended sibling" });
    const attendedTask = second.task.taskId;
    await control(["set-model", "--bot", botId, "--task", attendedTask, "--instance", "claude", "--model", models[1]]);
    await control(["send", "--bot", botId, "--task", attendedTask, "--text", "ATTENDED_ONLY"]);
    const attendedLaunch = await dump(models[1]);
    expect(unattendedLaunch.argv[unattendedLaunch.argv.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(attendedLaunch.argv[attendedLaunch.argv.indexOf("--permission-mode") + 1]).toBe("auto");

    const unattendedAnswers = await permission(models[0], "unattended-permission");
    expect((await control(["wait", "--bot", botId, "--task", unattendedTask, "--timeout", "5"])).status).toBe("needs-user");
    const card = (await api("GET", `/api/threads/${unattendedTask}/messages`)).body.messages
      .find((message: any) => message.card?.requestId === "unattended-permission");
    expect(card.card.heldCode).toBe("approval.held.native");
    expect(unattendedAnswers).toEqual([]);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === attendedTask)?.activity).toBe("working");
    await control(["interrupt", "--bot", botId, "--task", attendedTask]);
    expect((await botState(botId)).tasks.find((task: any) => task.taskId === unattendedTask)?.activity).toBe("waiting-on-you");
    await control(["messages", "--bot", botId, "--task", unattendedTask]);
    await control(["interrupt", "--bot", botId, "--task", unattendedTask]);
  }, 45_000);
});
