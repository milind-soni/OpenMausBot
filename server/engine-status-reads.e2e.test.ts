// Real server, fake Claude CLI that logs each status probe: an engine's CLI is probed once per answer, not once per reader.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { runControlOmb, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CLI = join(ROOT, "server/testing/fake-claude-cli.ts");

const homes: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGTERM" });
  for (const home of homes.splice(0)) await removeTempDir(home);
});

function freshHome(extra: Record<string, unknown> = {}): string {
  const home = mkdtempSync(join(tmpdir(), "omb-engine-status-"));
  homes.push(home);
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    instances: { claude: { driver: "claudeAgent", displayName: "Verification fixture", config: { cli: FAKE_CLI } }, ...extra },
  }));
  return home;
}

async function boot(home: string, knobs: Record<string, string> = {}) {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
    cwd: ROOT,
    env: verificationServerEnvironment({ ...process.env, ...knobs }, home, port),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  const capture = (chunk: Buffer) => { output += chunk; };
  child.stdout!.on("data", capture);
  child.stderr!.on("data", capture);
  await expect.poll(async () => {
    if (child.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
    try { return (await fetch(base + "/api/health")).ok; } catch { return false; }
  }, { timeout: 20_000, interval: 50 }).toBe(true);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method, headers: { origin: base, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status, `${method} ${path}`).toBe(200);
    return response.json() as Promise<any>;
  };
  const stop = () => waitForExit(child, { signal: "SIGTERM" });
  return { call, control: (...args: string[]) => runControlOmb([...args, "--url", base]) as Promise<any>, stop, output: () => output };
}

const probeCount = (log: string, probe: "version" | "help" | "auth") =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith(`${probe} `)).length : 0;
/** For a count that is off: each probe in order (a re-read repeats version and auth; a reloaded engine repeats help too),
 * and the server's own log. */
const probeEvidence = (log: string, output: string) => `probes:\n${existsSync(log) ? readFileSync(log, "utf8") : "(none)"}\nserver:\n${output.slice(-6_000)}`;
const claudeStatus = (body: { instances: Array<{ instanceId: string; snapshot: Record<string, unknown> }> }) =>
  body.instances.find((instance) => instance.instanceId === "claude")!.snapshot;

it.each(["slow", "empty-once"])("detects a %s CLI across concurrent status reads and continues a saved chat", async (mode) => {
  const home = freshHome();
  const probes = join(home, "probes.log");
  const server = await boot(home, {
    FAKE_CLAUDE_PROBE_LOG: probes,
    ...(mode === "slow" ? { FAKE_CLAUDE_VERSION_DELAY_MS: "9000" } : { FAKE_CLAUDE_EMPTY_VERSION_ONCE: join(home, "empty-version-returned") }),
  });
  const lists = await Promise.all([server.call("GET", "/api/instances"), server.call("GET", "/api/instances"), server.call("GET", "/api/instances")]);
  for (const list of lists) expect(claudeStatus(list)).toMatchObject({ state: "available", authenticated: true, version: expect.stringContaining("Claude Code") });
  expect(probeCount(probes, "version"), probeEvidence(probes, server.output())).toBe(mode === "slow" ? 1 : 2);
  const { bot } = await server.control("new-bot", "--name", "Detection fixture");
  const read = async () => (await server.call("GET", "/api/bots?messages=0")).bots.find((item: { id: string }) => item.id === bot.id);
  const selection = (await read()).modelSelection;
  const replies = (messages: Array<{ role: string; kind: string }>) => messages.filter((message) => message.role === "bot" && message.kind === "text");
  const initial = await server.control("messages", "--bot", bot.id);
  const turns = [];
  for (const text of ["First fixture turn", "Continue with the saved model"]) {
    await server.control("send", "--bot", bot.id, "--text", text);
    const settled = await server.control("wait", "--bot", bot.id, "--timeout", "30");
    turns.push({ text, settled });
    expect(settled).toMatchObject({ status: "settled" });
  }
  const transcript = await server.control("messages", "--bot", bot.id);
  expect(replies(transcript.messages)).toHaveLength(replies(initial.messages).length + 2);
  expect((await read()).modelSelection).toEqual(selection);
}, 90_000);

it("probes the engine's CLI once on a later start while the model lists arrive and the engine list is read", async () => {
  const home = freshHome();
  await (await boot(home)).stop();

  const probes = join(home, "probes.log");
  const release = join(home, "release-auth");
  const server = await boot(home, { FAKE_CLAUDE_PROBE_LOG: probes, FAKE_CLAUDE_HOLD_AUTH: release });
  await expect.poll(() => probeCount(probes, "auth"), { timeout: 10_000 }).toBe(1);
  // Like the page: its first engine list, and one more on each model list's config frame.
  const lists = [server.call("GET", "/api/instances"), server.call("GET", "/api/instances"), server.call("GET", "/api/instances")];
  // Every startup model list has answered by now, each asking for the new-bot default again.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect({ version: probeCount(probes, "version"), help: probeCount(probes, "help"), auth: probeCount(probes, "auth") })
    .toEqual({ version: 1, help: 1, auth: 1 });
  writeFileSync(release, "");

  for (const list of await Promise.all(lists)) expect(claudeStatus(list)).toMatchObject({ state: "available", authenticated: true });
  expect(claudeStatus(await server.call("GET", "/api/instances"))).toMatchObject({ state: "available", authenticated: true });
  expect(probeCount(probes, "auth")).toBe(1);
}, 60_000);

it("probes again after a sign-out, a model refresh, a saved key and a Claude update, and reuses the last read otherwise", async () => {
  const home = freshHome();
  const signIn = () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "fake-auth.json"), JSON.stringify({ email: "fixture@example.test" }));
  };
  signIn();
  const probes = join(home, "probes.log");
  const server = await boot(home, { FAKE_CLAUDE_AUTH: "file", FAKE_CLAUDE_PROBE_LOG: probes });
  const engines = () => server.call("GET", "/api/instances");
  // Each step reads the engines first: the read is reused, so the probe after it is the step's own.
  const reused = async () => {
    const before = probeCount(probes, "auth");
    const status = claudeStatus(await engines());
    expect(probeCount(probes, "auth")).toBe(before);
    return { status, before };
  };

  expect(claudeStatus(await engines())).toMatchObject({ authenticated: true, account: { email: "fixture@example.test" } });
  let step = await reused();

  // The sign-out confirms itself with its own `auth status`; the engine list it answers with is read after it.
  const signedOut = await server.call("POST", "/api/instances/claude/auth/sign-out", {});
  expect(claudeStatus(signedOut)).toMatchObject({ authenticated: false });
  expect(probeCount(probes, "auth")).toBeGreaterThan(step.before);

  // Signed in again in a terminal: Settings' Check reads it at once.
  step = await reused();
  expect(step.status).toMatchObject({ authenticated: false });
  signIn();
  expect(claudeStatus(await server.call("POST", "/api/instances/claude/refresh-models", {}))).toMatchObject({ authenticated: true });
  expect(probeCount(probes, "auth")).toBe(step.before + 1);

  step = await reused();
  await server.call("PUT", "/api/config", { opencodeGo: { apiKey: "fixture-opencode-key" } });
  await engines();
  expect(probeCount(probes, "auth")).toBe(step.before + 1);

  step = await reused();
  expect(await server.call("POST", "/api/instances/claude/claude-update", {})).toMatchObject({ ok: true });
  await engines();
  expect(probeCount(probes, "auth")).toBe(step.before + 1);
}, 60_000);

it("shows a stored Claude login the chat refused as signed out, and Sign in replaces it instead of keeping it", async () => {
  const home = freshHome();
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "fake-auth.json"), JSON.stringify({ email: "stale@example.test" }));
  // `auth status` still reports this login, but every turn is refused: an expired session that could not refresh.
  const refused = join(home, "refused");
  writeFileSync(refused, "");
  const server = await boot(home, { FAKE_CLAUDE_AUTH: "file", FAKE_CLAUDE_SIGNED_OUT_FILE: refused });
  expect(claudeStatus(await server.call("GET", "/api/instances"))).toMatchObject({ authenticated: true });
  const { bot } = await server.control("new-bot", "--name", "Stale login fixture");
  await server.control("send", "--bot", bot.id, "--text", "hello");
  await server.control("wait", "--bot", bot.id, "--timeout", "30");
  await expect.poll(async () => claudeStatus(await server.call("GET", "/api/instances")), { timeout: 10_000 })
    .toMatchObject({ authenticated: false, reason: expect.stringMatching(/sign in again/i) });

  const { auth } = await server.call("POST", "/api/instances/claude/auth/start", {});
  expect(auth, "a real sign-in, not the refused login confirmed again").toMatchObject({ phase: "waiting", authorizationUrl: expect.stringContaining("claude.ai") });
  rmSync(refused);
  await server.call("POST", "/api/instances/claude/auth/complete", { flowId: auth.flowId, code: "fresh-code" });
  expect(claudeStatus(await server.call("GET", "/api/instances"))).toMatchObject({ authenticated: true, account: { email: "fresh@example.com" } });
  await server.control("send", "--bot", bot.id, "--text", "hello again");
  expect(await server.control("wait", "--bot", bot.id, "--timeout", "30")).toMatchObject({ status: "settled" });
}, 90_000);

it("shows a refused Claude login as signed in once `claude auth login` outside the app replaces it, for the same address", async () => {
  const home = freshHome();
  const folder = join(home, ".claude"), refused = join(home, "refused");
  mkdirSync(folder, { recursive: true });
  const store = (accessToken: string) => writeFileSync(join(folder, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken } }));
  store("fixture-stale");
  writeFileSync(join(folder, "fake-auth.json"), JSON.stringify({ email: "same@example.test" }));
  writeFileSync(refused, "");
  const server = await boot(home, { FAKE_CLAUDE_AUTH: "file", FAKE_CLAUDE_SIGNED_OUT_FILE: refused });
  const status = async () => claudeStatus(await server.call("GET", "/api/instances?fresh=1"));
  expect(await status()).toMatchObject({ authenticated: true });
  const { bot } = await server.control("new-bot", "--name", "Outside login fixture");
  await server.control("send", "--bot", bot.id, "--text", "hello");
  await server.control("wait", "--bot", bot.id, "--timeout", "30");
  await expect.poll(status, { timeout: 10_000 }).toMatchObject({ authenticated: false });
  expect(await status(), "the refused login stays signed out").toMatchObject({ authenticated: false });

  rmSync(refused);
  store("fixture-fresh");
  expect(await status()).toMatchObject({ authenticated: true, account: { email: "same@example.test" } });
}, 90_000);

it("hides and shows a provider without reloading its engine, and a read after a global invalidation still probes each engine once", async () => {
  const home = freshHome({ claude2: { driver: "claudeAgent", displayName: "Second fixture", config: { cli: FAKE_CLI } } });
  const probes = join(home, "probes.log");
  const server = await boot(home, { FAKE_CLAUDE_PROBE_LOG: probes });
  const ids = (body: { instances: Array<{ instanceId: string }> }) => body.instances.map((instance) => instance.instanceId);
  const counts = () => ({ version: probeCount(probes, "version"), auth: probeCount(probes, "auth") });
  const patch = (hidden: boolean) => server.call("PATCH", "/api/instances/claude2", { hidden });

  expect(ids(await server.call("GET", "/api/instances"))).toEqual(expect.arrayContaining(["claude", "claude2"]));
  const warm = counts();

  expect(ids(await patch(true))).not.toContain("claude2");
  expect(counts()).toEqual(warm);
  expect(ids(await patch(false))).toContain("claude2");
  expect(counts()).toEqual(warm);

  expect(await server.call("POST", "/api/instances/claude/claude-update", {})).toMatchObject({ ok: true });
  const invalidated = counts();
  expect(ids(await patch(true))).not.toContain("claude2");
  expect(counts().auth).toBe(invalidated.auth + 2);
  await server.call("GET", "/api/instances");
  expect(counts().auth).toBe(invalidated.auth + 2);
}, 60_000);

it("removing a built-in API-key instance disposes its engine though the saved fleet adds it back", async () => {
  const server = await boot(freshHome());
  const ids = (body: { instances: Array<{ instanceId: string }> }) => body.instances.map((instance) => instance.instanceId);
  expect(ids(await server.call("GET", "/api/instances"))).toContain("claudeApi");
  expect(ids(await server.call("DELETE", "/api/instances/claudeApi"))).not.toContain("claudeApi");
}, 60_000);
