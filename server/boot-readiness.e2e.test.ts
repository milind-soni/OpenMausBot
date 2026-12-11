// Real server, fake Claude CLI with a slow `auth status` (each probe may take up to its 8 s timeout).
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { runControlOmb, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CLI = join(ROOT, "server/testing/fake-claude-cli.ts");
const LOCAL_ACTION = "/api/internal/local-turn-action";

const homes: string[] = [];
const children: ChildProcess[] = [];

// The isolated HOME is usually under /tmp, which the real executable policy rejects.
// Prefer test-controlled directories; never require or modify the account's login home.
function actionFixtureHome(): string {
  const uid = process.getuid?.();
  for (const root of [process.env.OMB_TEST_LOCAL_ACTION_FIXTURE_ROOT, homedir(), ROOT]) {
    if (!root) continue;
    try {
      const directory = realpathSync(root);
      for (let at = directory; ; at = dirname(at)) {
        const stat = lstatSync(at);
        if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022)) {
          throw new Error("Untrusted fixture ancestor");
        }
        if (at === "/") break;
      }
      const home = mkdtempSync(join(directory, ".omb-action-fixture-"));
      homes.push(home);
      return home;
    } catch {
      // Try the next fixture root.
    }
  }
  throw new Error("Local action fixture needs a trusted writable directory; set OMB_TEST_LOCAL_ACTION_FIXTURE_ROOT.");
}

afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGTERM" });
  for (const home of homes.splice(0)) await removeTempDir(home);
});

function freshHome(more: Record<string, unknown> = {}, config: Record<string, unknown> = {}): string {
  const home = mkdtempSync(join(tmpdir(), "omb-boot-readiness-"));
  homes.push(home);
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    instances: { claude: { driver: "claudeAgent", displayName: "Verification fixture", config: { cli: FAKE_CLI } }, ...more },
    ...config,
  }));
  return home;
}

async function boot(home: string, knobs: Record<string, string> = {}, bundle?: string) {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const args = bundle ? [join(bundle, "index.js")] : ["--experimental-strip-types", join(ROOT, "server/index.ts")];
  const child = spawn(process.execPath, args, {
    cwd: bundle ?? ROOT,
    env: verificationServerEnvironment({ ...process.env, ...knobs }, home, port),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  await expect.poll(async () => {
    if (child.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
    try { return (await fetch(base + "/api/health")).ok; } catch { return false; }
  }, { timeout: 20_000, interval: 50 }).toBe(true);
  const get = async (path: string) => {
    const response = await fetch(base + path, { headers: { origin: base } });
    expect(response.status).toBe(200);
    return response.json() as Promise<any>;
  };
  const control = (...args: string[]) => runControlOmb([...args, "--url", base]) as Promise<any>;
  const stop = () => waitForExit(child, { signal: "SIGTERM" });
  return { base, get, control, stop };
}

it.skipIf(process.platform !== "linux")("keeps the local action closed on default boot and rejects forwarded or uncredentialed calls after opt-in", async () => {
  const off = await boot(freshHome());
  const post = (base: string, headers: Record<string, string> = {}) => fetch(base + LOCAL_ACTION, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ payload: { marker: "readiness-fixture" } }),
  });
  const disabled = await post(off.base);
  expect(disabled.status).toBe(404);
  expect(await disabled.json()).toEqual({ error: "local_action_disabled" });
  await off.stop();

  const on = await boot(freshHome({}, { localTurnAction: { enabled: true, executable: "/usr/bin/true", botIds: ["fixture"] } }));
  const unauthenticated = await post(on.base);
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toEqual({ error: "unauthorized" });
  const pairing = await fetch(on.base + "/api/auth/pairing", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  expect(pairing.status).toBe(200);
  const { code } = await pairing.json() as { code: string };
  const paired = await fetch(on.base + "/api/auth/pair", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }),
  });
  expect(paired.status).toBe(200);
  const { token } = await paired.json() as { token: string };
  const forwarded = await post(on.base, { authorization: `Bearer ${token}`, "x-forwarded-for": "192.0.2.1" });
  expect(forwarded.status).toBe(403);
  expect(await forwarded.json()).toEqual({ error: "local_action_requires_loopback" });
}, 60_000);

it.skipIf(process.platform !== "linux").each(["direct", "goal"] as const)(
  "launches the installed helper only after the opted-in Codex %s turn is acknowledged", async (dispatch) => {
  const home = freshHome(), configFile = join(home, "config.json");
  const bundle = process.env.OMB_TEST_LOCAL_ACTION_PACKAGE === "1" ? join(home, "server-bundle") : undefined;
  if (bundle) cpSync(join(ROOT, "dist-server"), bundle, { recursive: true });
  const gate = join(home, "ack"), cursorLog = join(home, "local-action-receipt.json");
  const helperHome = actionFixtureHome();
  // The fixture home can sit inside this checkout, whose package.json is "type": "module": Node would load the
  // extensionless helper as ESM, where `require` is undefined. Pin the helper's own scope to CommonJS.
  writeFileSync(join(helperHome, "package.json"), JSON.stringify({ type: "commonjs" }));
  const helper = join(helperHome, "fixture-action'one'"), cli = join(home, "fixture-codex");
  // A tokenizer would silently select this different, executable file.
  writeFileSync(join(helperHome, "fixture-actionone"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const codex = {
    driver: "codex", displayName: "Fixture Codex", config: { cli },
  };
  writeFileSync(cli, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(join(ROOT, "server/testing/fake-codex-app-server.ts")).href)});\n`, { mode: 0o700 });
  writeFileSync(helper, `#!${process.execPath}
const { Socket } = require("node:net");
const { createInterface } = require("node:readline");
const control = new Socket({ fd: 3, readable: true, writable: true });
const lines = createInterface({ input: control })[Symbol.asyncIterator]();
(async () => {
  const start = JSON.parse((await lines.next()).value);
  control.write(JSON.stringify({schema:"local-turn-action/recheck-v1",nonce:start.nonce}) + "\\n");
  const reply = JSON.parse((await lines.next()).value);
  require("node:fs").appendFileSync(${JSON.stringify(cursorLog)}, JSON.stringify({
    turn:start.turn, marker:start.payload.marker, decision:reply.decision, nonceMatches:reply.nonce === start.nonce
  }) + "\\n");
  control.destroy();
  process.stdout.write(JSON.stringify({schema:"local-turn-action/result-v1",result:{decision:reply.decision}})+"\\n");
})().catch(() => { process.exitCode = 1; control.destroy(); });
`, { mode: 0o700 });
  writeFileSync(configFile, JSON.stringify({ instances: { codex: { ...codex, environment: { FAKE_CODEX_MODE: "resume" } } } }));
  const seed = await boot(home, {}, bundle);
  const { bot } = (await seed.control("new-bot", "--name", "Local action fixture")) as { bot: { id: string; activeTaskId: string } };
  const threadId = bot.activeTaskId;
  const selection = await fetch(seed.base + `/api/bots/${bot.id}`, { method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ modelSelection: { instanceId: "codex", model: "fake-model" } }) });
  expect(selection.status).toBe(200);
  const send = (server: typeof seed, text: string) => server.control("send", "--bot", bot.id, "--task", threadId, "--text", text);
  const wait = (server: typeof seed) => server.control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "20");
  await send(seed, "Fixture seed turn.");
  const seeded = await wait(seed);
  expect(seeded.status, JSON.stringify(seeded)).toBe("settled");
  await seed.stop();

  writeFileSync(configFile, JSON.stringify({
    instances: { codex: { ...codex, environment: { FAKE_CODEX_MODE: "local-action-before-registration",
      FAKE_CODEX_MCP_OVERRIDES: "1", FAKE_CODEX_LOCAL_ACTION_GATE: gate,
      ...(dispatch === "goal" ? { FAKE_CODEX_LOCAL_ACTION_REPLY: '<openmaus-goal>{"status":"completed","detail":"Fixture completed."}</openmaus-goal>' } : {}),
    } } },
    localTurnAction: { enabled: true, executable: helper, botIds: [bot.id] },
  }));
  const enabled = await boot(home, {}, bundle);
  if (dispatch === "goal") {
    const queued = await fetch(enabled.base + `/api/bots/${bot.id}/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "goal", threadId, text: "Fixture opted-in goal." }),
    });
    expect(queued.status, await queued.text()).toBe(202);
  } else {
    await send(enabled, "Fixture opted-in turn.");
  }
  try {
    await expect.poll(() => existsSync(`${gate}.refused`), { timeout: 15_000 }).toBe(true);
  } catch (error) {
    throw new Error(JSON.stringify(await wait(enabled)), { cause: error });
  }
  expect(existsSync(cursorLog)).toBe(false);
  const root = dispatch === "goal"
    ? readHandoffs(home).find((row) => row.threadId === threadId && row.status === "source" && row.goalRunId)
    : undefined;
  if (dispatch === "goal") expect(root?.id).toEqual(expect.any(String));
  const native = join(home, "native", `${threadId}.ndjson`);
  const countAcks = () => readFileSync(native, "utf8").trim().split("\n").filter((line) => {
    const event = JSON.parse(line);
    return event.dir === "in" && event.msg?.result?.turn?.id;
  }).length;
  const seedAcks = countAcks();
  writeFileSync(gate, "");
  await expect.poll(countAcks, { timeout: 5_000 }).toBe(seedAcks + 1);
  writeFileSync(`${gate}.call`, "");
  await expect.poll(() => existsSync(`${gate}.outcomes`), { timeout: 7_000 }).toBe(true);
  const invoked = JSON.parse(readFileSync(`${gate}.outcomes`, "utf8").split("\n")[0]!);
  expect(invoked, JSON.stringify(invoked)).toMatchObject({ isError: false });
  expect((await wait(enabled)).status).toBe("settled");
  const receipts = readFileSync(cursorLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(receipts).toEqual([{
    turn: { bot_id: bot.id, thread_id: threadId, generation: root?.id ?? expect.any(String),
      provider_turn_id: expect.any(String), native_handoff_id: null },
    marker: "local-action-fixture", decision: "allow", nonceMatches: true,
  }]);
}, 60_000);

it("makes a first run's starter bot on the engine a new bot gets", async () => {
  const server = await boot(freshHome());
  const { bots } = await server.get("/api/bots?messages=0");
  expect(bots).toHaveLength(1);
  expect(bots[0].modelSelection).toMatchObject({ instanceId: "claude", model: expect.stringMatching(/.+/) });
});

it("answers on a later start while an engine CLI is still being probed, and runs turns once it has answered", async () => {
  const home = freshHome();
  const first = await boot(home);
  const [starter] = (await first.get("/api/bots?messages=0")).bots;
  const member = (await first.control("new-bot", "--name", "Room member")).bot;
  const room = (await first.control("new-channel", "--name", "Start room", "--members", member.id)).channel;
  await first.stop();

  const probes = join(home, "probes.log");
  const release = join(home, "release-auth");
  const dump = join(home, "fake-claude-dump.json");
  const server = await boot(home, { FAKE_CLAUDE_PROBE_LOG: probes, FAKE_CLAUDE_HOLD_AUTH: release });
  // The probe the server is still waiting on is alive: health did not wait
  // for it (the server would have killed it at its timeout first).
  let held = 0;
  await expect.poll(() => {
    held = existsSync(probes) ? Number(/^auth (\d+)$/m.exec(readFileSync(probes, "utf8"))?.[1] ?? 0) : 0;
    return held;
  }, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(() => process.kill(held, 0)).not.toThrow();

  await server.control("send", "--bot", starter.id, "--task", starter.threadId, "--text", "Right after the start");
  await server.control("send-channel", "--channel", room.id, "--text", "Right after the start, in a room");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(existsSync(dump)).toBe(false);
  expect(() => process.kill(held, 0)).not.toThrow();
  writeFileSync(release, "");

  expect((await server.control("wait", "--bot", starter.id, "--task", starter.threadId, "--timeout", "30")).status).toBe("settled");
  expect((await server.control("wait", "--channel", room.id, "--timeout", "30")).status).toBe("settled");
  const seen = JSON.parse(readFileSync(dump, "utf8"));
  expect(seen.argv[seen.argv.indexOf("--autocompact") + 1]).toBe("200000");
  const { instances } = await server.get("/api/instances");
  expect(instances.find((instance: { instanceId: string }) => instance.instanceId === "claude")?.snapshot)
    .toMatchObject({ state: "available", authenticated: true });
}, 60_000);

it.skipIf(process.platform === "win32")("runs a turn on a later start once its own engine has answered, while another engine's CLI is still being probed", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "omb-boot-slow-engine-"));
  homes.push(scratch);
  const slowProbes = join(scratch, "probes.log"), slowRelease = join(scratch, "release-version");
  const slowCli = join(scratch, "slow-claude");
  writeFileSync(slowCli, `#!/bin/sh\nFAKE_CLAUDE_PROBE_LOG='${slowProbes}' FAKE_CLAUDE_HOLD_VERSION='${slowRelease}' exec '${FAKE_CLI}' "$@"\n`, { mode: 0o755 });
  writeFileSync(slowRelease, "");
  const home = freshHome({ slow: { driver: "claudeAgent", displayName: "Slow fixture", config: { cli: slowCli } } });
  const first = await boot(home);
  const [starter] = (await first.get("/api/bots?messages=0")).bots;
  expect(starter.modelSelection.instanceId).toBe("claude");
  await first.stop();

  rmSync(slowRelease);
  rmSync(slowProbes, { force: true });
  const dump = join(home, "fake-claude-dump.json");
  const server = await boot(home);
  let held = 0;
  await expect.poll(() => {
    held = existsSync(slowProbes) ? Number(/^version (\d+)$/m.exec(readFileSync(slowProbes, "utf8"))?.[1] ?? 0) : 0;
    return held;
  }, { timeout: 10_000 }).toBeGreaterThan(0);

  await server.control("send", "--bot", starter.id, "--task", starter.threadId, "--text", "Right after the start");
  expect((await server.control("wait", "--bot", starter.id, "--task", starter.threadId, "--timeout", "6")).status).toBe("settled");
  expect(() => process.kill(held, 0)).not.toThrow();
  const seen = JSON.parse(readFileSync(dump, "utf8"));
  expect(seen.argv[seen.argv.indexOf("--autocompact") + 1]).toBe("200000");
  writeFileSync(slowRelease, "");
}, 60_000);

it("starts the words a later start restored before a message sent while the engines are read", async () => {
  const home = freshHome();
  const first = await boot(home);
  const [starter] = (await first.get("/api/bots?messages=0")).bots;
  await first.stop();
  // Words still queued for the conversation when the last run stopped.
  const db = new DatabaseSync(join(home, "messages.db"));
  try {
    db.prepare("INSERT INTO chat_followups(id, kind, owner_id, thread_id, send_id, status, payload) VALUES (?, 'bot', ?, ?, NULL, 'pending', ?)")
      .run("queued_before_restart", starter.id, starter.threadId, JSON.stringify({ text: "Queued before the restart" }));
  } finally { db.close(); }

  const probes = join(home, "probes.log");
  const release = join(home, "release-auth");
  const server = await boot(home, { FAKE_CLAUDE_PROBE_LOG: probes, FAKE_CLAUDE_HOLD_AUTH: release });
  await expect.poll(() => existsSync(probes) && /^auth \d+$/m.test(readFileSync(probes, "utf8")), { timeout: 10_000 }).toBe(true);
  await server.control("send", "--bot", starter.id, "--task", starter.threadId, "--text", "Sent while the engines are read");
  writeFileSync(release, "");

  const said = async () => ((await server.get(`/api/threads/${starter.threadId}/messages?limit=100`)).messages as Array<{ role: string; text?: string }>)
    .filter((message) => message.role === "user").map((message) => message.text);
  await expect.poll(said, { timeout: 30_000 }).toHaveLength(2);
  expect(await said()).toEqual(["Queued before the restart", "Sent while the engines are read"]);
  expect((await server.control("wait", "--bot", starter.id, "--task", starter.threadId, "--timeout", "30")).status).toBe("settled");
}, 60_000);
