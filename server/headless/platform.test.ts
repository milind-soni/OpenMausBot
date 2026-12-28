import "../testing/scrub-ambient-omb-env.ts";

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import type { HeadlessIo } from "./output.ts";
import { runHeadless } from "./main.ts";
import type { TryResult } from "./platform-try.ts";

const CLI = fileURLToPath(new URL("../openmausbot.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "omb-platform-cli-"));
let server: Server;
let origin: string;
type Bot = { id: string; enabled: boolean; canTakeCalls: boolean; instanceId: string; model?: string; tenant?: string };
let bots: Map<string, Bot>;
let calls: string[];
/** What the platform route answers instead of issuing keys. */
let refuse: { status: number; body: Record<string, unknown> } | null;
let engineReady: boolean;
/** The Grok engine's state here; null when this server does not have it. */
let grok: Record<string, unknown> | null;
/** The engine a bot made without --model gets. */
let fallback: string;
/** Engines beside these, as /api/instances lists them. */
let others: Array<Record<string, unknown>>;
/** The Bot API cannot be switched off (a tenant installation holds it). */
let stuckOn: boolean;
/** How the test message goes, and who it was sent to. */
let tried: TryResult | Error;
let tries: Array<{ endpoint: string; key: string; serverUrl: string }>;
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
      const instanceId = body.settings.modelSelection?.instanceId ?? fallback;
      bots.set(body.id, { id: body.id, enabled: false, canTakeCalls: !["grokBuild", "opencodeGo", ""].includes(instanceId), instanceId, model: body.settings.modelSelection?.model });
      return send(201, { bot: { id: body.id, name: body.settings.name } });
    }
    if (req.method === "GET" && req.url === "/api/bots?messages=0") {
      return send(200, { bots: [...bots.values()].map((bot) => ({ id: bot.id, modelSelection: { instanceId: bot.instanceId, model: bot.model ?? "claude-sonnet-5-5" } })) });
    }
    if (req.method === "GET" && req.url === "/api/instances") {
      return send(200, { instances: [{ instanceId: "claude", models: { default: "claude-sonnet-5-5", options: [{ id: "claude-sonnet-5-5" }, { id: "claude-haiku-5" }] }, snapshot: engineReady ? { state: "available", authenticated: true } : { state: "unavailable", reason: "`claude` isn't installed" } },
        ...(grok ? [{ instanceId: "grokBuild", snapshot: grok }] : []), ...others] });
    }
    const match = /^\/api\/bots\/([\w-]+)(\/bot-api(\/platform)?)?$/.exec(req.url ?? "");
    const bot = match ? bots.get(match[1]!) : undefined;
    if (!match || !bot) return send(404, { error: "no such bot" });
    if (req.method === "DELETE" && !match[2]) { bots.delete(bot.id); return send(200, { ok: true }); }
    if (match[3]) {
      if (refuse) return send(refuse.status, refuse.body);
      if (body.action === "disable") { delete bot.tenant; return send(200, { ok: true }); }
      bot.tenant = body.tenant;
      return send(200, { id: "inst-1", tenant: body.tenant, ...KEYS, endpoint: `https://maus.example.test/hooks/platform/v1/${bot.id}` });
    }
    if (req.method === "GET") return send(200, { enabled: bot.enabled, canTakeCalls: bot.canTakeCalls, included: true, actsAsOwner: false, tenantBound: !!bot.tenant });
    if (body.enabled === false && (stuckOn || bot.tenant)) return send(409, { error: "tenant_bound" });
    const switched = body.enabled === true && !bot.enabled;
    bot.enabled = body.enabled === true;
    // Switching it on issues a key; asking for on when it already is keeps the key, as the server does.
    return send(200, { enabled: bot.enabled, ...(switched ? { key: "omb_bot-api-test" } : {}) });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  bots = new Map();
  calls = [];
  refuse = null;
  engineReady = true;
  grok = null;
  fallback = "claude";
  others = [];
  stuckOn = false;
  tried = { status: "completed", via: "public", reply: "Hello." };
  tries = [];
});
afterAll(async () => {
  await new Promise((done) => server.close(done));
  await removeTempDir(dir);
});

const run = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
  const code = await runHeadless([...argv, "--url", origin], { io, env, tryBot: async (issued, serverUrl) => {
    tries.push({ endpoint: issued.endpoint, key: issued.key, serverUrl });
    if (tried instanceof Error) throw tried;
    return tried;
  } });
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
    expect(again.all).toContain("error: this bot is installed for another tenant");
    expect(calls.filter((call) => call.includes('"enabled"'))).toEqual([]);
  });

  it("says plainly when the bot's AI cannot take platform calls, before anything is turned on, and removes the bot", async () => {
    const made = await run(["platform", "provision", "grok-sales", "--tenant", "north", "--name", "Gina", "--model", "grokBuild/grok-build", "--out", keysFile("k.json")]);
    expect(made.code).toBe(5);
    expect(made.all).toContain("grok-sales cannot be installed: its engine, grokBuild, is not ready here (it is not set up on this server)");
    expect(made.all).toContain("hint: pass --model INSTANCE/MODEL with an engine that can: Claude, Codex or an API-key AI");
    expect(made.all).not.toContain("set-model");
    expect(bots.size).toBe(0);
    expect(calls.some((call) => call.includes('"enabled":true'))).toBe(false);
  });

  it("never gives a missing sign-in or install as the reason for an engine that can't take platform calls anyway", async () => {
    for (const state of [{ state: "available", authenticated: false }, { state: "unavailable", reason: "`grok` isn't installed" }, { state: "available", authenticated: true }]) {
      grok = state;
      const made = await run(["platform", "provision", "grok-sales", "--tenant", "north", "--name", "Gina", "--model", "grokBuild/grok-build", "--out", keysFile("k.json")]);
      expect(made.code).toBe(5);
      expect(made.all).toContain("grok-sales cannot be installed: its engine, grokBuild, can't take platform calls");
      expect(made.all).not.toMatch(/not signed in|isn't installed|not ready/);
    }
  });

  it("names the models that would work when the server's default AI can't take platform calls, or how to add an AI", async () => {
    const provision = () => run(["platform", "provision", "studio-help", "--tenant", "studio", "--name", "Studio help", "--out", keysFile("k.json")]);
    const engine = (instanceId: string, guestTurns: boolean, snapshot: Record<string, unknown>) =>
      ({ instanceId, capabilities: { guestTurns }, models: { default: "m-1", options: [{ id: "m-1" }] }, snapshot: { state: "available", ...snapshot } });
    fallback = "opencodeGo";
    others = [engine("opencodeGo", false, {}), engine("codex", true, { state: "unavailable" }), engine("claudeApi", true, { authenticated: false }), engine("groq", true, { unverified: true })];
    const none = await provision();
    expect(none.code).toBe(5);
    expect(none.all).toContain("error: studio-help cannot be installed: no --model was given, and this server's default AI, opencodeGo, can't take platform calls");
    expect(none.all).toContain("hint: no AI on this server can take them yet. Add an API key with openmausbot engine set openai (openmausbot help engine set shows how), or sign in to Claude or Codex here, then run this command again");
    fallback = "";
    expect((await provision()).all).toContain("no --model was given, and this server has no AI ready");

    fallback = "opencodeGo";
    others = [...others, engine("openai", true, { authenticated: true }), engine("xaiApi", true, {})];
    expect((await provision()).all).toContain("hint: run it again with an AI that can and is ready here: --model openai/m-1 or --model xaiApi/m-1");
    expect(bots.size).toBe(0);
    bots.set("studio-help", { id: "studio-help", enabled: false, canTakeCalls: false, instanceId: "opencodeGo" });
    const install = await run(["platform", "install", "studio-help", "--tenant", "studio", "--out", keysFile("k.json")]);
    expect(install.all).toContain("studio-help cannot be installed: its engine, opencodeGo, can't take platform calls");
    expect(install.all).toContain("hint: give it an AI that can and is ready here: openmausbot set-model studio-help --model openai/m-1 or xaiApi/m-1");
  });

  it("warns when the bot's engine is not set up, since its calls fail until it is", async () => {
    engineReady = false;
    tried = { status: "failed", failure: "engine_missing", via: "public" };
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
    bots.set("north-sales", { id: "north-sales", enabled: true, canTakeCalls: true, instanceId: "claude", tenant: "north" });
    for (const action of ["rotate", "recover"]) {
      const file = keysFile(`${action}.json`);
      const done = await run(["platform", action, "north-sales", "--tenant", "north", "--out", file]);
      expect(done.code, done.all).toBe(0);
      expect(JSON.parse(readFileSync(file, "utf8")).key).toBe(KEYS.key);
      expect(calls.at(-1)).toBe(`POST /api/bots/north-sales/bot-api/platform {"action":"${action}","tenant":"north"}`);
    }
    const off = await run(["platform", "disable", "north-sales", "--tenant", "north"]);
    expect(off.code, off.all).toBe(0);
    expect(off.all).toContain("Turned off north-sales's installation for tenant north");
    expect(off.all).toContain("north-sales's Bot API is off too.");
    expect(bots.get("north-sales")).toMatchObject({ enabled: false });
    const again = await run(["platform", "disable", "north-sales", "--tenant", "north"]);
    expect(again.code).toBe(7);
    expect(again.all).toContain("north-sales has no tenant installation to turn off");
    expect(again.all).not.toContain("Turned off");
  });
});

describe("platform provision's test message", () => {
  const provision = (...more: string[]) => run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", ...more]);

  it("sends one with the new key and prints the reply; --no-test sends none", async () => {
    const made = await provision("--out", keysFile("k.json"));
    expect(made.code).toBe(0);
    expect(tries).toEqual([{ endpoint: "https://maus.example.test/hooks/platform/v1/north-sales", key: KEYS.key, serverUrl: origin }]);
    expect(made.out).toContain('Test message: the bot replied "Hello."');
    expect(made.err).toEqual([expect.stringMatching(/^Sending the bot one test message\. /)]);
    bots.clear();
    const json = await provision("--out", keysFile("k.json"), "--json");
    expect(JSON.parse(json.out.join("\n")).test).toEqual({ status: "completed", via: "public", reply: "Hello." });
    expect(json.err).toEqual([]);
    bots.clear();
    const without = await provision("--out", keysFile("k.json"), "--no-test", "--json");
    expect(tries).toHaveLength(2);
    expect(JSON.parse(without.out.join("\n"))).not.toHaveProperty("test");
  });

  it("keeps the bot, its keys and exit code 0 when the test fails, whatever went wrong", async () => {
    for (const [result, words] of [
      [{ status: "failed", failure: "engine_auth", via: "public" }, "warning: the test message failed (engine_auth): the AI provider refused the key"],
      [new Error("boom"), "warning: no test message was sent, because https://maus.example.test did not answer from this server."],
    ] as const) {
      bots.clear();
      calls = [];
      tried = result as TryResult | Error;
      const file = keysFile("k.json");
      const made = await provision("--out", file);
      expect(made.code, made.all).toBe(0);
      expect(made.all).toContain(words);
      expect(JSON.parse(readFileSync(file, "utf8")).key).toBe(KEYS.key);
      expect(bots.get("north-sales")).toMatchObject({ enabled: true, tenant: "north" });
      expect(calls.some((call) => call.startsWith("DELETE") || call.includes('"enabled":false'))).toBe(false);
    }
  });

  it("with the keys on standard output, sends it only for a caller that keeps them as they arrive", async () => {
    // The installer's command of 0.1.217 and older loses the keys when it is stopped during the test.
    const old = await provision("--out", "-");
    expect(old.code).toBe(0);
    expect(tries).toEqual([]);
    expect(old.all).toContain("No test message was sent, because the keys went to standard output. On a server made by the installer, run its install command again");
    bots.clear();
    expect(JSON.parse((await provision("--out", "-", "--json")).err.join("\n")).test).toEqual({ status: "skipped" });
    bots.clear();
    const kept = await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", "-"], { OMB_KEYS_KEPT: "1" });
    expect(tries.length).toBe(1);
    expect(kept.err[0]).toBe("Sending the bot one test message. This can take a minute; if you stop it, the keys are still saved.");
    bots.clear();
    const file = keysFile("k.json");
    expect((await provision("--out", file)).err[0]).toBe(`Sending the bot one test message. This can take a minute; the keys are already saved in ${file}.`);
  });

  it("names the command as it is typed on this machine, when the installer's command says how", async () => {
    tried = { status: "failed", failure: "engine_auth", via: "public" };
    const env = { OMB_HOST_COMMAND: "sudo /opt/openmausbot/openmausbot" };
    const args = ["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out"];
    const failed = await run([...args, keysFile("k.json")], env);
    expect(failed.all).toContain("a working key: sudo /opt/openmausbot/openmausbot help engine set (add");
    expect((await run([...args, keysFile("k.json")], env)).all).toContain("with: sudo /opt/openmausbot/openmausbot platform install north-sales");
  });

  it("says to use the Claude engine that works, when the server's Claude key is only for that one", async () => {
    engineReady = false;
    tried = { status: "failed", failure: "engine_auth", via: "public" };
    others = [{ instanceId: "claudeApi", access: "api", capabilities: { guestTurns: true }, models: { default: "c-2", options: [{ id: "c-2" }] }, snapshot: { state: "available" } }];
    const made = await provision("--out", keysFile("k.json"));
    expect(made.all).toContain("the test message failed (engine_auth): claude has no sign-in that works, but this server's Claude key works for another engine. Use that: openmausbot set-model north-sales --model claudeApi/c-2");
  });

  it.skipIf(process.platform === "win32")("names the command that issues new keys when standard output is gone", async () => {
    const child = spawn(process.execPath, ["--experimental-strip-types", CLI, "platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", "-", "--url", origin],
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, OMB_KEYS_KEPT: "1" } });
    child.stdout.destroy();
    let said = "";
    child.stderr.on("data", (chunk) => { said += chunk; });
    const ended = await new Promise((done) => child.on("close", done));
    expect(said).toContain("error: the new keys for north-sales could not be written to standard output (EPIPE), so they are lost");
    expect(said).toContain("hint: issue new ones with: openmausbot platform rotate north-sales --tenant north --out FILE");
    expect(ended).toBe(1);
  }, 60_000);

  it("says a reply came instead of repeating that the engine is not ready", async () => {
    engineReady = false;
    const made = await provision("--out", keysFile("k.json"));
    expect(made.all).toContain("the bot replied");
    expect(made.all).not.toContain("not ready here");
  });
});

describe("platform provision --model", () => {
  const provision = (model: string, ...more: string[]) => run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--model", model, "--out", keysFile("k.json"), ...more]);

  it("warns, and still makes the bot, when the server's list does not have the model", async () => {
    const made = await provision("claude/claude-sonet-5-5", "--no-test");
    expect(made.code).toBe(0);
    expect(made.all).toContain("warning: claude-sonet-5-5 is not in this server's list of claude models. Did you mean claude-sonnet-5-5? If the name is wrong, the bot can't answer: openmausbot models claude");
    expect(bots.has("north-sales")).toBe(true);
    bots.clear();
    expect(JSON.parse((await provision("claude/zzz", "--no-test", "--json")).out.join("\n")).warnings).toEqual(["zzz is not in this server's list of claude models. If the name is wrong, the bot can't answer: openmausbot models claude"]);
  });

  it("says nothing for a listed model, or once the bot has replied", async () => {
    expect((await provision("claude/claude-haiku-5", "--no-test")).all).not.toContain("not in this server's list");
    bots.clear();
    expect((await provision("claude/brand-new")).all).not.toContain("not in this server's list");
  });
});

describe("platform keys and refusals", () => {
  it("opens the keys file before asking the server, so a file that cannot be written changes nothing", async () => {
    bots.set("north-sales", { id: "north-sales", enabled: true, canTakeCalls: true, instanceId: "claude", tenant: "north" });
    const folder = mkdtempSync(join(dir, "folder-"));
    const link = join(folder, "link.json");
    symlinkSync(join(folder, "elsewhere.json"), link);
    for (const [out, words] of [[join(dir, "no", "such", "k.json"), "is not a folder that exists"], [folder, "is a folder"], [link, "is a link"]] as const) {
      calls = [];
      const made = await run(["platform", "rotate", "north-sales", "--tenant", "north", "--out", out, "--force"]);
      expect(made.code, made.all).toBe(2);
      expect(made.all).toContain(words);
      expect(calls).toEqual([]);
    }
    expect(readdirSync(folder)).toEqual(["link.json"]);
  });

  it("leaves no file when the server refuses, and replaces an older keys file only once new keys are in hand", async () => {
    bots.set("north-sales", { id: "north-sales", enabled: true, canTakeCalls: true, instanceId: "claude", tenant: "north" });
    const folder = mkdtempSync(join(dir, "keys-"));
    const file = join(folder, "north.json");
    writeFileSync(file, "the old keys\n", { mode: 0o644 });
    refuse = { status: 409, body: { error: "recovery_required" } };
    const held = await run(["platform", "rotate", "north-sales", "--tenant", "north", "--out", file, "--force"]);
    expect(held.code).toBe(6);
    expect(held.all).toContain("this installation is on hold after a restore: use platform recover");
    expect(held.all).not.toContain("docs/platform.md");
    expect(readFileSync(file, "utf8")).toBe("the old keys\n");
    expect(readdirSync(folder)).toEqual(["north.json"]);
    refuse = null;
    expect((await run(["platform", "rotate", "north-sales", "--tenant", "north", "--out", file, "--force"])).code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).key).toBe(KEYS.key);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder)).toEqual(["north.json"]);
  });

  it("says what a tenant refusal means, as the SDK does", async () => {
    refuse = { status: 403, body: { error: "tenant_licence_required", limit: 1, used: 1 } };
    const free = await run(["platform", "provision", "south-sales", "--tenant", "south", "--name", "Sam", "--out", keysFile("s.json")]);
    expect(free.code).toBe(5);
    expect(free.all).toContain("error: this server allows one tenant without an SDK licence, and it has one");
    expect(free.all).toContain("hint: for more, get the MausBot SDK plan (https://mausbot.com/enterprise). If you have it, its licence is missing or out of date here: https://docs.openmausbot.com/docs/self-hosting/sdk-setup");
    expect(bots.size).toBe(0);
    refuse = { status: 403, body: { error: "tenant_licence_required", limit: 1, used: 5 } };
    const lapsed = await run(["platform", "provision", "south-sales", "--tenant", "south", "--name", "Sam", "--out", keysFile("s.json")]);
    expect(lapsed.all).toContain("error: this server allows one tenant without an SDK licence, and it has 5");
    refuse = { status: 403, body: { error: "tenant_limit", limit: 25, used: 25 } };
    const full = await run(["platform", "provision", "south-sales", "--tenant", "south", "--name", "Sam", "--out", keysFile("s.json")]);
    expect(full.all).toContain("error: this server's licence allows 25 tenants, and 25 already have installations");
    expect(full.all).toContain("hint: remove a tenant's installations, or ask us for a licence that allows more: https://mausbot.com/enterprise");
  });

  it("never deletes a bot whose Bot API could not be switched off again, and says it is left", async () => {
    refuse = { status: 409, body: { error: "tenant_mismatch" } };
    stuckOn = true;
    const made = await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", keysFile("k.json")]);
    expect(made.code).toBe(6);
    expect(made.all).toContain("this bot is installed for another tenant; the bot north-sales it made is still on the server");
    expect(made.all).toContain("hint: remove it when its Bot API is off: openmausbot bots delete north-sales --yes");
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
    expect(bots.has("north-sales")).toBe(true);
  });

  it("does not switch off a Bot API it did not switch on, and gives a taken id its own words", async () => {
    bots.set("north-sales", { id: "north-sales", enabled: false, canTakeCalls: true, instanceId: "claude" });
    const taken = await run(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper", "--out", keysFile("k.json")]);
    expect(taken.code).toBe(6);
    expect(taken.all).toContain("a bot with the id north-sales already exists here");
    expect(taken.all).toContain("hint: choose another id, or install that bot with: openmausbot platform install north-sales --tenant north --out FILE");
    expect(taken.all).not.toContain("stop it first");
  });

  it("with the keys on standard output, puts --json on standard error and --quiet drops the words", async () => {
    bots.set("north-sales", { id: "north-sales", enabled: true, canTakeCalls: true, instanceId: "claude", tenant: "north" });
    const json = await run(["platform", "rotate", "north-sales", "--tenant", "north", "--out", "-", "--json"]);
    expect(json.code, json.all).toBe(0);
    expect(json.out).toEqual([]);
    expect(JSON.parse(json.err.join("\n"))).toMatchObject({ ok: true, keys: "stdout" });
    // It cannot know where its standard output ends up, so it does not say.
    const words = await run(["platform", "rotate", "north-sales", "--tenant", "north", "--out", "-"]);
    expect(tries).toEqual([]);
    expect(words.out).toEqual([]);
    expect(words.err).toEqual(["New keys for north-sales, tenant north: the old ones no longer work.",
      "Installation inst-1 at https://maus.example.test/hooks/platform/v1/north-sales"]);
    const quiet = await run(["platform", "rotate", "north-sales", "--tenant", "north", "--out", "-", "--quiet"]);
    expect(quiet.code).toBe(0);
    expect(quiet.err).toEqual([]);
  });
});
