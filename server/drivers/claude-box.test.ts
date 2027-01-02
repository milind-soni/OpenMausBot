// A Claude turn where the bot box is on (every Cloud home): the engine and the helpers it starts see only what the box puts
// back, and the data folder is empty in there. The question tool's helper reaches the broker through a socket the driver
// makes in the data folder, and the hook helper reads its bearer from a file there, so the box must put both back. Off a
// Cloud the box is off and nothing changes.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { botBox, type WrappedSpawn } from "../bot-box/box.ts";
import { boxEnvironment } from "../bot-box/env.ts";
import { visibleInBox } from "../bot-box/plan.ts";
import { DATA_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { DEFER_TOOLS_ENV } from "./agents-claude-defer.ts";
import { ClaudeDriver, hookTokenFile } from "./claude.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
const KNOBS = ["FAKE_CLAUDE_DUMP", "FAKE_CLAUDE_TOOL_CALLS", "FAKE_CLAUDE_MODE", "FAKE_CLAUDE_HOOKS"] as const;

/** A stand-in for bubblewrap with no namespaces: it runs what follows `--`, but first reads its mount lines as bubblewrap
 * applies them, the last line over a path deciding, and when none puts the hook token back the token is not there, as in
 * a real box whose data folder is an empty one. */
const HIDING_BWRAP = `#!/bin/sh
shown=1
while [ "$1" != "--" ]; do
  case "$1" in
    --bind|--bind-try|--ro-bind|--ro-bind-try) case "$OMB_HOOK_TOKEN_FILE" in "$3"|"$3"/*) shown=1;; esac; shift 3;;
    --tmpfs|--dir|--proc|--dev) case "$OMB_HOOK_TOKEN_FILE" in "$2"|"$2"/*) shown=0;; esac; shift 2;;
    --symlink) shift 3;;
    --chdir|--hostname|--seccomp) shift 2;;
    *) shift;;
  esac
done
shift
if [ "$shown" = 0 ] && [ -n "$OMB_HOOK_TOKEN_FILE" ]; then OMB_HOOK_TOKEN_FILE="$OMB_HOOK_TOKEN_FILE.not-in-the-box"; export OMB_HOOK_TOKEN_FILE; fi
exec "$@"
`;
/** Like bubblewrap, it stops before the command when a required (not -try) bind's source is missing. */
const STRICT_BWRAP = `#!/bin/sh
while [ "$1" != "--" ]; do
  case "$1" in
    --bind|--ro-bind) if [ ! -e "$2" ]; then echo "bwrap: Can't find source path $2: No such file or directory" >&2; exit 1; fi; shift 3;;
    --bind-try|--ro-bind-try|--symlink) shift 3;;
    --tmpfs|--dir|--proc|--dev|--chdir|--hostname|--seccomp) shift 2;;
    *) shift;;
  esac
done
shift
exec "$@"
`;
const TMPDIR = process.env.TMPDIR;

describe("a Claude turn in the bot box", () => {
  const dirs: string[] = [];
  let instance: ProviderInstance | null = null;
  afterEach(async () => {
    await instance?.dispose();
    instance = null;
    vi.restoreAllMocks();
    await botBox.stop();
    for (const name of KNOBS) delete process.env[name];
    if (TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR;
    for (const dir of dirs.splice(0)) await removeTempDir(dir);
  });

  // The box's gates listen on unix sockets, which Windows refuses at a file path; the box runs only on a Linux Cloud home.
  it.skipIf(process.platform === "win32")("carries the bot's question out of the box over the engine's own pipe, with no socket mounted", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const scratch = mkdtempSync(join(tmpdir(), "omb-claude-box-"));
    dirs.push(scratch);
    // A stand-in for bubblewrap: no namespaces, it runs what follows `--`; the plan it was given is what the test reads.
    const fakeBwrap = join(scratch, "fake-bwrap.sh");
    writeFileSync(fakeBwrap, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(fakeBwrap, 0o755);
    await botBox.start({
      dataDir: DATA_DIR, home: homedir(), port: 8799, denyEnv: new Set(), env: {}, log: () => {},
      // /usr/bin/true stands in for socat: the shell init starts it, waits once, and execs the engine.
      detect: () => ({ box: "bwrap", reason: null, tools: { bwrap: fakeBwrap, socat: "/usr/bin/true" } }),
    });
    const wrap = vi.spyOn(botBox, "wrap");
    // A Cloud has no TMPDIR; here it holds the test's home, and the box puts back the folder TMPDIR names.
    delete process.env.TMPDIR;
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    process.env.FAKE_CLAUDE_TOOL_CALLS = JSON.stringify([{ name: "ask_user", server: "ogb", input: { question: "Which account?" } }]);
    instance = await ClaudeDriver.create({ instanceId: "claude-box", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
    const recorder = recordEvents(instance.adapter);
    const cwd = join(DATA_DIR, "task-workspaces", "bot-a", "t-boxed-ask");
    mkdirSync(cwd, { recursive: true });

    await instance.adapter.sendTurn({ threadId: "t-boxed-ask", botId: "bot-a", text: "Pick the account", approvalMode: "full", cwd });
    const opened = await recorder.until((event) => event.type === "request.opened", 30_000) as { requestId: string; requestType: string };
    expect(opened.requestType).toBe("question");
    expect(await instance.adapter.respondToRequest("t-boxed-ask", opened.requestId, { behavior: "answer", message: "Work" })).toBe("answered");
    await recorder.until((event) => event.type === "turn.completed", 30_000);

    const boxed = wrap.mock.results.map((result) => result.value as WrappedSpawn | null).find((spawned) => spawned?.plan.botId === "bot-a");
    expect(boxed, "the engine ran in the box").toBeTruthy();
    // The question tool is served in the server's process; the box needs no socket or helper for it.
    expect(JSON.parse(readFileSync(dump, "utf8")).mcpConfig?.mcpServers?.ogb, "no question server is launched in the box").toBeUndefined();
    expect(visibleInBox(boxed!.plan, join(DATA_DIR, "messages.db")), "the data folder is empty in the box, as on a Cloud").toBe("none");
  }, 60_000);

  it.skipIf(process.platform === "win32")("puts only the conversation's hook token in the box, read-only, so its hooks fire from inside", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const scratch = mkdtempSync(join(tmpdir(), "omb-claude-box-hooks-"));
    dirs.push(scratch);
    const fakeBwrap = join(scratch, "fake-bwrap.sh");
    writeFileSync(fakeBwrap, HIDING_BWRAP);
    chmodSync(fakeBwrap, 0o755);
    await botBox.start({
      dataDir: DATA_DIR, home: homedir(), port: 8799, denyEnv: new Set(), env: {}, log: () => {},
      detect: () => ({ box: "bwrap", reason: null, tools: { bwrap: fakeBwrap, socat: "/usr/bin/true" } }),
    });
    const wrap = vi.spyOn(botBox, "wrap");
    delete process.env.TMPDIR;
    // The harness's hook route: what the helper in the box posts each hook to, with the turn's bearer.
    const hooks: Array<{ authorization: string | undefined; event: string }> = [];
    const harness: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        if (req.url === "/api/internal/hook") hooks.push({ authorization: req.headers.authorization, event: JSON.parse(body).event });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => harness.listen(0, "127.0.0.1", resolve));
    try {
      process.env.FAKE_CLAUDE_HOOKS = "1";
      instance = await ClaudeDriver.create({ instanceId: "claude-box", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
      const recorder = recordEvents(instance.adapter);
      const cwd = join(DATA_DIR, "task-workspaces", "bot-a", "t-boxed-hooks");
      mkdirSync(cwd, { recursive: true });
      const url = `http://127.0.0.1:${(harness.address() as AddressInfo).port}`;

      await instance.adapter.sendTurn({ threadId: "t-boxed-hooks", botId: "bot-a", text: "hi", approvalMode: "full", cwd, integrations: { hooks: { url, token: "hook-bearer-1" } } });
      await recorder.until((event) => event.type === "turn.completed", 30_000);

      expect(hooks.map((hook) => hook.event), "the hooks fired from inside the box").toEqual(["PostToolUse"]);
      for (const hook of hooks) expect(hook.authorization).toBe("Bearer hook-bearer-1");
      const boxed = wrap.mock.results.map((result) => result.value as WrappedSpawn | null).find((spawned) => spawned?.plan.botId === "bot-a");
      expect(boxed, "the engine ran in the box").toBeTruthy();
      const token = hookTokenFile("t-boxed-hooks", "bot-a");
      expect(visibleInBox(boxed!.plan, token), "the conversation's token, read-only").toBe("ro");
      // Its own folder, not the file: a later turn renames a new token over the file, and a bind of the file would keep the old.
      expect(boxed!.plan.mounts).toContainEqual({ kind: "ro", source: dirname(token), target: dirname(token), optional: true });
      expect(visibleInBox(boxed!.plan, hookTokenFile("t-another", "bot-a")), "another conversation's token").toBe("none");
      expect(visibleInBox(boxed!.plan, dirname(dirname(token))), "the folder of every token").toBe("none");
      expect(visibleInBox(boxed!.plan, join(DATA_DIR, "messages.db"))).toBe("none");
    } finally {
      await new Promise<void>((resolve) => harness.close(() => resolve()));
    }
  }, 60_000);
  // A custom endpoint (Settings > Custom endpoint) gets its own folder under providers/ but no sign-in that would make it.
  // The fixture lives under the checkout, outside /tmp (never bound): skip where the checkout itself is under /tmp.
  it.skipIf(process.platform === "win32" || process.cwd().startsWith(tmpdir()))("makes a custom endpoint's own Claude folder before the box binds it", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const scratch = mkdtempSync(join(tmpdir(), "omb-claude-box-endpoint-"));
    dirs.push(scratch);
    const fakeBwrap = join(scratch, "fake-bwrap.sh");
    writeFileSync(fakeBwrap, STRICT_BWRAP);
    chmodSync(fakeBwrap, 0o755);
    await botBox.start({
      dataDir: DATA_DIR, home: homedir(), port: 8799, denyEnv: new Set(), env: {}, log: () => {},
      detect: () => ({ box: "bwrap", reason: null, tools: { bwrap: fakeBwrap, socat: "/usr/bin/true" } }),
    });
    const wrap = vi.spyOn(botBox, "wrap");
    delete process.env.TMPDIR;
    // Outside /tmp and HOME, like a server's data folder: the box binds it on its own line, as it does on a Cloud.
    const dataOutsideTmp = mkdtempSync(join(process.cwd(), ".omb-test-endpoint-"));
    dirs.push(dataOutsideTmp);
    const configDir = join(dataOutsideTmp, "providers", "claude-endpoint");
    expect(existsSync(configDir)).toBe(false);
    instance = await ClaudeDriver.create({
      instanceId: "claude-endpoint", displayName: "GLM", enabled: true,
      environment: { ANTHROPIC_BASE_URL: "https://api.example.test/anthropic", ANTHROPIC_AUTH_TOKEN: "endpoint-key", ANTHROPIC_API_KEY: "endpoint-key", ANTHROPIC_MODEL: "glm-test" },
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits", configDir, requireApiKey: true, endpointModels: ["glm-test"] },
    });
    const recorder = recordEvents(instance.adapter);
    const cwd = join(DATA_DIR, "task-workspaces", "bot-a", "t-boxed-endpoint");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(DATA_DIR, "workspaces", "bot-a"), { recursive: true });

    await instance.adapter.sendTurn({ threadId: "t-boxed-endpoint", botId: "bot-a", text: "test", approvalMode: "full", cwd, model: "glm-test" });
    const settled = await recorder.until((event) => event.type === "turn.completed", 30_000) as { ok: boolean; stopReason: string };

    expect(settled, "the turn ran instead of stopping at the box (bwrap: Can't find source path)").toMatchObject({ ok: true });
    expect(existsSync(configDir), "the endpoint's folder was made").toBe(true);
    const boxed = wrap.mock.results.map((result) => result.value as WrappedSpawn | null).find((spawned) => spawned?.plan.botId === "bot-a");
    expect(boxed, "the engine ran in the box").toBeTruthy();
    expect(boxed!.plan.mounts, "the endpoint folder is bound on its own line").toContainEqual(expect.objectContaining({ source: configDir, target: configDir }));
    expect(visibleInBox(boxed!.plan, configDir)).toBe("rw");
  }, 60_000);

  it.skipIf(process.platform === "win32")("defers the agents tools in the box as outside it", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const scratch = mkdtempSync(join(tmpdir(), "omb-claude-box-defer-"));
    dirs.push(scratch);
    const fakeBwrap = join(scratch, "fake-bwrap.sh");
    writeFileSync(fakeBwrap, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(fakeBwrap, 0o755);
    await botBox.start({
      dataDir: DATA_DIR, home: homedir(), port: 8799, denyEnv: new Set(), env: {}, log: () => {},
      detect: () => ({ box: "bwrap", reason: null, tools: { bwrap: fakeBwrap, socat: "/usr/bin/true" } }),
    });
    const wrap = vi.spyOn(botBox, "wrap");
    delete process.env.TMPDIR;
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    instance = await ClaudeDriver.create({ instanceId: "claude-box", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
    const recorder = recordEvents(instance.adapter);
    const cwd = join(DATA_DIR, "task-workspaces", "bot-a", "t-boxed-defer");
    mkdirSync(cwd, { recursive: true });

    await instance.adapter.sendTurn({
      threadId: "t-boxed-defer", botId: "bot-a", text: "hi", approvalMode: "full", cwd,
      integrations: { agents: { command: process.execPath, args: ["/fake/agents-proxy.js"], env: { OMB_BOT_ID: "bot-a" } } },
    });
    await recorder.until((event) => event.type === "turn.completed", 30_000);

    expect(wrap.mock.results.some((result) => (result.value as WrappedSpawn | null)?.plan.botId === "bot-a"), "the engine ran in the box").toBe(true);
    const agents = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents as { alwaysLoad?: boolean; env: Record<string, string> };
    expect(agents).toMatchObject({ alwaysLoad: true, env: { [DEFER_TOOLS_ENV]: "1" } });
    expect(boxEnvironment(agents.env)[DEFER_TOOLS_ENV], "the box passes the switch to the proxy").toBe("1");
  }, 60_000);

  it.skipIf(process.platform === "win32")("puts the turn's skill folders in the box read-only, so a workspace skill's files can be read", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const scratch = mkdtempSync(join(tmpdir(), "omb-claude-box-skills-"));
    dirs.push(scratch);
    const fakeBwrap = join(scratch, "fake-bwrap.sh");
    writeFileSync(fakeBwrap, `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(fakeBwrap, 0o755);
    await botBox.start({
      dataDir: DATA_DIR, home: homedir(), port: 8799, denyEnv: new Set(), env: {}, log: () => {},
      detect: () => ({ box: "bwrap", reason: null, tools: { bwrap: fakeBwrap, socat: "/usr/bin/true" } }),
    });
    const wrap = vi.spyOn(botBox, "wrap");
    delete process.env.TMPDIR;
    instance = await ClaudeDriver.create({ instanceId: "claude-box", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLI, permissionMode: "acceptEdits" } });
    const recorder = recordEvents(instance.adapter);
    const cwd = join(DATA_DIR, "task-workspaces", "bot-a", "t-boxed-skills");
    const skill = join(DATA_DIR, "workspace-skills", "skills", "finder-demo");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "workspace skill");
    writeFileSync(join(skill, "LICENSE.txt"), "MIT\n");

    await instance.adapter.sendTurn({ threadId: "t-boxed-skills", botId: "bot-a", text: "hi", approvalMode: "full", cwd, skillReadRoots: [skill] });
    await recorder.until((event) => event.type === "turn.completed", 30_000);

    const boxed = wrap.mock.results.map((result) => result.value as WrappedSpawn | null).find((spawned) => spawned?.plan.botId === "bot-a");
    expect(boxed, "the engine ran in the box").toBeTruthy();
    expect(visibleInBox(boxed!.plan, join(skill, "SKILL.md")), "the workspace skill").toBe("ro");
    expect(visibleInBox(boxed!.plan, join(skill, "LICENSE.txt")), "a companion file beside SKILL.md").toBe("ro");
    expect(visibleInBox(boxed!.plan, join(DATA_DIR, "workspace-skills", "skills", "other", "SKILL.md")), "another workspace skill").toBe("none");
    expect(visibleInBox(boxed!.plan, join(DATA_DIR, "messages.db"))).toBe("none");
  }, 60_000);
});
