import "../testing/scrub-ambient-omb-env.ts";

import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import type { HeadlessIo } from "./output.ts";
import { runHeadless } from "./main.ts";

const dir = mkdtempSync(join(tmpdir(), "omb-platform-cli-"));
let server: Server;
let origin: string;
type Bot = { id: string; enabled: boolean; canTakeCalls: boolean; instanceId: string };
let bots: Map<string, Bot>;
let calls: string[];
/** What the platform route answers instead of issuing keys. */
let refuse: { status: number; body: Record<string, unknown> } | null;
let engineReady: boolean;
const KEYS = { key: "omp_backend-test", workerKey: "omw_worker-test", monitorKey: "ommon_monitor-test" };

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push(`${req.method} ${req.url}${body ? " " + JSON.stringify(body) : ""}`);
    const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (req.method === "POST" && req.url === "/api/bots") {
      if (bots.has(body.id)) return send(409, { error: "a bot with this id already exists" });
      const instanceId = body.settings.modelSelection?.instanceId ?? "claude";
      bots.set(body.id, { id: body.id, enabled: false, canTakeCalls: instanceId !== "grokBuild", instanceId });
      return send(201, { bot: { id: body.id, name: body.settings.name } });
    }
    if (req.method === "GET" && req.url === "/api/bots?messages=0") {
      return send(200, { bots: [...bots.values()].map((bot) => ({ id: bot.id, modelSelection: { instanceId: bot.instanceId, model: "m" } })) });
    }
    if (req.method === "GET" && req.url === "/api/instances") {
      return send(200, { instances: [{ instanceId: "claude", snapshot: engineReady ? { state: "available", authenticated: true } : { state: "unavailable", reason: "`claude` isn't installed" } }] });
    }
    const match = /^\/api\/bots\/([\w-]+)(\/bot-api(\/platform)?)?$/.exec(req.url ?? "");
    const bot = match ? bots.get(match[1]!) : undefined;
    if (!match || !bot) return send(404, { error: "no such bot" });
    if (req.method === "DELETE" && !match[2]) { bots.delete(bot.id); return send(200, { ok: true }); }
    if (match[3]) {
      if (refuse) return send(refuse.status, refuse.body);
      if (body.action === "disable") return send(200, { ok: true });
      return send(200, { id: "inst-1", tenant: body.tenant, ...KEYS, endpoint: `https://maus.example.test/hooks/platform/v1/${bot.id}` });
    }
    if (req.method === "GET") return send(200, { enabled: bot.enabled, canTakeCalls: bot.canTakeCalls, included: true, actsAsOwner: false });
    bot.enabled = body.enabled === true;
    return send(200, { enabled: bot.enabled });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  bots = new Map();
  calls = [];
  refuse = null;
  engineReady = true;
});
afterAll(async () => {
  await new Promise((done) => server.close(done));
  await removeTempDir(dir);
});

const run = async (argv: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
  const code = await runHeadless([...argv, "--url", origin], { io, env: {} });
  return { code, out, err, all: [...out, ...err].join("\n") };
};
const keysFile = (name: string) => join(mkdtempSync(join(dir, "keys-")), name);

describe("platform", () => {
  it("provisions a locked-down bot for a tenant and writes its keys to a private file, never to the output", async () => {
    const file = keysFile("north.json");
    const made = await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--model", "claude/claude-sonnet-5-5", "--out", file, "--json"]);
    expect(made.code, made.all).toBe(0);
    const keys = JSON.parse(readFileSync(file, "utf8"));
    expect(keys).toEqual({ botId: "north-sales", id: "inst-1", tenant: "north", endpoint: "https://maus.example.test/hooks/platform/v1/north-sales", ...KEYS });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const key of Object.values(KEYS)) expect(made.all).not.toContain(key);
    expect(JSON.parse(made.out[0]!)).toMatchObject({ ok: true, botId: "north-sales", tenant: "north", installation: "inst-1", keys: file });
    const created = JSON.parse(calls.find((call) => call.startsWith("POST /api/bots "))!.slice("POST /api/bots ".length));
    expect(created).toEqual({ id: "north-sales", visibility: "admins", useDefaults: false, settings: {
      name: "Piper", modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5" }, computer: "off", browser: false, approvalMode: "ask", composio: false, mcpServers: [] } });
    expect(bots.get("north-sales")?.enabled).toBe(true);
  });

  it("removes the bot it made, and leaves the Bot API as it was, when the installation is refused", async () => {
    refuse = { status: 403, body: { error: "admin_origin_required" } };
    const file = keysFile("north.json");
    const made = await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", file]);
    expect(made.code, made.all).toBe(5);
    expect(made.all).toContain("only on its own machine or on its private admin origin");
    expect(bots.size).toBe(0);
    expect(calls).toContain('POST /api/bots/north-sales/bot-api {"enabled":false}');
    expect(existsSync(file)).toBe(false);
    refuse = null;
    expect((await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", file])).code).toBe(0);

    bots.get("north-sales")!.enabled = true;
    refuse = { status: 409, body: { error: "tenant_mismatch" } };
    calls = [];
    const again = await run(["platform", "install", "north-sales", "--tenant", "south", "--out", keysFile("south.json")]);
    expect(again.code).toBe(6);
    expect(again.all).toContain("the server refused: tenant_mismatch");
    expect(calls.filter((call) => call.includes('"enabled"'))).toEqual([]);
  });

  it("says plainly when the bot's AI cannot take platform calls, before anything is turned on, and removes the bot", async () => {
    const made = await run(["platform", "provision", "grok-sales", "--tenant", "north", "--name", "Gina", "--model", "grokBuild/grok-build", "--out", keysFile("k.json")]);
    expect(made.code).toBe(5);
    expect(made.all).toContain("grok-sales's AI can't take platform calls");
    expect(made.all).toContain("Claude, Codex or an API-key AI");
    expect(bots.size).toBe(0);
    expect(calls.some((call) => call.includes('"enabled":true'))).toBe(false);
  });

  it("warns when the bot's engine is not set up, since its calls fail until it is", async () => {
    engineReady = false;
    const made = await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", keysFile("k.json")]);
    expect(made.code).toBe(0);
    expect(made.all).toContain("warning: north-sales runs on claude, which is not ready here (`claude` isn't installed)");
  });

  it("refuses to overwrite a keys file or to show keys on a terminal, before changing anything", async () => {
    const file = keysFile("taken.json");
    writeFileSync(file, "kept\n");
    const made = await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", file]);
    expect(made.code).toBe(2);
    expect(readFileSync(file, "utf8")).toBe("kept\n");
    expect(calls).toEqual([]);
    expect((await run(["platform", "rotate", "north-sales", "--tenant", "north", "--out", "/dev/tty"])).code).toBe(2);
    expect((await run(["platform", "rotate", "north-sales", "--out", keysFile("k.json")])).all).toContain("--tenant is required");
    expect((await run(["platform", "rotate", "x", "--tenant", "north", "--out", keysFile("k.json")])).all).toContain("give the bot's id");
  });

  it("rotates and recovers into a new file, and disables without keys", async () => {
    bots.set("north-sales", { id: "north-sales", enabled: true, canTakeCalls: true, instanceId: "claude" });
    for (const action of ["rotate", "recover"]) {
      const file = keysFile(`${action}.json`);
      const done = await run(["platform", action, "north-sales", "--tenant", "north", "--out", file]);
      expect(done.code, done.all).toBe(0);
      expect(JSON.parse(readFileSync(file, "utf8")).key).toBe(KEYS.key);
      expect(calls.at(-1)).toBe(`POST /api/bots/north-sales/bot-api/platform {"action":"${action}","tenant":"north"}`);
    }
    const off = await run(["platform", "disable", "north-sales", "--tenant", "north"]);
    expect(off.code).toBe(0);
    expect(off.all).toContain("Turned off north-sales's installation for tenant north");
  });
});
