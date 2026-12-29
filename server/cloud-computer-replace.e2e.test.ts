// A bot's cloud computer that keeps not waking is replaced by itself, and its routine runs on the new one. One stub plays
// the Cloud's relay: two bots' computers get stuck stopping (they read `archiving`, and the provider accepts their resumes and
// changes nothing), as on 16 Dec. The server is restarted in the middle, with the waits that did not wake them recorded, so the
// decision is read back from its file. Nothing is deleted: the old computer is stopped, renamed and set aside at the relay.
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CLAUDE = join(ROOT, "server/testing/fake-claude-cli.ts");
const INCLUDED = `box_omb_${randomUUID()}`;
const FRAME = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==", "base64");
const MINUTE = 60_000;
/** Every turn takes one screenshot through the cloud computer's tools. */
const USES = { instanceId: "uses", model: "claude-sonnet-5" };
/** Every turn keeps working until the `released` file exists, and uses no computer. */
const WORKS = { instanceId: "works", model: "claude-sonnet-5" };

type Row = { id: string; name?: string; state: string; stuck?: boolean };
type Call = { method: string; path: string; body: any };
type Owner = { bot: { id: string; threadId: string }; routine: { id: string }; box: Row };

describe("a cloud computer that keeps not waking", () => {
  let home = "";
  let data = "";
  let base = "";
  let child: ChildProcess | null = null;
  let output = "";
  let relay: Server;
  const rows: Row[] = [];
  const calls: Call[] = [];
  const aside = new Set<string>();
  /** While set, the provider has not yet answered a create it began. */
  let making: Promise<void> | null = null;
  let released = "";
  let sweeper: Owner;
  let writer: Owner;
  const boxId = (n: number) => `bx_${"23456789abcdefgh"[n]}3456789`;

  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const apiOk = async (method: string, path: string, body?: unknown) => {
    const result = await api(method, path, body);
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(400);
    return result.body;
  };
  async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, ms = 60_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() >= end) throw new Error(`Fixture wait expired: ${JSON.stringify(value)}\n${JSON.stringify(calls.slice(-30))}\n${output.slice(-4000)}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  const isBusy = async (botId: string) => (await apiOk("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId)?.busy as boolean;
  const messages = async (threadId: string) => (await apiOk("GET", `/api/threads/${threadId}/messages?limit=60`)).messages as Array<Record<string, any>>;
  const replies = async (threadId: string) => (await messages(threadId)).filter(message => message.role === "bot" && message.kind === "text").length;
  /** Whether each screenshot the chat's turns took worked. */
  const screenshots = async (threadId: string) => (await messages(threadId)).filter(message => message.tool?.name === "mcp__computer__screenshot").map(message => message.tool.ok);
  const runs = async (routineId: string, status: string) => (((await apiOk("GET", "/api/routines")).runs ?? []) as Array<Record<string, any>>)
    .filter(run => run.routineId === routineId && run.status === status);
  const comesDue = (routineId: string) => apiOk("PATCH", `/api/routines/${routineId}`, { schedule: { type: "once", at: Date.now() + 1_000 } });
  const askForScreenshot = (botId: string) => apiOk("POST", `/api/bots/${botId}/messages`, { text: "Take a screenshot of your desktop" });

  /** A bot whose cloud computer was made and used once, with a routine for later. */
  async function botWithComputer(name: string, routineModel: typeof USES): Promise<Owner> {
    const { bot } = await apiOk("POST", "/api/bots", { name });
    await apiOk("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "cloud", modelSelection: USES });
    const { routine } = await apiOk("POST", "/api/routines", { name: "Inbox sweep", prompt: "Sweep the inbox", botId: bot.id, modelSelection: routineModel,
      schedule: { type: "once", at: Date.now() + 3 * 60 * MINUTE } });
    const had = rows.length;
    await askForScreenshot(bot.id);
    await until(async () => await isBusy(bot.id) === false && rows.length === had + 1, Boolean);
    return { bot, routine, box: rows[had]! };
  }

  async function launch() {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    output = "";
    const relayBase = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
    child = spawn(process.execPath, [join(ROOT, "server/index.ts")], {
      cwd: ROOT,
      env: {
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
        PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, TEMP: home, TMP: home, TMPDIR: home,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        OMB_BOAT_API: `${relayBase}/own-key-must-not-be-used`,
        OMB_CLOUD_BOAT_URL: `${relayBase}/relay/api/box/v1`,
        OMB_CLOUD_BOAT_TOKEN: INCLUDED,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", chunk => { output += chunk; });
    child.stderr?.on("data", chunk => { output += chunk; });
    await until(async () => {
      if (child!.exitCode !== null) throw new Error(`the server exited:\n${output}`);
      try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; }
    }, Boolean, 30_000);
  }

  beforeAll(async () => {
    relay = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://relay.test");
      let raw = "";
      req.on("data", chunk => { raw += chunk; });
      req.on("end", () => {
        const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
        const path = url.pathname.replace(/^\/relay\/api\/box\/v1/, "");
        const body = raw ? JSON.parse(raw) : {};
        calls.push({ method: req.method ?? "GET", path, body });
        if (req.headers.authorization !== `Bearer ${INCLUDED}` || !url.pathname.startsWith("/relay/api/box/v1")) return send(401, { ok: false, code: "unauthorized", message: "Unauthorized" });
        if (path === "/boxes" && req.method === "GET") return send(200, { ok: true, boxes: rows, pageInfo: { nextCursor: null } });
        if (path === "/boxes" && req.method === "POST") {
          const row = { id: boxId(rows.length), state: "provisioning" };
          rows.push(row);
          const answer = () => send(201, { ok: true, box: row });
          return making ? void making.then(answer) : answer();
        }
        const [, id = "", verb = ""] = /^\/boxes\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [];
        const row = rows.find(candidate => candidate.id === id);
        if (!row) return send(404, { ok: false, code: "not_found", message: "Not found" });
        if (!verb && req.method === "PATCH") { row.name = body.name; return send(200, { ok: true, box: row }); }
        if (!verb && req.method === "GET") {
          if (row.state === "provisioning" || row.state === "resuming") row.state = "ready";
          return send(200, { ok: true, box: { ...row } });
        }
        // Stuck stopping: every resume is accepted, and the computer stays archiving.
        if (verb === "resume" && req.method === "POST") {
          if (row.stuck) return send(202, { ok: true, box: row });
          row.state = "resuming";
          return send(200, { ok: true, box: row });
        }
        // A stop goes through, even for the stuck one: the provider takes it back.
        if (verb === "stop" && req.method === "POST") { row.state = "archived"; row.stuck = false; return send(200, { ok: true, box: row }); }
        if (verb === "set-aside") { if (req.method === "POST") aside.add(row.id); else aside.delete(row.id); return send(200, { ok: true, aside: req.method === "POST" }); }
        if (verb === "desktop" && req.method === "POST") return send(200, { desktopUrl: `https://desktop.invalid/${row.id}` });
        if (verb === "commands" && req.method === "POST") return send(200, { exitCode: 0, stdout: "captured", stderr: "" });
        if (verb === "artifacts" && req.method === "GET") { res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(FRAME.length) }); return res.end(FRAME); }
        send(404, { ok: false, code: "not_found", message: "Not found" });
      });
    });
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve));
    home = mkdtempSync(join(tmpdir(), "omb-cloud-replace-"));
    data = join(home, "data");
    mkdirSync(data, { recursive: true });
    released = join(home, "released");
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
      uses: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_USES_CLOUD_COMPUTER: "1" } },
      works: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_RELEASE: released } },
    } }));
    await launch();
    sweeper = await botWithComputer("Sweeper", USES);
    writer = await botWithComputer("Writer", WORKS);

    // Stopped by the server, then stuck stopping at the provider. Three earlier waits that found each stuck in the same stop,
    // the first 110 minutes ago, are on record when the server comes back, with Sweeper's routine known to use the computer.
    await waitForExit(child!, { signal: "SIGTERM" });
    child = null;
    const now = Date.now(), miss = (ago: number) => ({ at: now - ago, reason: "still_stopping", retry: "later", newComputerHelps: false, state: "archiving",
      stateSince: now - 2 * 60 * MINUTE, resumed: true });
    for (const { box } of [sweeper, writer]) Object.assign(box, { state: "archiving", stuck: true });
    writeFileSync(join(data, "cloud-computer-lifecycle.json"), JSON.stringify([sweeper, writer].map(({ bot, box }) => ({ owner: bot.id, boxId: box.id,
      firstSeen: now - 2 * 60 * MINUTE, touched: now, startedAt: now - 2 * 60 * MINUTE, misses: [miss(110 * MINUTE), miss(75 * MINUTE), miss(40 * MINUTE)] }))));
    writeFileSync(join(data, "routine-computers.json"), JSON.stringify([sweeper.routine.id]));
    await launch();
  }, 120_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (relay) await new Promise<void>(resolve => { relay.closeAllConnections(); relay.close(() => resolve()); });
    if (home) await removeTempDir(home);
  });

  it("is woken again, not replaced, for a chat while its bot works in another conversation", async () => {
    const { bot, routine, box } = writer, name = box.name;
    await comesDue(routine.id);
    await until(() => runs(routine.id, "running"), found => found.length === 1);
    // Its stop ends at last, so the wake it gets instead brings it back.
    Object.assign(box, { state: "archived", stuck: false });
    const before = calls.length, said = await replies(bot.threadId);
    await askForScreenshot(bot.id);
    await until(() => replies(bot.threadId), count => count > said);

    const since = calls.slice(before);
    expect(output).toContain(`${box.id} keeps not waking: not replaced: a person or a turn is using it`);
    expect(since.some(call => call.path === `/boxes/${box.id}/resume`)).toBe(true);
    expect(await screenshots(bot.threadId)).toEqual([true, true]);
    expect(since.filter(call => call.path === `/boxes/${box.id}/stop` || call.method === "DELETE")).toEqual([]);
    expect(box.name).toBe(name);
    expect(rows).toHaveLength(2);
    expect(await runs(routine.id, "running")).toHaveLength(1);
    writeFileSync(released, "");
    await until(() => runs(routine.id, "completed"), found => found.length === 1);
  }, 120_000);

  it("is set aside with its files after waits that did not wake it, even across a restart, and the routine and a message sent meanwhile go on on the new computer", async () => {
    const { bot, routine, box: old } = sweeper, name = old.name;
    const before = calls.length, said = await replies(bot.threadId);
    let made = () => {};
    making = new Promise(resolve => { made = resolve; });

    await comesDue(routine.id);
    await until(() => rows.length, count => count === 3, 90_000);
    // The person writes to the bot while its new computer is being made: taken, not turned away.
    await askForScreenshot(bot.id);
    making = null;
    made();
    const [run] = await until(() => runs(routine.id, "completed"), found => found.length === 1, 90_000);
    await until(() => replies(bot.threadId), count => count > said);

    const since = calls.slice(before);
    // Not woken again first: it already met the rule.
    expect(since.filter(call => call.path === `/boxes/${old.id}/resume`)).toEqual([]);
    // Stopped, renamed, set aside at the relay (so it holds no place at once), never deleted; a new computer was made.
    expect(since.some(call => call.method === "POST" && call.path === `/boxes/${old.id}/stop`)).toBe(true);
    // Named as a take-back's computer is, with the time.
    expect(old.name).toMatch(/-set-aside-\d{4}-\d{2}-\d{2}-\d{6}$/);
    expect(old.name).not.toBe(name);
    expect(aside.has(old.id)).toBe(true);
    expect(since.filter(call => call.method === "DELETE")).toEqual([]);
    expect(rows).toHaveLength(3);
    const fresh = rows[2]!;
    expect(fresh.name).toBe(name);
    // The run and the person's message each took their screenshot, and none on the old computer.
    expect(await screenshots(run!.threadId)).toEqual([true]);
    expect(await screenshots(bot.threadId)).toEqual([true, true]);
    expect(since.some(call => call.path === `/boxes/${fresh.id}/artifacts`)).toBe(true);
    expect(since.filter(call => call.path === `/boxes/${old.id}/artifacts`)).toEqual([]);
    // The replacement is on record, marked as one for a computer that never woke.
    const replacements = JSON.parse(readFileSync(join(data, "boat-replacements.json"), "utf8")) as { boxId: string; wake?: boolean; setAside?: { newBoxId?: string } }[];
    expect(replacements).toEqual([expect.objectContaining({ boxId: old.id, wake: true, setAside: expect.objectContaining({ newBoxId: fresh.id }) })]);
    expect(output).toMatch(/keeps not waking: set aside for a new computer: it stayed stuck stopping 3 times in a row over \d+ minutes/);

    // Settings lists it as set aside from this bot, with the date it is kept until, and Use again makes it the bot's again:
    // the new computer is set aside in its place, and nothing is deleted.
    const listed = (await apiOk("GET", "/api/computers/boxes")).instances as Array<Record<string, any>>;
    const row = listed.find(instance => instance.boxId === old.id);
    expect(row).toMatchObject({ ownerBotId: null, asideFor: { botId: bot.id } });
    expect(row!.asideUntil).toBeGreaterThan(Date.now() + 6 * 24 * 60 * MINUTE);
    // A run reads completed a moment before its bot's turn has ended, and Use again waits for that.
    await until(() => isBusy(bot.id), busy => busy === false);
    expect(await apiOk("POST", `/api/computers/boxes/${old.id}/take-back`, { confirmName: old.name })).toEqual({ ok: true, previous: fresh.id });
    expect(old.name).toBe(name);
    expect(fresh.name).toMatch(/-set-aside-\d{4}-\d{2}-\d{2}-\d{6}$/);
    expect(aside.has(fresh.id)).toBe(true);
    expect(aside.has(old.id)).toBe(false);
    expect(calls.slice(before).filter(call => call.method === "DELETE" && !call.path.endsWith("/set-aside"))).toEqual([]);
    // Taken back, it is no longer to be deleted, and its wake replacement is still counted.
    const after = JSON.parse(readFileSync(join(data, "boat-replacements.json"), "utf8")) as { boxId: string; wake?: boolean; setAside?: unknown }[];
    expect(after.find(entry => entry.boxId === old.id)).toEqual(expect.objectContaining({ wake: true }));
    expect(after.find(entry => entry.boxId === old.id)).not.toHaveProperty("setAside");
  }, 180_000);
});
