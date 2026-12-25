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
async function desktopServer() {
  const port = await freePortBlock([0, 1]);
  const url = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), "omb-working-"));
  closers.push(() => removeTempDir(dataDir));
  mkdirSync(join(dataDir, "tmp"));
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ language: "en", instances: {
    claude: { driver: "claudeAgent", displayName: "Fixture", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } },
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
