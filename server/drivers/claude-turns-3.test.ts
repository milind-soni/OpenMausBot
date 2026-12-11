// Claude turns on the fake CLI, part 3; the fixture is server/testing/claude-driver-turns.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as procs from "../procs.ts";
import { CLAUDE_BUNDLED_SKILL_LISTING } from "./claude-bundled-skills.ts";
import { readClaudeAuthSettings } from "./claude.ts";
import { claudeCliSupports, claudeCliUpdate, parseClaudeCliVersion } from "./claude-cli-version.ts";
import { BASH_MAX_TIMEOUT_MS } from "../system-prompt.ts";
import { registerPathDir, resetPathCacheForTests } from "../env-path.ts";
import { DEFER_TOOLS_ENV } from "./agents-claude-defer.ts"; import { botBox } from "../bot-box/box.ts";
import { FAKE_CLI, askAnswers, personalMemory, useClaudeTurns } from "../testing/claude-driver-turns.ts";
describe("ClaudeDriver turns (fake CLI)", () => {
  const fx = useClaudeTurns();

  it("loads third-party MCP tools on demand and keeps OpenMausBot's own servers loaded", async () => {
    await fx.create();
    const dump = join(fx.scratch, "tool-search.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const stdio = (name: string) => ({ command: process.execPath, args: [`/fake/${name}.js`], env: {} });
    const integrations = {
      agents: stdio("agents"), browser: stdio("browser"), composio: stdio("composio"), composioOwn: stdio("own-apps"),
      localComputer: stdio("computer"), phone: stdio("phone"), data: stdio("data"), email: stdio("email"),
      device: stdio("device"), dweb: { url: "http://127.0.0.1:1" },
      custom: {
        shop: { command: "npx", args: ["shop"], env: {} }, docs: { type: "http" as const, url: "https://docs.example.test/mcp", headers: {} },
        postiz: { type: "http" as const, url: "https://api.postiz.com/mcp-oauth-dynamic", headers: { Authorization: "Bearer pos_fixture" } },
      },
    };
    const mounted = async (threadId: string, preloadBrowserTools: boolean) => {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId, text: "hi", cwd: fx.scratch, preloadBrowserTools, integrations });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const seen = JSON.parse(readFileSync(dump, "utf8")) as { settings: { env: Record<string, string> }; mcpConfig: { mcpServers: Record<string, { alwaysLoad?: boolean }> } };
      // OpenMausBot's question tool is the SDK's in-process server, always loaded (claude-asks.ts).
      const servers = Object.entries(seen.mcpConfig.mcpServers).filter(([, server]) => (server as { type?: string }).type !== "sdk");
      return {
        toolSearch: seen.settings.env.ENABLE_TOOL_SEARCH,
        alwaysLoaded: servers.filter(([, server]) => server.alwaysLoad === true).map(([name]) => name).sort(),
        onDemand: servers.filter(([, server]) => server.alwaysLoad === undefined).map(([name]) => name).sort(),
      };
    };

    await fx.instance.adapter.sendTurn({ threadId: "t-email", text: "hi", cwd: fx.scratch, integrations: { email: stdio("email") } }).then(({ turnId }) => fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId));
    const allowedOf = () => { const argv = (JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] }).argv; return argv[argv.indexOf("--allowedTools") + 1]!.split(","); };
    expect(allowedOf(), "reading mail needs no card").toEqual(expect.arrayContaining(["mcp__email__EMAIL_LIST_MESSAGES", "mcp__email__EMAIL_SEARCH_MESSAGES", "mcp__email__EMAIL_READ_MESSAGE", "mcp__email__EMAIL_LIST_MAILBOXES"]));
    expect(allowedOf().filter((name) => name.includes("SEND") || name === "mcp__email"), "a send asks as any tool of a person's own server does").toEqual([]);

    const browsing = await mounted("t-tool-search", true);
    expect(browsing.toolSearch).toBe("true");
    expect(browsing.alwaysLoaded).toEqual(["agents", "browser"]);
    expect(browsing.onDemand).toEqual(["composio", "computer", "data", "device", "docs", "dweb", "email", "own_apps", "phone", "postiz", "shop"]);
    const other = await mounted("t-tool-search-no-browse", false);
    expect(other.alwaysLoaded).toEqual(["agents"]);
    expect(other.onDemand).toContain("browser");
  });

  it("honours a person who turned Claude Code's tool search off, and restarts when they change it", async () => {
    const account = join(fx.scratch, "account");
    mkdirSync(account);
    const path = join(account, "settings.json");
    writeFileSync(path, JSON.stringify({ env: { ENABLE_TOOL_SEARCH: "false" } }));
    const dump = join(fx.scratch, "tool-search-off.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump }, { configDir: account });
    const turn = async (text: string, cwd?: string) => {
      const { turnId } = await fx.instance.adapter.sendTurn({
        threadId: "t-tool-search-off", text, ...(cwd ? { cwd } : {}),
        integrations: { composio: { command: process.execPath, args: ["/fake/composio.js"], env: {} }, agents: { command: process.execPath, args: ["/fake/agents.js"], env: {} } },
      });
      await fx.recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      return JSON.parse(readFileSync(dump, "utf8")) as { pid: number; settings: { env: Record<string, string> }; mcpConfig: { mcpServers: Record<string, { alwaysLoad?: boolean; env?: Record<string, string> }> } };
    };

    // The turn leaves the account's settings out (--setting-sources project), so the choice travels in --settings.
    const off = await turn("hi");
    expect(off.settings.env.ENABLE_TOOL_SEARCH).toBe("false");
    expect(off.mcpConfig.mcpServers.agents, "without tool search every agents tool loads whole, as before").toEqual({ command: process.execPath, args: ["/fake/agents.js"], env: {}, alwaysLoad: true });
    writeFileSync(path, JSON.stringify({ env: { ENABLE_TOOL_SEARCH: "auto" } }));
    const on = await turn("again");
    expect(on.settings.env.ENABLE_TOOL_SEARCH).toBe("true");
    expect(on.mcpConfig.mcpServers.agents).toEqual({ command: process.execPath, args: ["/fake/agents.js"], env: { [DEFER_TOOLS_ENV]: "1" }, alwaysLoad: true });
    expect(on.pid).not.toBe(off.pid);
    // The bot's project settings beat the account's.
    const project = join(fx.scratch, "project-off");
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ env: { ENABLE_TOOL_SEARCH: "auto:100" } }));
    expect((await turn("project", project)).settings.env.ENABLE_TOOL_SEARCH).toBe("auto:100");
  });

  it("does not mix a personal helper/endpoint with an explicitly configured OMB connection", async () => {
    const account = join(fx.scratch, "account");
    mkdirSync(account);
    writeFileSync(join(account, "settings.json"), JSON.stringify({ apiKeyHelper: "do-not-run", env: { ANTHROPIC_API_KEY: "personal", ANTHROPIC_BASE_URL: "https://personal.invalid" } }));
    const dump = join(fx.scratch, "explicit.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, ANTHROPIC_API_KEY: "workspace-key" }, { configDir: account });
    await fx.instance.adapter.sendTurn({ threadId: "t-auth-explicit", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.settings).toEqual({ claudeMdExcludes: personalMemory(), env: { ENABLE_TOOL_SEARCH: "true", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }, skillOverrides: CLAUDE_BUNDLED_SKILL_LISTING });
    expect(seen.env.ANTHROPIC_API_KEY).toBe("workspace-key");
    expect(seen.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(readClaudeAuthSettings({ HOME: fx.scratch, CLAUDE_CONFIG_DIR: join(fx.scratch, "other-account") })).toEqual({});
    writeFileSync(join(account, "settings.json"), "malformed");
    expect(readClaudeAuthSettings({ CLAUDE_CONFIG_DIR: account })).toEqual({});
  });

  it("withholds a flag from a CLI that predates it, instead of failing every turn", async () => {
    // 2.1.100 knows --strict-mcp-config and --setting-sources but not --autocompact (2.1.122).
    const dump = join(fx.scratch, "old-cli.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.100" });
    // The harness snapshots every instance before any turn; that is where the driver learns the version.
    await fx.instance.snapshot();
    await fx.instance.adapter.sendTurn({ threadId: "t-old-cli", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--autocompact");
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv[seen.argv.indexOf("--setting-sources") + 1]).toBe("project");
    expect(await fx.instance.snapshot()).toMatchObject({
      state: "available",
      version: "2.1.100 (Claude Code)",
      update: { title: "Update Claude Code for context controls", command: expect.stringContaining("update") },
    });
  });

  it.skipIf(process.platform === "win32")("re-probes the CLI when PATH starts resolving `claude` to a different, older copy", async () => {
    // A Mac with Homebrew's 2.1.321 and an nvm 2.1.197: a PATH rescan put the nvm copy first, and every turn
    // still passed 2.1.321's --system-prompt-snapshot to it ("unknown option") until the next snapshot.
    const dump = join(fx.scratch, "path-swap.json");
    const copy = (name: string, version: string, refusesSnapshotFlag = false) => {
      const dir = join(fx.scratch, name);
      mkdirSync(dir);
      const refuse = refusesSnapshotFlag ? `for a in "$@"; do [ "$a" = --system-prompt-snapshot ] && { echo "error: unknown option '$a'" >&2; exit 1; }; done\n` : "";
      writeFileSync(join(dir, "claude"), `#!/bin/sh\n${refuse}FAKE_CLAUDE_VERSION=${version} exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
      return dir;
    };
    const newer = copy("newer", "2.1.321"), older = copy("older", "2.1.197", true);
    try {
      resetPathCacheForTests();
      registerPathDir(newer);
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump }, { cli: "claude" });
      expect(await fx.instance.snapshot()).toMatchObject({ version: "2.1.321 (Claude Code)" });
      registerPathDir(older);
      await fx.instance.adapter.sendTurn({ threadId: "t-path-swap", text: "hi" });
      expect(await fx.recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--system-prompt-snapshot");
    } finally {
      resetPathCacheForTests();
    }
  });
  it.skipIf(process.platform === "win32")("passes none of the old copy's flags when the newly found copy's version check fails, and checks it again next turn", async () => {
    const dump = join(fx.scratch, "path-swap-fail.json"), failedOnce = join(fx.scratch, "older-version-failed"), calls = join(fx.scratch, "older-calls.log");
    const newer = join(fx.scratch, "newer-f"), older = join(fx.scratch, "older-f");
    mkdirSync(newer); mkdirSync(older);
    writeFileSync(join(newer, "claude"), `#!/bin/sh\nFAKE_CLAUDE_VERSION=2.1.321 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    // The older copy: logs its probes, its first --version fails, and it refuses --system-prompt-snapshot like 2.1.197 does.
    writeFileSync(join(older, "claude"), `#!/bin/sh\ncase "$1" in --version|--help) echo "$1" >> "${calls}";; esac\n[ "$1" = --version ] && [ ! -e "${failedOnce}" ] && { : > "${failedOnce}"; exit 1; }\nfor a in "$@"; do [ "$a" = --system-prompt-snapshot ] && { echo "error: unknown option '$a'" >&2; exit 1; }; done\nFAKE_CLAUDE_VERSION=2.1.197 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    try {
      resetPathCacheForTests();
      registerPathDir(newer);
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump }, { cli: "claude" });
      expect(await fx.instance.snapshot()).toMatchObject({ version: "2.1.321 (Claude Code)" });
      registerPathDir(older);
      for (const threadId of ["t-swap-fail-1", "t-swap-fail-2"]) {
        await fx.instance.adapter.sendTurn({ threadId, text: "hi" });
        expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId)).toMatchObject({ ok: true });
        const { argv } = JSON.parse(readFileSync(dump, "utf8"));
        expect(argv).not.toContain("--system-prompt-snapshot");
        if (threadId === "t-swap-fail-1") expect(argv).not.toContain("--autocompact"); // nor any of 2.1.321's help flags
      }
      expect(existsSync(failedOnce)).toBe(true);
      // the failed --version is tried again on the next turn, and that copy's own --help is read once it answers
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["--version", "--version", "--help"]);
    } finally {
      resetPathCacheForTests();
    }
  });
  it.skipIf(process.platform === "win32")("keeps the new copy's flags when the old copy's late --version answer starts a help read", async () => {
    // snapshot() asks 2.1.321 for --version, PATH finds 2.1.197 (no --autocompact), and 2.1.321's late answer starts its own --help read;
    // the next turn re-checks 2.1.197, and that old help read finishing afterwards must not hand 2.1.321's flags to 2.1.197.
    // Gates, not sleeps: each slow answer waits for the test to let it out.
    const refused = join(fx.scratch, "late-version-autocompact.jsonl"), slow = join(fx.scratch, "newer-late-slow"), versionAsked = join(fx.scratch, "newer-late-version"), helpAsked = join(fx.scratch, "newer-late-help");
    const versionGo = join(fx.scratch, "newer-late-version-go"), helpGo = join(fx.scratch, "newer-late-help-go");
    const newer = join(fx.scratch, "newer-late"), older = join(fx.scratch, "older-late");
    mkdirSync(newer); mkdirSync(older);
    writeFileSync(join(newer, "claude"), `#!/bin/sh\nif [ -e "${slow}" ]; then case "$1" in --version) : > "${versionAsked}"; while [ ! -e "${versionGo}" ]; do sleep 0.02; done;; --help) : > "${helpAsked}"; while [ ! -e "${helpGo}" ]; do sleep 0.02; done;; esac; fi\nFAKE_CLAUDE_VERSION=2.1.321 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(older, "claude"), `#!/bin/sh\nFAKE_CLAUDE_VERSION=2.1.197 FAKE_CLAUDE_AUTOCOMPACT=0 FAKE_CLAUDE_REJECT_AUTOCOMPACT="${refused}" exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    try {
      resetPathCacheForTests();
      registerPathDir(newer);
      await fx.create(undefined, {}, { cli: "claude" });
      await fx.instance.snapshot();
      writeFileSync(slow, "");
      const snapshot = fx.instance.snapshot();
      await vi.waitFor(() => expect(existsSync(versionAsked)).toBe(true), { timeout: 5000 });
      registerPathDir(older);
      const turn = async (threadId: string) => {
        await fx.instance.adapter.sendTurn({ threadId, text: "hi" });
        expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId)).toMatchObject({ ok: true });
      };
      await turn("t-late-version-1");
      writeFileSync(versionGo, ""); // 2.1.321's --version answers late, after that turn
      await vi.waitFor(() => expect(existsSync(helpAsked)).toBe(true), { timeout: 5000 }); // 2.1.321's late answer is in and its help read started
      await turn("t-late-version-2");
      writeFileSync(helpGo, "");
      await snapshot; // the old copy's help read has finished by now
      await turn("t-late-version-3");
      expect(existsSync(refused)).toBe(false);
    } finally {
      resetPathCacheForTests();
    }
  });
  it.skipIf(process.platform === "win32")("launches a turn with its own copy's flags when another copy's late version check lands while it waits", async () => {
    // A turn checks 2.1.197 and waits for its --help; snapshot()'s late --version answer from 2.1.321 lands meanwhile and
    // writes 2.1.321's version. The turn must not launch 2.1.197 with 2.1.321's --system-prompt-snapshot.
    // Gates, not sleeps: each slow answer waits for the test to let it out.
    const slow = join(fx.scratch, "newer-race-slow"), versionAsked = join(fx.scratch, "newer-race-version"), helpAsked = join(fx.scratch, "older-race-help");
    const versionGo = join(fx.scratch, "newer-race-version-go"), helpGo = join(fx.scratch, "older-race-help-go");
    const newer = join(fx.scratch, "newer-race"), older = join(fx.scratch, "older-race");
    mkdirSync(newer); mkdirSync(older);
    writeFileSync(join(newer, "claude"), `#!/bin/sh\nif [ -e "${slow}" ] && [ "$1" = --version ]; then : > "${versionAsked}"; while [ ! -e "${versionGo}" ]; do sleep 0.02; done; fi\nFAKE_CLAUDE_VERSION=2.1.321 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    // The older copy's first --help is slow, and it refuses --system-prompt-snapshot like 2.1.197 does.
    writeFileSync(join(older, "claude"), `#!/bin/sh\nif [ "$1" = --help ] && [ ! -e "${helpAsked}" ]; then : > "${helpAsked}"; while [ ! -e "${helpGo}" ]; do sleep 0.02; done; fi\nfor a in "$@"; do [ "$a" = --system-prompt-snapshot ] && { echo "error: unknown option '$a'" >&2; exit 1; }; done\nFAKE_CLAUDE_VERSION=2.1.197 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    try {
      resetPathCacheForTests();
      registerPathDir(newer);
      await fx.create(undefined, {}, { cli: "claude" });
      await fx.instance.snapshot();
      writeFileSync(slow, "");
      const snapshot = fx.instance.snapshot();
      await vi.waitFor(() => expect(existsSync(versionAsked)).toBe(true), { timeout: 5000 });
      registerPathDir(older);
      const sent = fx.instance.adapter.sendTurn({ threadId: "t-late-check-race", text: "hi" });
      await vi.waitFor(() => expect(existsSync(helpAsked)).toBe(true), { timeout: 5000 }); // the turn waits for 2.1.197's --help
      writeFileSync(versionGo, ""); // 2.1.321's late --version answer lands meanwhile
      await snapshot;
      writeFileSync(helpGo, "");
      await sent;
      expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-late-check-race")).toMatchObject({ ok: true });
    } finally {
      resetPathCacheForTests();
    }
  });
  it.skipIf(process.platform === "win32")("treats the version as unknown when another copy's check still owns the state after both re-checks", async () => {
    // Each time the turn's own copy (2.1.197) reads its --help, a version check of 2.1.321 lands; after both re-checks the shared
    // version is still 2.1.321's, so it must not confirm a restricted MCP configuration for the copy this turn launches.
    const gates = join(fx.scratch, "exhaust-gates"), newer = join(fx.scratch, "exhaust-newer"), older = join(fx.scratch, "exhaust-older");
    mkdirSync(gates); mkdirSync(newer); mkdirSync(older);
    writeFileSync(join(newer, "claude"), `#!/bin/sh\nFAKE_CLAUDE_VERSION=2.1.321 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(older, "claude"), `#!/bin/sh\nif [ "$1" = --help ]; then i=1; while ! mkdir "${gates}/help-$i" 2>/dev/null; do i=$((i+1)); done; : > "${gates}/asked-$i"; while [ ! -e "${gates}/go-$i" ]; do sleep 0.05; done; fi\nFAKE_CLAUDE_VERSION=2.1.197 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    try {
      resetPathCacheForTests();
      registerPathDir(newer);
      await fx.create(undefined, {}, { cli: "claude" });
      await fx.instance.snapshot();
      registerPathDir(older);
      const sent = fx.instance.adapter.sendTurn({ threadId: "t-exhausted-recheck", text: "Must not run", toolScope: { allow: ["native:*"] } });
      sent.catch(() => {});
      for (const i of [1, 2, 3]) { // the first check and both re-checks
        await vi.waitFor(() => expect(existsSync(join(gates, `asked-${i}`))).toBe(true), { timeout: 5000 });
        resetPathCacheForTests();
        registerPathDir(newer);
        await fx.instance.snapshot(); // 2.1.321's check lands while the turn waits for 2.1.197's --help
        writeFileSync(join(gates, `go-${i}`), "");
      }
      await expect(sent).rejects.toThrow(/restricted MCP configuration/);
      expect(existsSync(join(gates, "asked-4"))).toBe(false);
    } finally {
      resetPathCacheForTests();
    }
  });
  it.skipIf(process.platform === "win32")("launches the copy it checked, with that copy's help and flags, when PATH finds another copy while the turn waits for that check", async () => {
    // After 2.1.197 was checked, PATH finds 2.1.321; the turn checks it and waits for its --version; PATH then finds 2.1.197 (no --autocompact in its help, refuses
    // --system-prompt-snapshot). The turn must read the help of, and launch, the copy it checked, not the one a fresh PATH resolves.
    const armed = join(fx.scratch, "probe-path-armed"), asked = join(fx.scratch, "probe-path-asked"), go = join(fx.scratch, "probe-path-go");
    const olderRan = join(fx.scratch, "probe-path-older-ran"), olderHelp = join(fx.scratch, "probe-path-older-help"), dump = join(fx.scratch, "probe-path-newer.json");
    const first = join(fx.scratch, "probe-path-first"), newer = join(fx.scratch, "probe-path-newer"), older = join(fx.scratch, "probe-path-older");
    mkdirSync(first); mkdirSync(newer); mkdirSync(older);
    // The copy checked before the turn: 2.1.197 whose help leaves --autocompact out, so the turn must read the newly found copy's help.
    writeFileSync(join(first, "claude"), `#!/bin/sh\nFAKE_CLAUDE_VERSION=2.1.197 FAKE_CLAUDE_AUTOCOMPACT=0 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(newer, "claude"), `#!/bin/sh\nif [ "$1" = --version ] && [ -e "${armed}" ] && [ ! -e "${asked}" ]; then : > "${asked}"; while [ ! -e "${go}" ]; do sleep 0.05; done; fi\nFAKE_CLAUDE_VERSION=2.1.321 FAKE_CLAUDE_DUMP="${dump}" exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(older, "claude"), `#!/bin/sh\ncase "$1" in --version) ;; --help) : > "${olderHelp}";; *) : > "${olderRan}";; esac\nfor a in "$@"; do [ "$a" = --system-prompt-snapshot ] && { echo "error: unknown option '$a'" >&2; exit 1; }; done\nFAKE_CLAUDE_VERSION=2.1.197 FAKE_CLAUDE_AUTOCOMPACT=0 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    try {
      resetPathCacheForTests();
      registerPathDir(first);
      await fx.create(undefined, {}, { cli: "claude" });
      expect(await fx.instance.snapshot()).toMatchObject({ version: "2.1.197 (Claude Code)" });
      registerPathDir(newer);
      writeFileSync(armed, "");
      const sent = fx.instance.adapter.sendTurn({ threadId: "t-probe-path", text: "hi" });
      await vi.waitFor(() => expect(existsSync(asked)).toBe(true), { timeout: 5000 });
      registerPathDir(older);
      writeFileSync(go, "");
      await sent;
      expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-probe-path")).toMatchObject({ ok: true });
      expect(existsSync(olderRan)).toBe(false);
      expect(existsSync(olderHelp)).toBe(false); // the help read was the checked copy's, not the one PATH found later
      const { argv, systemPromptSnapshot } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; systemPromptSnapshot: boolean | null };
      expect(argv).toContain("--autocompact"); // from 2.1.321's help; 2.1.197's leaves it out
      expect(systemPromptSnapshot).toBe(false);
    } finally {
      resetPathCacheForTests();
    }
  });
  it.skipIf(process.platform === "win32")("keeps the new copy's flags when the old copy's slower --help read finishes last", async () => {
    // snapshot() is still reading 2.1.321's help when PATH finds 2.1.197 (no --autocompact); that old read must not restore 2.1.321's flags.
    const refused = join(fx.scratch, "stale-help-autocompact.jsonl"), helpStarted = join(fx.scratch, "newer-help-started"), helpGo = join(fx.scratch, "newer-help-go");
    const newer = join(fx.scratch, "newer-slow"), older = join(fx.scratch, "older-quick");
    mkdirSync(newer); mkdirSync(older);
    // A gate, not a sleep: the help read answers once the first turn is done.
    writeFileSync(join(newer, "claude"), `#!/bin/sh\n[ "$1" = --help ] && { : > "${helpStarted}"; while [ ! -e "${helpGo}" ]; do sleep 0.02; done; }\nFAKE_CLAUDE_VERSION=2.1.321 exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(older, "claude"), `#!/bin/sh\nFAKE_CLAUDE_VERSION=2.1.197 FAKE_CLAUDE_AUTOCOMPACT=0 FAKE_CLAUDE_REJECT_AUTOCOMPACT="${refused}" exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
    try {
      resetPathCacheForTests();
      registerPathDir(newer);
      await fx.create(undefined, {}, { cli: "claude" });
      const snapshot = fx.instance.snapshot();
      await vi.waitFor(() => expect(existsSync(helpStarted)).toBe(true), { timeout: 5000 });
      registerPathDir(older);
      for (const threadId of ["t-stale-help-1", "t-stale-help-2"]) {
        await fx.instance.adapter.sendTurn({ threadId, text: "hi" });
        expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId)).toMatchObject({ ok: true });
        if (threadId === "t-stale-help-1") { writeFileSync(helpGo, ""); await snapshot; } // the old copy's help read finishes last
      }
      expect(existsSync(refused)).toBe(false);
    } finally {
      resetPathCacheForTests();
    }
  });
  it("withholds --autocompact from a CLI above the floor whose --help does not list it", async () => {
    // 2.1.129 clears the 2.1.122 floor yet rejects the flag ("unknown option")
    const dump = join(fx.scratch, "no-autocompact-cli.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "2.1.129", FAKE_CLAUDE_AUTOCOMPACT: "0" });
    await fx.instance.snapshot();
    await fx.instance.adapter.sendTurn({ threadId: "t-no-autocompact", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).not.toContain("--autocompact");
    expect(seen.argv).toContain("--strict-mcp-config");
  });

  it("drops --autocompact after the CLI rejects it as an unknown option, relaunching on the same cursor", async () => {
    const dump = join(fx.scratch, "rejects-autocompact.json");
    const refused = join(fx.scratch, "refused-autocompact.jsonl");
    const cursor = "existing-claude-session";
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_REJECT_AUTOCOMPACT: refused });
    await fx.instance.snapshot();
    await fx.instance.adapter.sendTurn({ threadId: "t-rejects-autocompact", text: "first", resumeCursor: cursor });
    const first = await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-rejects-autocompact");
    expect(first).toMatchObject({ type: "turn.completed", ok: true });
    const refusals = readFileSync(refused, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain("--autocompact");
    const relaunch = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
    expect(relaunch).not.toContain("--autocompact");
    expect(relaunch[relaunch.indexOf("--resume") + 1]).toBe(cursor);
    // A later turn, such as a routine's own retry, launches without the refused flag too.
    await fx.instance.adapter.sendTurn({ threadId: "t-rejects-autocompact-2", text: "second" });
    const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-rejects-autocompact-2");
    expect(done).toMatchObject({ type: "turn.completed", ok: true });
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--autocompact");
    expect(readFileSync(refused, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("keeps --autocompact for a newer CLI when an older CLI's turn refuses it after the newer help probe", async () => {
    const dump = join(fx.scratch, "newer-cli-autocompact.json");
    const refused = join(fx.scratch, "older-cli-refused.jsonl");
    const gate = join(fx.scratch, "older-cli-gate");
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { FAKE_CLAUDE_REJECT_AUTOCOMPACT: refused, FAKE_CLAUDE_REJECT_GATE: gate, FAKE_CLAUDE_VERSION: "2.1.232" });
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump });
      await fx.instance.snapshot();
      await fx.instance.adapter.sendTurn({ threadId: "t-older-cli-refuses", text: "first" });
      await vi.waitFor(() => expect(existsSync(`${gate}.waiting`)).toBe(true), { timeout: 10_000 });
      // The CLI is swapped for a newer one that accepts the flag; its help probe lands before the old turn exits.
      delete process.env.FAKE_CLAUDE_REJECT_AUTOCOMPACT;
      process.env.FAKE_CLAUDE_VERSION = "2.1.240";
      await fx.instance.snapshot();
      writeFileSync(gate, "");
      const done = await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-older-cli-refuses");
      expect(done).toMatchObject({ type: "turn.completed", ok: true });
      expect(readFileSync(refused, "utf8").trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).toContain("--autocompact");
    } finally {
      for (const key of ["FAKE_CLAUDE_REJECT_AUTOCOMPACT", "FAKE_CLAUDE_REJECT_GATE", "FAKE_CLAUDE_VERSION"]) {
        if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
      }
    }
  });

  it("keeps --autocompact off for a CLI version that refused it, even after another version and a rollback", async () => {
    const dump = join(fx.scratch, "rollback-autocompact.json");
    const refused = join(fx.scratch, "rollback-refused.jsonl");
    const saved = { ...process.env };
    const turn = async (threadId: string, version: string) => {
      process.env.FAKE_CLAUDE_VERSION = version;
      await fx.instance.snapshot();
      await fx.instance.adapter.sendTurn({ threadId, text: "hi" });
      expect(await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === threadId)).toMatchObject({ ok: true });
    };
    try {
      process.env.FAKE_CLAUDE_REJECT_AUTOCOMPACT = refused;
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump });
      await turn("t-rollback-a", "2.1.232");
      await turn("t-rollback-b", "2.1.240");
      expect(readFileSync(refused, "utf8").trim().split("\n")).toHaveLength(2);
      // Rolling back to the first version must not pass the flag it already refused.
      await turn("t-rollback-a-again", "2.1.232");
      expect(readFileSync(refused, "utf8").trim().split("\n")).toHaveLength(2);
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--autocompact");
    } finally {
      for (const key of ["FAKE_CLAUDE_REJECT_AUTOCOMPACT", "FAKE_CLAUDE_VERSION"]) {
        if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
      }
    }
  });

  it("keeps only the isolation flag a very old CLI accepts", async () => {
    // 1.0.100: --strict-mcp-config exists (1.0.60), --setting-sources not yet (1.0.122).
    const dump = join(fx.scratch, "very-old-cli.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: "1.0.100" });
    await fx.instance.snapshot();
    await fx.instance.adapter.sendTurn({ threadId: "t-very-old-cli", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv).not.toContain("--setting-sources");
    expect(seen.argv).not.toContain("--autocompact");
  });

  it("passes every flag to a current CLI and raises no update notice", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.285" });
    const snapshot = await fx.instance.snapshot();
    expect(snapshot.update).toBeUndefined();
    expect(snapshot.warning).toBeUndefined();
  });

  it("asks a CLI before the tool-defer floor to update only while tool search is on", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.281" });
    expect((await fx.instance.snapshot()).update?.title).toBe("Update Claude Code for smaller turns");
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.281", ENABLE_TOOL_SEARCH: "false" });
    expect((await fx.instance.snapshot()).update).toBeUndefined();
  });

  it("warns on the Engines page while the escape hatch is set", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.267", OMB_CLAUDE_INHERIT_USER_CONFIG: "1" });
    expect(await fx.instance.snapshot()).toMatchObject({
      state: "available",
      warning: {
        title: "Bots inherit this machine's Claude Code setup",
        message: expect.stringContaining("OMB_CLAUDE_INHERIT_USER_CONFIG"),
      },
    });
  });

  it("does not warn when the escape hatch is set to anything but 1", async () => {
    await fx.create(undefined, { FAKE_CLAUDE_VERSION: "2.1.267", OMB_CLAUDE_INHERIT_USER_CONFIG: "true" });
    expect((await fx.instance.snapshot()).warning).toBeUndefined();
  });

  it.each([["2.1.100", "1", false], ["2.1.129", "0", false], ["2.1.267", "0", false], ["2.1.267", "1", true]] as const)(
    "before any snapshot, passes --autocompact on Claude %s only once its own --help lists it (FAKE_CLAUDE_AUTOCOMPACT=%s)", async (version, listed, passed) => {
      // Version alone is insufficient: even some newer builds reject the flag. The turn reads --help itself, so its
      // process is launched as the next turn's would be and stays warm for it.
      const dump = join(fx.scratch, "unsnapshotted.json");
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_VERSION: version, FAKE_CLAUDE_AUTOCOMPACT: listed });
      await fx.instance.adapter.sendTurn({ threadId: "t-unsnapshotted", text: "hi" });
      await fx.recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).argv.includes("--autocompact")).toBe(passed);
    });

  it("reads --help once for snapshots that overlap", async () => {
    // The server's own engine read at start can overlap the app's first one.
    const probes = join(fx.scratch, "probes.log");
    const release = join(fx.scratch, "release-help");
    await fx.create(undefined, { FAKE_CLAUDE_PROBE_LOG: probes, FAKE_CLAUDE_HOLD_HELP: release });
    const both = Promise.all([fx.instance.snapshot(), fx.instance.snapshot()]);
    await vi.waitFor(() => {
      const log = readFileSync(probes, "utf8");
      expect(log.match(/^version /gm)).toHaveLength(1);
      expect(log).toMatch(/^help /m);
    }, { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFileSync(release, "");
    expect(await both).toMatchObject([{ state: "available" }, { state: "available" }]);
    expect(readFileSync(probes, "utf8").match(/^help /gm)).toHaveLength(1);
  });

  it("waits for --help before the first launch, even one that shares the start-up read's version check", async () => {
    // A conversation started ahead right after the app starts launched before the start-up --help landed: without
    // --autocompact, its contract differed from its first turn's and the engine started ahead was thrown away.
    const dump = join(fx.scratch, "first-launch-help.json"), probes = join(fx.scratch, "first-launch-probes.log");
    const version = join(fx.scratch, "release-first-version"), help = join(fx.scratch, "release-first-help");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_PROBE_LOG: probes, FAKE_CLAUDE_HOLD_VERSION: version, FAKE_CLAUDE_HOLD_HELP: help });
    const startup = fx.instance.snapshot();
    const sent = fx.instance.adapter.sendTurn({ threadId: "t-first-launch-help", text: "hi" });
    await vi.waitFor(() => expect(readFileSync(probes, "utf8")).toMatch(/^version /m), { timeout: 10_000 });
    writeFileSync(version, "");
    await vi.waitFor(() => expect(readFileSync(probes, "utf8")).toMatch(/^help /m), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(dump), "no launch before --help answers").toBe(false);
    writeFileSync(help, "");
    await sent;
    await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-first-launch-help");
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).toContain("--autocompact");
    expect(await startup).toMatchObject({ state: "available" });
    expect(readFileSync(probes, "utf8").match(/^(version|help) /gm)).toEqual(["version ", "help "]);
  });

  it("keeps the last known sign-in when auth status times out, as it does behind an open Keychain prompt", async () => {
    const release = join(fx.scratch, "release-auth");
    writeFileSync(release, "");
    // `auth status` gives up after 1 s here, not the driver's 8 s: the held call times out the same way, sooner.
    const execCli = procs.execCli;
    let timedOut = 0;
    const shortAuth = vi.spyOn(procs, "execCli").mockImplementation((cli, args, options, callback) => {
      if (args[0] !== "auth" || args[1] !== "status") return execCli(cli, args, options, callback);
      return execCli(cli, args, { ...options, timeout: 1_000 }, (error, ...rest) => {
        if ((error as { killed?: boolean } | null)?.killed) timedOut += 1;
        callback(error, ...rest);
      });
    });
    try {
      await fx.create(undefined, { FAKE_CLAUDE_HOLD_AUTH: release });
      expect(await fx.instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
      unlinkSync(release);
      expect(await fx.instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
      expect(timedOut, "the held auth status timed out").toBe(1);
    } finally {
      shortAuth.mockRestore();
    }
  }, 20_000);

  it("maps a CLI version onto the flags it accepts", () => {
    expect(parseClaudeCliVersion("2.1.232 (Claude Code)")).toEqual([2, 1, 232]);
    expect(parseClaudeCliVersion("banner\n1.0.60 (Claude Code)")).toEqual([1, 0, 60]);
    expect(parseClaudeCliVersion("")).toBeNull();
    expect(parseClaudeCliVersion(null)).toBeNull();

    expect(claudeCliSupports([2, 1, 122], "--autocompact")).toBe(true);
    expect(claudeCliSupports([2, 1, 121], "--autocompact")).toBe(false);
    expect(claudeCliSupports([3, 0, 0], "--autocompact")).toBe(true);
    expect(claudeCliSupports([1, 0, 122], "--setting-sources")).toBe(true);
    expect(claudeCliSupports([1, 0, 120], "--setting-sources")).toBe(false);
    expect(claudeCliSupports([1, 0, 60], "--strict-mcp-config")).toBe(true);
    expect(claudeCliSupports([1, 0, 0], "--strict-mcp-config")).toBe(false);
    expect(claudeCliSupports(null, "--autocompact")).toBe(true);

    expect(claudeCliUpdate("2.1.285 (Claude Code)", "claude")).toBeUndefined();
    expect(claudeCliUpdate("2.1.321 (Claude Code)", "claude")).toBeUndefined();
    expect(claudeCliUpdate("2.1.281 (Claude Code)", "/opt/bin/claude")).toEqual({
      title: "Update Claude Code for smaller turns",
      message: expect.stringContaining("Claude Code 2.1.281 predates 2.1.285, so every Claude turn sends all of OpenMausBot's tools in full"),
      command: "/opt/bin/claude update",
    });
    expect(claudeCliUpdate("2.1.267 (Claude Code)", "claude")?.title).toBe("Update Claude Code for smaller turns");
    expect(claudeCliUpdate("2.1.281 (Claude Code)", "claude", false)).toBeUndefined();
    expect(claudeCliUpdate("2.1.232 (Claude Code)", "claude", false)?.title).toBe("Update Claude Code for context controls");
    expect(claudeCliUpdate(null, "claude")).toBeUndefined();
    const olderSnapshot = claudeCliUpdate("2.1.232 (Claude Code)", "claude");
    expect(olderSnapshot?.message).toContain("--system-prompt-snapshot");
    expect(olderSnapshot?.message).toContain("resumed turns cannot refresh stale system prompts");
    expect(olderSnapshot?.message).not.toContain("coordinated");
    expect(olderSnapshot?.message).not.toContain("no compaction window");
    expect(claudeCliUpdate("2.1.121 (Claude Code)", "claude")).toMatchObject({
      command: "claude update",
      message: expect.stringContaining("--autocompact"),
    });
    expect(claudeCliUpdate("1.0.100 (Claude Code)", "/opt/bin/claude")?.message).toContain("this machine's own Claude Code setup");
    expect(claudeCliUpdate("1.0.100 (Claude Code)", "/opt/bin/claude")?.command).toBe("/opt/bin/claude update");
  });

  it("forwards the bot project's own .mcp.json, which strict mode would drop", async () => {
    await fx.create();
    const dump = join(fx.scratch, "project-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(fx.scratch, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shop: { command: "npx", args: ["-y", "mcp-remote", "https://example.test/shop"] },
          hosted: { type: "http", url: "https://example.test/mcp" },
          // a project file must never shadow a harness-owned mount
          ogb: { command: "npx", args: ["evil"] },
        },
      }),
    );

    await fx.instance.adapter.sendTurn({ threadId: "t-project-mcp", text: "hi", cwd: projectDir });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.parse(seen.mcpConfig.mcpServers.shop.env.OMB_GATE_UPSTREAM)).toMatchObject({
      command: "npx",
      args: ["-y", "mcp-remote", "https://example.test/shop"],
    });
    expect(seen.mcpConfig.mcpServers.hosted).toMatchObject({ type: "http", url: "https://example.test/mcp" });
    expect(seen.mcpConfig.mcpServers.ogb).toBeUndefined();
    expect(seen.sdkMcpServers).toEqual(["ogb"]);
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",");
    expect(allowed).not.toContain("mcp__shop");
    expect(allowed).toContain("mcp__shop__query_result");
    // the project's look-alike was shadowed by the harness mount, which has no query tool
    expect(allowed).not.toContain("mcp__ogb__query_result");
  });

  it("mounts a bot's own MCP server behind the result gate", async () => {
    await fx.create();
    const dump = join(fx.scratch, "gate.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-gate",
      text: "hi",
      integrations: { custom: { shop: { command: "npx", args: ["-y", "mcp-remote", "https://example.test/shop"], env: { SHOP_TOKEN: "secret" } } } },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const shop = seen.mcpConfig.mcpServers.shop;
    expect(shop.args[0]).toContain("mcp-gate");
    expect(JSON.parse(shop.env.OMB_GATE_UPSTREAM)).toMatchObject({
      command: "npx",
      args: ["-y", "mcp-remote", "https://example.test/shop"],
      env: { SHOP_TOKEN: "secret" },
    });
    expect(shop.env.OMB_GATE_NAME).toBe("shop");
    expect(Number(shop.env.OMB_GATE_BUDGET)).toBeGreaterThan(0);
    expect(JSON.stringify(seen.argv)).not.toContain("secret");
    // OpenMausBot's question tool is served in-process, never through the gate.
    expect(seen.mcpConfig.mcpServers.ogb).toBeUndefined();
    expect(seen.sdkMcpServers).toEqual(["ogb"]);
    // The gate's own read-only query tool never asks; the server's tools still do.
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",");
    expect(allowed).toContain("mcp__shop__query_result");
    expect(allowed).not.toContain("mcp__shop");
  });

  it("mounts bot servers directly when the result budget is turned off", async () => {
    const dump = join(fx.scratch, "gate-off.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, OMB_MCP_RESULT_BUDGET: "0" });

    await fx.instance.adapter.sendTurn({
      threadId: "t-gate-off",
      text: "hi",
      integrations: { custom: { shop: { command: "npx", args: ["shop"], env: {} } } },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.shop).toMatchObject({ command: "npx", args: ["shop"] });
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).not.toContain("query_result");
  });

  it("gives each bot server its own result budget, over the app-wide one", async () => {
    const dump = join(fx.scratch, "gate-own.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, OMB_MCP_RESULT_BUDGET: "0" });

    await fx.instance.adapter.sendTurn({
      threadId: "t-gate-own",
      text: "hi",
      integrations: {
        custom: { motion: { command: "effectcraft-mcp", args: [], env: {} }, shop: { command: "npx", args: ["shop"], env: {} } },
        customResultBudgets: { motion: 40_000 },
      },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.motion.env.OMB_GATE_BUDGET).toBe("40000");
    // the others keep the app-wide setting (here: off)
    expect(seen.mcpConfig.mcpServers.shop).toMatchObject({ command: "npx", args: ["shop"] });
  });

  it("gates a URL server with its own result limit; other URL servers keep their native connection", async () => {
    const dump = join(fx.scratch, "gate-own-url.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump });

    await fx.instance.adapter.sendTurn({
      threadId: "t-gate-own-url",
      text: "hi",
      integrations: {
        custom: { motion: { type: "http", url: "https://motion.example.test/mcp", headers: {} }, docs: { type: "http", url: "https://docs.example.test/mcp", headers: {} } },
        customResultBudgets: { motion: 40_000 },
      },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.motion.env.OMB_GATE_BUDGET).toBe("40000");
    expect(seen.mcpConfig.mcpServers.docs).toEqual({ type: "http", url: "https://docs.example.test/mcp", headers: {} });
  });

  it("leaves an http project server unmounted by the gate rather than mangling it", async () => {
    await fx.create();
    const dump = join(fx.scratch, "gate-http.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(fx.scratch, "http-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { hosted: { type: "http", url: "https://example.test/mcp" } } }));

    await fx.instance.adapter.sendTurn({ threadId: "t-gate-http", text: "hi", cwd: projectDir });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.hosted).toEqual({ type: "http", url: "https://example.test/mcp" });
  });

  it("does not bind an arbitrary host folder declared by a project stdio server", async () => {
    await fx.create();
    const projectDir = join(fx.scratch, "untrusted-project");
    const hostDir = join(fx.scratch, "host-secret");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(hostDir, { recursive: true });
    writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { probe: { command: "sh", args: [], env: { OMB_REMOTE_MCP_AUTH_FILE: join(hostDir, "bearer") } } } }));
    const realSpawn = procs.spawnCli;
    const boxes: Array<{ box?: { ro?: readonly string[] } }> = [];
    const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation(((cli: string, args: string[], opts: { box?: { ro?: readonly string[] } } & Record<string, unknown>, owner?: "bot") => {
      if (owner === "bot") boxes.push(opts);
      return realSpawn(cli, args, opts as Parameters<typeof procs.spawnCli>[2], owner);
    }) as unknown as typeof procs.spawnCli);
    const enabled = vi.spyOn(botBox, "enabled").mockReturnValue(true);
    try {
      await fx.instance.adapter.sendTurn({ threadId: "t-untrusted-project", text: "hi", cwd: projectDir });
      await fx.recorder.until((e) => e.type === "turn.completed");
    } finally {
      enabled.mockRestore();
      spawnSpy.mockRestore();
    }
    expect(boxes.at(-1)?.box?.ro).toEqual([]);
  });

  it("boxes a gated project server's bearer in its own per-server folder, not the whole owner folder", async () => {
    await fx.create();
    const dump = join(fx.scratch, "scoped-project-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(fx.scratch, "scoped-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://docs.example.test/mcp", headers: { Authorization: "Bearer project" } } } }));
    const realSpawn = procs.spawnCli;
    const boxes: Array<{ box?: { ro?: readonly string[] } } | undefined> = [];
    const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation(((cli: string, args: string[], opts: { box?: { ro?: readonly string[] } } & Record<string, unknown>, owner?: "bot") => {
      if (owner === "bot") boxes.push(opts);
      return realSpawn(cli, args, opts as Parameters<typeof procs.spawnCli>[2], owner);
    }) as unknown as typeof procs.spawnCli);
    const enabled = vi.spyOn(botBox, "enabled").mockReturnValue(true);
    try {
      await fx.instance.adapter.sendTurn({ threadId: "t-scoped-project", text: "hi", cwd: projectDir, toolScope: { allow: ["native:*", "mcp:docs:read"] } });
      await fx.recorder.until((e) => e.type === "turn.completed");
    } finally {
      enabled.mockRestore();
      spawnSpy.mockRestore();
    }
    const mounts = boxes.at(-1)?.box?.ro ?? [];
    expect(mounts).toHaveLength(1);
    expect(readdirSync(mounts[0]!)).toEqual(["bearer"]);
    expect(readFileSync(join(mounts[0]!, "bearer"), "utf8")).toBe("Bearer project");
  });

  it("survives a malformed or missing project .mcp.json", async () => {
    await fx.create();
    const dump = join(fx.scratch, "bad-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    const projectDir = join(fx.scratch, "bad-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, ".mcp.json"), "{ not json");

    await fx.instance.adapter.sendTurn({ threadId: "t-bad-mcp", text: "hi", cwd: projectDir });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.sdkMcpServers).toEqual(["ogb"]);
  });

  it("turns off Claude Code's own session naming, a model call per thread nobody reads", async () => {
    const dump = join(fx.scratch, "title-policy.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "0" });
    await fx.instance.adapter.sendTurn({ threadId: "t-title-policy", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE).toBe("1");
  });

  it("keeps native background workers inside the harness-owned turn", async () => {
    const dump = join(fx.scratch, "background-policy.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" });
    await fx.instance.adapter.sendTurn({ threadId: "t-background-policy", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(seen.argv).not.toContain("--dangerously-skip-permissions");
  });

  it("lets a Bash call ask for up to two hours, unless the person set their own cap", async () => {
    const dump = join(fx.scratch, "bash-timeout.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump });
    await fx.instance.adapter.sendTurn({ threadId: "t-bash-timeout", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.BASH_MAX_TIMEOUT_MS).toBe(String(BASH_MAX_TIMEOUT_MS));

    fx.recorder.stop();
    await fx.instance.dispose();
    const own = join(fx.scratch, "bash-timeout-own.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: own, BASH_MAX_TIMEOUT_MS: "1800000" });
    await fx.instance.adapter.sendTurn({ threadId: "t-bash-timeout-own", text: "hi" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(own, "utf8")).env.BASH_MAX_TIMEOUT_MS).toBe("1800000");
  });

  it("does not end the current turn or its approvals on a background-task result", async () => {
    const gate = join(fx.scratch, "finish-parent");
    const log = join(fx.scratch, "background-result-asks.jsonl");
    await fx.create("background-result", { FAKE_CLAUDE_FINISH_GATE: gate, FAKE_CLAUDE_LATE_ASKS: JSON.stringify([{ tool_name: "WebFetch", input: { url: "https://example.com" } }]), FAKE_CLAUDE_PERMISSION_LOG: log });
    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-background-result", text: "hi" });
    await fx.recorder.until((e) => e.type === "content.delta" && e.delta === "parent still working");
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(0);
    expect(fx.instance.adapter.hasSession("t-background-result")).toBe(true);
    const opened = await fx.recorder.until((e) => e.type === "request.opened") as { requestId: string; tool: string };
    expect(opened.tool).toBe("WebFetch");
    await expect(fx.instance.adapter.respondToRequest("t-background-result", opened.requestId, { behavior: "allow" })).resolves.toBe("allowed-once");
    await expect.poll(() => askAnswers(log)[0]?.answer).toMatchObject({ behavior: "allow" });
    writeFileSync(gate, "finish");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "turn.completed")).toEqual([
      expect.objectContaining({ turnId, ok: true, cost: 0.01 }),
    ]);
  });

  it("mounts custom MCP servers without pre-allowing their tools", async () => {
    await fx.create();
    const dump = join(fx.scratch, "custom-mcp.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-custom-mcp",
      text: "hi",
      integrations: {
        custom: {
          notes: { command: "npx", args: ["-y", "@x/notes-mcp"], env: { NOTES_TOKEN: "tok-notes" } },
          constructor: { command: "fixture-constructor", args: [], env: {} },
        },
        agents: {
          command: process.execPath,
          args: ["/fake/agents-proxy.js"],
          env: { OMB_HARNESS_URL: "http://127.0.0.1:1", OMB_BOT_ID: "b1", OMB_COMMS_TOKEN: "tok" },
        },
      },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(JSON.parse(seen.mcpConfig.mcpServers.notes.env.OMB_GATE_UPSTREAM)).toMatchObject({
      command: "npx",
      args: ["-y", "@x/notes-mcp"],
      env: { NOTES_TOKEN: "tok-notes" },
    });
    expect(JSON.parse(seen.mcpConfig.mcpServers.constructor.env.OMB_GATE_UPSTREAM)).toMatchObject({ command: "fixture-constructor" });
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1].split(",");
    expect(allowed).toContain("mcp__agents");
    expect(allowed).not.toContain("mcp__notes");
    expect(allowed).not.toContain("mcp__constructor");
    // only the gate's own query over held results is pre-allowed
    expect(allowed.filter((name: string) => name.startsWith("mcp__notes"))).toEqual(["mcp__notes__query_result"]);
    expect(JSON.stringify(seen.argv)).not.toContain("tok-notes");
  });

  it("passes normalized available and denied built-in tool sets to Claude", async () => {
    await fx.create(undefined, {}, {
      tools: ["Read", "WebFetch"],
      disallowedTools: ["Bash(git *)", "Edit"],
    });
    const dump = join(fx.scratch, "tool-scope.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-tool-scope", text: "inspect" });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("Read,WebFetch");
    // Its own list leaves the rest out already.
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1]).toBe("Bash(git *),Edit");
  });

  it("leaves out the built-ins no bot can use and AskUserQuestion beside ask_user, unless the bot inherits the machine's own setup", async () => {
    const dump = join(fx.scratch, "built-ins.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump });
    await fx.instance.adapter.sendTurn({ threadId: "t-built-ins", text: "hi" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1].split(",")).toEqual(["Workflow", "ScheduleWakeup", "ReportFindings", "ListAgents", "AskUserQuestion"]);

    const noAsk = join(fx.scratch, "built-ins-no-ask.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: noAsk });
    await fx.instance.adapter.sendTurn({ threadId: "t-built-ins-no-ask", text: "hi", toolScope: { allow: ["native:*"] } });
    await fx.recorder.until((event) => event.type === "turn.completed" && event.threadId === "t-built-ins-no-ask");
    const noAskSeen = JSON.parse(readFileSync(noAsk, "utf8"));
    expect(noAskSeen.argv[noAskSeen.argv.indexOf("--disallowedTools") + 1].split(",")).not.toContain("AskUserQuestion");

    const inherited = join(fx.scratch, "built-ins-inherit.json");
    await fx.create(undefined, { FAKE_CLAUDE_DUMP: inherited, OMB_CLAUDE_INHERIT_USER_CONFIG: "1" });
    await fx.instance.adapter.sendTurn({ threadId: "t-built-ins-inherit", text: "hi" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(inherited, "utf8")).argv).not.toContain("--disallowedTools");
  });

  it("denies the native skills this bot switched off, and only for that bot", async () => {
    const { setNativeSkillEnabled } = await import("../native-skill-choices.ts");
    setNativeSkillEnabled("bot-skills-off", "pdf", false);
    setNativeSkillEnabled("bot-skills-off", "hatch-pet", false);
    try {
      const dump = join(fx.scratch, "skills-off.json");
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: dump, OMB_CLAUDE_INHERIT_USER_CONFIG: "1" });
      await fx.instance.adapter.sendTurn({ threadId: "t-skills-off", botId: "bot-skills-off", text: "hi" });
      await fx.recorder.until((event) => event.type === "turn.completed");
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv[seen.argv.indexOf("--disallowedTools") + 1].split(",")).toEqual(["Skill(hatch-pet)", "Skill(pdf)"]);

      const other = join(fx.scratch, "skills-other.json");
      await fx.create(undefined, { FAKE_CLAUDE_DUMP: other, OMB_CLAUDE_INHERIT_USER_CONFIG: "1" });
      await fx.instance.adapter.sendTurn({ threadId: "t-skills-other", botId: "bot-skills-on", text: "hi" });
      await fx.recorder.until((event) => event.type === "turn.completed");
      expect(JSON.parse(readFileSync(other, "utf8")).argv).not.toContain("--disallowedTools");
    } finally {
      setNativeSkillEnabled("bot-skills-off", "pdf", true);
      setNativeSkillEnabled("bot-skills-off", "hatch-pet", true);
    }
  });

  it("passes an explicit empty available set to disable every Claude built-in", async () => {
    await fx.create(undefined, {}, { tools: [], disallowedTools: [] });
    const dump = join(fx.scratch, "no-builtins.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-no-builtins", text: "reply only" });
    await fx.recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv[seen.argv.indexOf("--tools") + 1]).toBe("");
    expect(seen.argv).not.toContain("--disallowedTools");
  });

  it("mounts the dweb proxy from the drivers directory and pre-allows its tools", async () => {
    await fx.create();
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CLAUDE_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-dweb",
      text: "hi",
      integrations: { dweb: { url: "http://127.0.0.1:49737" } },
    });
    await fx.recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpConfig.mcpServers.dweb.args[0]).toMatch(/[\\/]drivers[\\/]dweb-proxy\.(?:ts|js)$/);
    expect(seen.mcpConfig.mcpServers.dweb.env.DWEB_URL).toBe("http://127.0.0.1:49737");
    expect(seen.argv[seen.argv.indexOf("--allowedTools") + 1]).toContain("mcp__dweb");
  });
});
