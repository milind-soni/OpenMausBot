import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKING = { hold: true, reason: "running" };
const NOTHING = { hold: false };
const closers: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

/** The app's own server, as the desktop starts it, with a bot whose turns run until they are stopped. */
async function desktopServer(codexEnvironment: Record<string, string> = {}) {
  const port = await freePortBlock([0, 1]);
  const url = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), "omb-working-"));
  closers.push(() => removeTempDir(dataDir));
  mkdirSync(join(dataDir, "tmp"));
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en", instances: {
    claude: { driver: "claudeAgent", displayName: "Fixture", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } },
    codex: { driver: "codex", displayName: "Fixture", config: { cli: join(ROOT, "server/testing/fake-codex-app-server.ts") }, environment: codexEnvironment },
  } }));
  const owner = randomBytes(32).toString("base64url");
  const env = verificationServerEnvironment({ ...process.env, FAKE_CLAUDE_MODE: "hang", OMB_TEST_DESKTOP_OWNER_TOKEN: owner }, dataDir, port);
  let child: ChildProcess | undefined;
  /** How often the server told the app that work started or stopped. */
  let told = 0;
  const start = async () => {
    told = 0;
    const proc = child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    proc.on("message", (message: { type?: string }) => { if (message.type === "openmausbot:work-changed") told += 1; });
    await expect.poll(() => fetch(`${url}/api/health`).then((answer) => answer.ok, () => proc.exitCode === null ? false : `exited ${proc.exitCode}`), { timeout: hostTimeout(30_000) }).toBe(true);
  };
  closers.push(() => waitForExit(child, { signal: "SIGTERM" }));
  await start();
  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const answer = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json", "x-openmausbot-desktop-owner": owner }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await answer.json();
    expect(answer.status, `${method} ${path}: ${JSON.stringify(result)}`).toBeLessThan(300);
    return result;
  };
  const dump = join(dataDir, "fake-claude-dump.json");
  return {
    api, start,
    told: () => told,
    kill: () => waitForExit(child, { signal: "SIGKILL" }),
    respond: (threadId: string, body: unknown) => fetch(`${url}/api/threads/${threadId}/respond`, { method: "POST", headers: { origin: url, "content-type": "application/json", "x-openmausbot-desktop-owner": owner }, body: JSON.stringify(body) }),
    wake: () => api("GET", "/api/routines/wake"),
    /** Sends with `send` and gives the socket the started engine asks its permissions through. */
    async turn(send: () => Promise<unknown>): Promise<string> {
      rmSync(dump, { force: true });
      await send();
      await expect.poll(() => existsSync(dump), { timeout: hostTimeout(20_000) }).toBe(true);
      return JSON.parse(readFileSync(dump, "utf8")).askSocket;
    },
  };
}

it("holds for a turn in a conversation or a room, not while one waits on a person, and not after a crash", async () => {
  const app = await desktopServer();
  const { bot } = await app.api("POST", "/api/bots", { name: "Night worker", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  await app.api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" });
  expect(await app.wake()).toEqual(NOTHING);
  const before = app.told();

  const askSocket = await app.turn(() => app.api("POST", `/api/bots/${bot.id}/messages`, { text: "Work until you are stopped.", threadId: bot.threadId }));
  expect(await app.wake()).toEqual(WORKING);
  expect(app.told()).toBe(before + 1);

  const socket: Socket = connect(askSocket);
  closers.push(() => { socket.destroy(); });
  const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
  const ask = (at: Socket, id: string) => at.write(`${JSON.stringify({ t: "ask", id, tool: "Bash", input: { command: `printf ${id}` } })}\n`);
  const cards = async (threadId: string, answered: boolean) => (await app.api("GET", `/api/threads/${threadId}/messages`)).messages
    .filter((message: { card?: { requestId?: string; answered?: string } }) => message.card?.requestId && Boolean(message.card.answered) === answered).length;
  ask(socket, first);
  ask(socket, second);
  await expect.poll(() => cards(bot.threadId, false), { timeout: hostTimeout(20_000) }).toBe(2);
  await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(NOTHING);
  await expect.poll(app.told).toBe(before + 2);
  await app.api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: first, behavior: "allow" });
  await expect.poll(() => cards(bot.threadId, true), { timeout: hostTimeout(20_000) }).toBe(1);
  expect(await app.wake(), "the other card still waits").toEqual(NOTHING);
  await app.api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: second, behavior: "allow" });
  await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(WORKING);
  await expect.poll(app.told).toBe(before + 3);
  await app.api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(NOTHING);
  await expect.poll(app.told).toBe(before + 4);

  const { group } = await app.api("POST", "/api/groups", { name: "Night shift", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  const roomSocket = await app.turn(() => app.api("POST", `/api/groups/${group.id}/messages`, { text: "Work until you are stopped.", threadId: group.threadId }));
  expect(await app.wake()).toEqual(WORKING);
  await expect.poll(app.told).toBe(before + 5);
  const room: Socket = connect(roomSocket);
  closers.push(() => { room.destroy(); });
  ask(room, third);
  await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(NOTHING);
  await app.api("POST", `/api/threads/${group.threadId}/respond`, { requestId: third, behavior: "allow" });
  await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(WORKING);

  await app.kill();
  await app.start();
  expect(await app.wake()).toEqual(NOTHING);
}, hostTimeout(120_000));

it("works again once an answer its engine refuses closes the card, in a conversation and a room", async () => {
  const app = await desktopServer();
  const { bot } = await app.api("POST", "/api/bots", { name: "Night worker", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  await app.api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" });
  const { group } = await app.api("POST", "/api/groups", { name: "Night shift", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  for (const [path, threadId] of [[`/api/bots/${bot.id}/messages`, bot.threadId], [`/api/groups/${group.id}/messages`, group.threadId]]) {
    const socket = connect(await app.turn(() => app.api("POST", path, { text: "Work until you are stopped.", threadId })));
    closers.push(() => { socket.destroy(); });
    const requestId = randomUUID();
    socket.write(`${JSON.stringify({ t: "ask", id: requestId, tool: "Bash", input: { command: "ls" } })}\n`);
    const card = async () => (await app.api("GET", `/api/threads/${threadId}/messages`)).messages.find((message: any) => message.card?.requestId === requestId)?.card;
    await expect.poll(card, { timeout: hostTimeout(20_000) }).toBeTruthy();
    await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(NOTHING);
    await app.respond(threadId, { requestId, behavior: "answer", message: "Words are no approval." });
    expect(await card()).toMatchObject({ answered: "unavailable", dismissed: true });
    expect.soft(await app.wake(), path).toEqual(WORKING);
    if (threadId === group.threadId) continue;
    await app.api("POST", `/api/bots/${bot.id}/interrupt`, { threadId });
    await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(NOTHING);
  }
}, hostTimeout(120_000));

it("holds while an engine works on beside its open question, in a conversation and a room", async () => {
  const gates = mkdtempSync(join(tmpdir(), "omb-question-"));
  closers.push(() => removeTempDir(gates));
  const gate = join(gates, "finish");
  const app = await desktopServer({ FAKE_CODEX_MODE: "async-question", FAKE_CODEX_ASYNC_QUESTION_GATE: gate });
  const { bot } = await app.api("POST", "/api/bots", { name: "Night worker", modelSelection: { instanceId: "codex", model: "gpt-5.5" } });
  const { group } = await app.api("POST", "/api/groups", { name: "Night shift", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  for (const [path, threadId] of [[`/api/bots/${bot.id}/messages`, bot.threadId], [`/api/groups/${group.id}/messages`, group.threadId]]) {
    rmSync(gate, { force: true });
    await app.api("POST", path, { text: "Which source?", threadId });
    const open = async () => (await app.api("GET", `/api/threads/${threadId}/messages`)).messages.some((message: any) => message.card?.requestId && !message.card.answered);
    await expect.poll(open, { timeout: hostTimeout(20_000) }).toBe(true);
    expect.soft(await app.wake(), path).toEqual(WORKING);
    writeFileSync(gate, "");
    await expect.poll(app.wake, { timeout: hostTimeout(20_000) }).toEqual(NOTHING);
    expect(await open(), "the question outlives the turn").toBe(true);
    if (threadId === group.threadId) continue;
    const row = (await app.api("GET", "/api/bots?messages=0")).bots.find((one: any) => one.id === bot.id);
    expect(row.tasks.find((task: any) => task.threadId === threadId)).toMatchObject({ activity: "waiting-on-you", busy: false });
  }
}, hostTimeout(120_000));
