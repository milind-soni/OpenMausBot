// The way back for a computer set aside from a bot: Settings → Desktops & browser → Desktops lists it as that bot's, set
// aside; opening it is checked against the plan's computers at once, and taking it back makes it the bot's computer again,
// setting the bot's computer until then aside in its place. One stub plays the Cloud's relay, with its set-aside rules
// (a stopped set-aside computer holds no place; its wake is checked against the plan first) on a plan of one computer, and
// later as a relay from before that route. The real server runs, and is restarted in the middle. Nothing is deleted.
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
const DAY = 24 * 60 * 60_000;

type Row = { id: string; name?: string; state: string };
type Call = { method: string; path: string; body: any };

describe("a computer set aside from a bot", () => {
  let home = "";
  let data = "";
  let base = "";
  let child: ChildProcess | null = null;
  let output = "";
  let relay: Server;
  const rows: Row[] = [];
  const calls: Call[] = [];
  /** The relay's set-aside computers. */
  const aside = new Set<string>();
  /** A relay from before the set-aside route answers it 403 `not_available`. */
  let oldRelay = false;
  /** A rename to this name is never answered (the server is killed meanwhile). */
  let holdRename: string | null = null;
  let heldRename: import("node:http").ServerResponse | null = null;
  const boxId = (n: number) => `bx_${"23456789abcdefgh"[n]}3456789`;
  /** Held against the plan of one computer as the relay counts them: all but a stopped set-aside one. */
  const held = (except: string) => rows.filter(row => row.id !== except && !(aside.has(row.id) && row.state === "archived")).length;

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
  const listed = async () => (await apiOk("GET", "/api/computers/boxes")).instances as Array<Record<string, any>>;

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
  async function stop() {
    await waitForExit(child!, { signal: "SIGTERM" });
    child = null;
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
          return send(201, { ok: true, box: row });
        }
        const [, id = "", verb = ""] = /^\/boxes\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [];
        if (verb === "set-aside" && oldRelay) return send(403, { ok: false, code: "not_available", message: "This cloud computer action is not included." });
        const row = rows.find(candidate => candidate.id === id);
        if (!row) return send(404, { ok: false, code: "not_found", message: "Not found" });
        if (!verb && req.method === "PATCH") {
          if (body.name === holdRename) { heldRename = res; return; }
          row.name = body.name;
          return send(200, { ok: true, box: row });
        }
        if (!verb && req.method === "GET") {
          if (row.state === "provisioning" || row.state === "resuming") row.state = "ready";
          return send(200, { ok: true, box: { ...row } });
        }
        if (verb === "resume" && req.method === "POST") {
          if (aside.has(row.id) && held(row.id) + 1 > 1) {
            const fields = { reason: "at_once", plan: "Personal", limit: 1, used: held(row.id) };
            return send(429, { ok: false, code: "limit_reached", message: "Your Personal plan includes 1 cloud computer at once. Delete one to start another.", ...fields, error: { code: "limit_reached", ...fields } });
          }
          aside.delete(row.id);
          row.state = "resuming";
          return send(200, { ok: true, box: row });
        }
        if (verb === "stop" && req.method === "POST") { row.state = "archived"; return send(200, { ok: true, box: row }); }
        if (verb === "set-aside" && req.method === "DELETE") { aside.delete(row.id); return send(200, { ok: true, aside: false }); }
        if (verb === "set-aside" && req.method === "POST") {
          if (row.state !== "archived" && row.state !== "archiving") return send(409, { ok: false, code: "not_stopped", message: "Stop this cloud computer before setting it aside." });
          aside.add(row.id);
          return send(200, { ok: true, aside: true });
        }
        if (verb === "desktop" && req.method === "POST") return send(200, { desktopUrl: `https://desktop.invalid/${row.id}` });
        if (verb === "commands" && req.method === "POST") return send(200, { exitCode: 0, stdout: "captured", stderr: "" });
        if (verb === "artifacts" && req.method === "GET") { res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(FRAME.length) }); return res.end(FRAME); }
        send(404, { ok: false, code: "not_found", message: "Not found" });
      });
    });
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve));
    home = mkdtempSync(join(tmpdir(), "omb-take-back-"));
    data = join(home, "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
      // Every turn takes one screenshot through the cloud computer's tools.
      uses: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_USES_CLOUD_COMPUTER: "1" } },
    } }));
    await launch();
  }, 60_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (relay) await new Promise<void>(resolve => { relay.closeAllConnections(); relay.close(() => resolve()); });
    if (home) await removeTempDir(home);
  });

  it("is listed as its bot's, opens only within the plan, is taken back as the bot's computer, and the bot works on it", async () => {
    const { bot } = await apiOk("POST", "/api/bots", { name: "Sweeper" });
    await apiOk("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "cloud", modelSelection: { instanceId: "uses", model: "claude-sonnet-5" } });
    // The bot's computer is made and used once.
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Take a screenshot of your desktop" });
    await until(async () => (await apiOk("GET", "/api/bots?messages=0")).bots.find((candidate: any) => candidate.id === bot.id), found => found?.busy === false && rows.length === 1);
    const old = rows[0]!;
    const name = old.name!;

    // Two days ago it stopped answering and was set aside (stopped, renamed, freed at the relay), and the bot got a new one.
    await stop();
    const setAt = Date.now() - 2 * DAY, setAsideName = `${name}-set-aside-${new Date(setAt).toISOString().slice(0, 10)}`;
    Object.assign(old, { name: setAsideName, state: "archived" });
    aside.add(old.id);
    const current: Row = { id: boxId(1), name, state: "archived" };
    rows.push(current);
    // As the set-aside did, its create receipt goes, so no create for the bot finds it again.
    const receipts = JSON.parse(readFileSync(join(data, "box-create-requests.json"), "utf8")) as { version: number; requests: Array<{ boxId?: string }> };
    writeFileSync(join(data, "box-create-requests.json"), JSON.stringify({ ...receipts, requests: receipts.requests.filter(request => request.boxId !== old.id) }));
    writeFileSync(join(data, "boat-replacements.json"), JSON.stringify([{ owner: bot.id, boxId: old.id, at: setAt, toldBot: true, toldPerson: true,
      setAside: { name: setAsideName, until: setAt + 7 * DAY, newBoxId: current.id } }]));
    await launch();

    // Settings lists it as the bot's, set aside: not "its bot no longer exists".
    const before = await listed();
    expect(before.find(instance => instance.boxId === old.id)).toMatchObject({ ownerBotId: null, orphaned: true, asideFor: { botId: bot.id, name: "Sweeper" }, asideUntil: setAt + 7 * DAY });
    expect(before.find(instance => instance.boxId === current.id)).toMatchObject({ ownerBotId: bot.id, orphaned: false });

    // On a plan of one computer, opening it would make two: the relay says so, and nothing starts.
    const opened = await api("POST", `/api/computers/boxes/${old.id}/open`, {});
    expect(opened).toEqual({ status: 429, body: { error: "Your Personal plan includes 1 cloud computer at once. Delete one to start another.", code: "limit_reached" } });
    expect(old.state).toBe("archived");
    expect(aside.has(old.id)).toBe(true);
    // The bot's own computer is not one to open or take back here.
    expect((await api("POST", `/api/computers/boxes/${current.id}/take-back`, { confirmName: name })).status).toBe(409);
    expect((await api("POST", `/api/computers/boxes/${old.id}/take-back`, { confirmName: "something else" })).status).toBe(409);

    // Taken back: it has the bot's name again, and the bot's computer until then is set aside in its place.
    const callsBefore = calls.length;
    expect(await apiOk("POST", `/api/computers/boxes/${old.id}/take-back`, { confirmName: setAsideName })).toEqual({ ok: true, previous: current.id });
    expect(old.name).toBe(name);
    expect(current.name).toMatch(new RegExp(`^${name}-set-aside-\\d{4}-\\d{2}-\\d{2}-\\d{6}$`));
    expect([...aside]).toEqual([current.id]);
    expect(calls.slice(callsBefore).filter(call => call.method === "DELETE" && !call.path.endsWith("/set-aside"))).toEqual([]);
    const records = JSON.parse(readFileSync(join(data, "boat-replacements.json"), "utf8")) as Array<Record<string, any>>;
    expect(records).toEqual([expect.objectContaining({ owner: bot.id, boxId: current.id, manual: true, setAside: expect.objectContaining({ name: current.name }) })]);

    // Across a restart the list says the same, the other way round.
    await stop();
    await launch();
    const after = await listed();
    expect(after.find(instance => instance.boxId === old.id)).toMatchObject({ ownerBotId: bot.id, orphaned: false });
    expect(after.find(instance => instance.boxId === current.id)).toMatchObject({ ownerBotId: null, asideFor: { botId: bot.id, name: "Sweeper" } });

    // The bot works on the computer taken back: it wakes within the plan, since the other is set aside.
    const working = calls.length;
    await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Take another screenshot" });
    await until(async () => (await apiOk("GET", "/api/bots?messages=0")).bots.find((candidate: any) => candidate.id === bot.id), found => found?.busy === false);
    const since = calls.slice(working);
    expect(since.some(call => call.method === "POST" && call.path === `/boxes/${old.id}/resume`)).toBe(true);
    expect(since.some(call => call.path.startsWith(`/boxes/${old.id}/commands`))).toBe(true);
    expect(since.some(call => call.path.startsWith(`/boxes/${current.id}/`) && call.method !== "GET")).toBe(false);
    expect(rows).toHaveLength(2);
  }, 240_000);

  it("is taken back through a relay from before the set-aside route, which counts every computer as before", async () => {
    oldRelay = true;
    const bot = (await apiOk("GET", "/api/bots?messages=0")).bots.find((candidate: any) => candidate.name === "Sweeper");
    const [mine, setAside] = [rows[0]!, rows[1]!];
    const name = mine.name!;
    expect(await apiOk("POST", `/api/computers/boxes/${setAside.id}/take-back`, { confirmName: setAside.name })).toEqual({ ok: true, previous: mine.id });
    expect(setAside.name).toBe(name);
    expect(mine.name).toMatch(/-set-aside-\d{4}-\d{2}-\d{2}-\d{6}$/);
    expect(mine.state).toBe("archived");
    expect((await listed()).find(instance => instance.boxId === mine.id)).toMatchObject({ asideFor: { botId: bot.id } });
    expect(output).toMatch(/the relay did not set it aside \(403 not_available\); it holds its place as before/);
  }, 120_000);

  it("leaves both set aside and listed, nothing deleted, when the server stops between the two renames; Use again then only renames", async () => {
    oldRelay = false;
    const bot = (await apiOk("GET", "/api/bots?messages=0")).bots.find((candidate: any) => candidate.name === "Sweeper");
    const target = rows.find(row => row.name?.includes("-set-aside-"))!, mine = rows.find(row => row !== target)!;
    const name = mine.name!;
    holdRename = name;
    const swapping = api("POST", `/api/computers/boxes/${target.id}/take-back`, { confirmName: target.name }).catch(() => null);
    await until(() => heldRename, Boolean);
    // The bot's computer was stopped, renamed and set aside; the one taken back not yet renamed. The server dies here.
    expect(mine.name).toMatch(/-set-aside-\d{4}-\d{2}-\d{2}-\d{6}$/);
    await waitForExit(child!, { signal: "SIGKILL" });
    child = null;
    heldRename?.destroy();
    heldRename = null;
    holdRename = null;
    await swapping;
    await launch();
    const listedNow = await listed();
    expect(listedNow.find(instance => instance.boxId === mine.id)).toMatchObject({ asideFor: { botId: bot.id }, asideUntil: expect.any(Number) });
    expect(listedNow.find(instance => instance.boxId === target.id)).toMatchObject({ asideFor: { botId: bot.id }, asideUntil: expect.any(Number) });
    expect(listedNow.some(instance => instance.ownerBotId === bot.id)).toBe(false);
    expect(await apiOk("POST", `/api/computers/boxes/${target.id}/take-back`, { confirmName: target.name })).toEqual({ ok: true, previous: null });
    expect(target.name).toBe(name);
    expect(calls.filter(call => call.method === "DELETE" && !call.path.endsWith("/set-aside"))).toEqual([]);
  }, 120_000);
});
