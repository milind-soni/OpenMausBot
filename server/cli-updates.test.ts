import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CLI_UPDATE_CHECK_EVERY_MS, CLI_UPDATE_OPEN_FLOOR_MS, CLI_UPDATE_SHOW_DONE_MS, MAX_REGISTRY_BODY_BYTES,
  cliInstallOf, cliPlans, cliVersionOf, createCliUpdates, createUpdateLock, npmRegistryLatest,
  type CliInstanceFacts, type CliPlan, type InstallFacts, type RunResult, type UpdateLock,
} from "./cli-updates.ts";
import { createEngineGate } from "./engine-gate.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";

const CLAUDE: CliPlan = { driverKind: "claudeAgent", name: "Claude Code", cli: "claude", npm: "@anthropic-ai/claude-code", selfUpdate: ["update"], installer: "npm install -g @anthropic-ai/claude-code" };
const GEMINI: CliPlan = { driverKind: "geminiAgent", name: "Gemini CLI", cli: "gemini", npm: "@google/gemini-cli", installer: "npm install -g @google/gemini-cli" };
const COPILOT: CliPlan = { driverKind: "copilotAgent", name: "GitHub Copilot CLI", cli: "copilot", npm: "@github/copilot", programUpdate: ["--no-auto-update", "update"], installer: "npm install -g @github/copilot" };
const KIMI: CliPlan = { driverKind: "kimiAgent", name: "Kimi Code", cli: "kimi", npm: "@moonshot-ai/kimi-code", installer: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash" };

function facts(over: Partial<InstallFacts> & { files?: string[]; readOnly?: string[] } = {}): InstallFacts {
  const files = new Set(over.files ?? ["/opt/homebrew/bin/npm", "/opt/homebrew/bin/brew", "/usr/local/bin/brew"]);
  return {
    platform: over.platform ?? "darwin",
    appRoot: over.appRoot ?? "/data/tools",
    exists: over.exists ?? ((path) => files.has(path)),
    writable: over.writable ?? ((path) => !(over.readOnly ?? []).some((dir) => path.startsWith(dir))),
  };
}

describe("cliVersionOf", () => {
  it("reads the version each CLI prints", () => {
    expect(cliVersionOf("2.1.232 (Claude Code)")).toBe("2.1.232");
    expect(cliVersionOf("codex-cli 0.167.0\n")).toBe("0.167.0");
    expect(cliVersionOf("v1.19.4")).toBe("1.19.4");
    expect(cliVersionOf("kimi, version 2.5.2")).toBe("2.5.2");
    expect(cliVersionOf("dsh 0.2.2-rc.1")).toBe("0.2.2-rc.1");
    expect(cliVersionOf("gemini")).toBeNull();
    expect(cliVersionOf("1.2")).toBeNull();
    expect(cliVersionOf(undefined)).toBeNull();
  });
});

describe("cliPlans", () => {
  it("covers the separately installed CLIs with a release feed, and never the app's own runtimes or bundled engines", () => {
    const plans = new Map(cliPlans(BUILT_IN_DRIVERS, "darwin").map((plan) => [plan.driverKind, plan]));
    expect(plans.get("claudeAgent")).toMatchObject({ npm: "@anthropic-ai/claude-code", selfUpdate: ["update"] });
    expect(plans.get("codex")).toMatchObject({ npm: "@openai/codex", selfUpdate: ["update"] });
    expect(plans.get("opencodeGo")).toMatchObject({ npm: "@opencode/cli", formerNpm: ["opencode-ai"] });
    expect(plans.get("opencodeGo")?.selfUpdate).toBeUndefined();
    expect(plans.get("geminiAgent")).toMatchObject({ npm: "@google/gemini-cli" });
    expect(plans.get("geminiAgent")?.selfUpdate).toBeUndefined();
    expect(plans.get("qwenAgent")).toMatchObject({ npm: "@qwen-code/qwen-code" });
    expect(plans.get("kimiAgent")).toMatchObject({ npm: "@moonshot-ai/kimi-code" });
    expect(plans.get("copilotAgent")).toEqual(COPILOT);
    for (const absent of ["antigravityAgent", "grokBuild", "droidAgent", "openai-compat"]) expect(plans.has(absent), absent).toBe(false);
  });
});

describe("cliInstallOf", () => {
  it("runs a CLI's own update command, whatever installed it", () => {
    expect(cliInstallOf(CLAUDE, "/Users/a/.local/bin/claude", "/Users/a/.local/share/claude/versions/2.1.300", false, facts()))
      .toEqual({ kind: "self", program: "/Users/a/.local/bin/claude", args: ["update"], command: "claude update" });
  });

  it("updates npm's global copy into the prefix that holds it, with that prefix's npm", () => {
    expect(cliInstallOf(GEMINI, "/opt/homebrew/bin/gemini", "/opt/homebrew/lib/node_modules/@google/gemini-cli/dist/index.js", false, facts()))
      .toEqual({ kind: "npm", program: "/opt/homebrew/bin/npm", prefix: "/opt/homebrew", pkg: "@google/gemini-cli", command: "npm install -g @google/gemini-cli@latest" });
    expect(cliInstallOf(GEMINI, "/Users/a/.nvm/versions/node/v22.1.0/bin/gemini", "/Users/a/.nvm/versions/node/v22.1.0/lib/node_modules/@google/gemini-cli/dist/index.js", false, facts()))
      .toMatchObject({ kind: "npm", program: "npm", prefix: "/Users/a/.nvm/versions/node/v22.1.0" });
  });

  it("never needs sudo: a prefix this user can't write is the person's to update", () => {
    expect(cliInstallOf(GEMINI, "/usr/bin/gemini", "/usr/lib/node_modules/@google/gemini-cli/dist/index.js", false, facts({ readOnly: ["/usr/lib"] })))
      .toEqual({ kind: "manual", command: "npm install -g @google/gemini-cli@latest" });
  });

  it("finds npm's Windows shim beside its node_modules", () => {
    const windows = facts({ platform: "win32", files: ["C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@google\\gemini-cli", "C:\\Users\\a\\AppData\\Roaming\\npm\\npm.cmd"] });
    const shim = "C:\\Users\\a\\AppData\\Roaming\\npm\\gemini.cmd";
    expect(cliInstallOf(GEMINI, shim, shim, false, windows))
      .toEqual({ kind: "npm", program: "C:\\Users\\a\\AppData\\Roaming\\npm\\npm.cmd", prefix: "C:\\Users\\a\\AppData\\Roaming\\npm", pkg: "@google/gemini-cli", command: "npm.cmd install -g @google/gemini-cli@latest" });
  });

  it("upgrades a Homebrew cask with that Homebrew, and only shows the command for a formula, whose dependencies it would upgrade too", () => {
    // Homebrew's gemini-cli formula keeps an npm tree inside its keg; that tree is Homebrew's, not npm's global folder.
    expect(cliInstallOf(GEMINI, "/opt/homebrew/bin/gemini", "/opt/homebrew/Cellar/gemini-cli/0.66.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js", false, facts()))
      .toEqual({ kind: "manual", command: "brew upgrade gemini-cli" });
    expect(cliInstallOf(CLAUDE, "/opt/homebrew/bin/claude", "/opt/homebrew/Cellar/claude-code/2.1.290/libexec/lib/node_modules/@anthropic-ai/claude-code/cli.js", false, facts()))
      .toMatchObject({ kind: "self", command: "claude update", fallback: "brew upgrade claude-code" });
    expect(cliInstallOf(COPILOT, "/usr/local/bin/copilot", "/usr/local/Caskroom/copilot-cli/1.0.100/copilot", false, facts()))
      .toEqual({ kind: "brew", program: "/usr/local/bin/brew", name: "copilot-cli", command: "brew upgrade --cask copilot-cli" });
  });

  it("runs the update command of the vendor's own program, and leaves a package manager's copy to that manager", () => {
    const program = "/Users/a/.local/bin/copilot";
    expect(cliInstallOf(COPILOT, program, program, false, facts()))
      .toEqual({ kind: "self", program, args: ["--no-auto-update", "update"], command: "copilot --no-auto-update update" });
    expect(cliInstallOf(COPILOT, "/Users/a/builds/copilot", "/Users/a/builds/copilot", true, facts()))
      .toEqual({ kind: "manual", command: "/Users/a/builds/copilot --no-auto-update update" });
    expect(cliInstallOf(COPILOT, "/opt/homebrew/bin/copilot", "/opt/homebrew/lib/node_modules/@github/copilot/npm-loader.js", false, facts()))
      .toMatchObject({ kind: "npm", command: "npm install -g @github/copilot@latest" });
    expect(cliInstallOf(COPILOT, "/x/node_modules/.bin/copilot", "/x/node_modules/@github/copilot/npm-loader.js", false, facts()))
      .toEqual({ kind: "manual", command: "npm install -g @github/copilot@latest" });
  });

  it("only shows the command for package managers it does not run", () => {
    const at = (real: string) => cliInstallOf(GEMINI, "/x/gemini", real, false, facts());
    expect(at("/Users/a/.volta/tools/image/packages/@google/gemini-cli/lib/node_modules/@google/gemini-cli/dist/index.js")).toEqual({ kind: "manual", command: "volta install @google/gemini-cli@latest" });
    expect(at("/Users/a/Library/pnpm/global/5/node_modules/@google/gemini-cli/dist/index.js")).toEqual({ kind: "manual", command: "pnpm add -g @google/gemini-cli@latest" });
    expect(at("/Users/a/.bun/install/global/node_modules/@google/gemini-cli/dist/index.js")).toEqual({ kind: "manual", command: "bun add -g @google/gemini-cli@latest" });
  });

  it("updates a copy of an app's former npm package under that package's name", () => {
    const opencode: CliPlan = { driverKind: "opencodeGo", name: "OpenCode", cli: "opencode", npm: "@opencode/cli", formerNpm: ["opencode-ai"] };
    expect(cliInstallOf(opencode, "/opt/homebrew/bin/opencode", "/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode", false, facts()))
      .toMatchObject({ kind: "npm", pkg: "opencode-ai", command: "npm install -g opencode-ai@latest" });
    expect(cliInstallOf(opencode, "/opt/homebrew/bin/opencode", "/opt/homebrew/lib/node_modules/@opencode/cli/bin/opencode", false, facts()))
      .toMatchObject({ kind: "npm", pkg: "@opencode/cli" });
  });

  it("leaves the app's own copies to its engine updater", () => {
    expect(cliInstallOf(CLAUDE, "/data/tools/npm/bin/claude", "/data/tools/npm/lib/node_modules/@anthropic-ai/claude-code/cli.js", false, facts())).toEqual({ kind: "app" });
  });

  it("runs nothing for a path it can't attribute: the vendor's own installer, or the CLI's own update, to copy", () => {
    expect(cliInstallOf(KIMI, "/Users/a/.kimi-code/bin/kimi", "/Users/a/.kimi-code/bin/kimi", false, facts()))
      .toEqual({ kind: "manual", command: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash" });
    expect(cliInstallOf(GEMINI, "/opt/gemini/bin/gemini", "/opt/gemini/bin/gemini", false, facts()))
      .toEqual({ kind: "manual", command: "npm install -g @google/gemini-cli@latest" });
    expect(cliInstallOf(CLAUDE, "/Users/a/my builds/claude", "/Users/a/my builds/claude", true, facts()))
      .toEqual({ kind: "manual", command: '"/Users/a/my builds/claude" update' });
  });

  it("still runs a custom path's own update when a package manager owns that copy", () => {
    expect(cliInstallOf(CLAUDE, "/opt/homebrew/bin/claude", "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js", true, facts()))
      .toMatchObject({ kind: "self", program: "/opt/homebrew/bin/claude", command: "/opt/homebrew/bin/claude update", fallback: "npm install -g @anthropic-ai/claude-code@latest" });
  });
});

function harness(options: {
  busy?: () => string | null;
  lock?: UpdateLock;
  live?: Array<readonly string[]>;
  instances?: CliInstanceFacts[] | (() => CliInstanceFacts[]);
  latest?: (pkg: string) => Promise<string | null>;
  real?: string;
  run?: (program: string, args: readonly string[]) => Promise<RunResult>;
  disabled?: () => ReadonlySet<string>;
  stopping?: () => Promise<void>;
} = {}) {
  let clock = 1_000_000;
  const asked: string[] = [];
  const ran: Array<[string, readonly string[]]> = [];
  const stopped: string[][] = [];
  const gate = createEngineGate();
  let updated = 0;
  const updates = createCliUpdates({
    plans: [CLAUDE, GEMINI],
    instances: () => (typeof options.instances === "function" ? options.instances() : options.instances) ?? [
      { instanceId: "claude", driverKind: "claudeAgent", cli: "claude", version: "2.1.290 (Claude Code)" },
      { instanceId: "claude-work", driverKind: "claudeAgent", cli: "claude", version: "2.1.290 (Claude Code)" },
    ],
    latest: async (pkg) => {
      asked.push(pkg);
      return options.latest ? options.latest(pkg) : "2.1.300";
    },
    locate: (cli) => ({ found: `/Users/a/.local/bin/${cli}`, real: options.real ?? `/Users/a/.local/share/${cli}/versions/2.1.290` }),
    facts: facts(),
    run: async (program, args) => {
      ran.push([program, args]);
      return options.run ? options.run(program, args) : { ok: true, output: args[0] === "--version" ? "2.1.300 (Claude Code)" : "" };
    },
    updated: () => { updated += 1; },
    busy: () => options.busy?.() ?? null,
    stop: async (ids) => { stopped.push([...ids]); options.live?.splice(0); await options.stopping?.(); },
    liveCommands: () => options.live ?? [],
    gate,
    lock: options.lock ?? createUpdateLock(),
    sleep: () => new Promise((done) => setTimeout(done, 1)),
    now: () => clock,
    ...(options.disabled ? { disabled: options.disabled } : {}),
  });
  return { updates, asked, ran, stopped, gate, updated: () => updated, tick: (ms: number) => { clock += ms; } };
}

describe("createCliUpdates", () => {
  it("settles a queued update without running it once its AI is disabled", async () => {
    const lock = createUpdateLock();
    const off = new Set<string>();
    const { updates, ran } = harness({ lock, disabled: () => off });
    const [row] = await updates.rows();
    let release!: () => void;
    const ahead = lock.run(() => new Promise<void>((done) => { release = done; }));
    expect(await updates.start(row!.key)).toMatchObject({ state: "waiting" });
    off.add("claudeAgent");
    release();
    await ahead;
    await updates.settled();
    expect(ran).toEqual([]);
    expect(await updates.rows()).toEqual([]);
  });

  it("offers no update for an AI disabled while the registry was being asked", async () => {
    const off = new Set<string>();
    const { updates } = harness({ disabled: () => off, latest: async () => { off.add("claudeAgent"); return "2.1.300"; } });
    expect(await updates.rows({ fresh: true })).toEqual([]);
  });

  it("runs no command once its AI is disabled while the update closes its processes", async () => {
    const off = new Set<string>();
    let resume!: () => void;
    const { updates, ran, stopped } = harness({ disabled: () => off, stopping: () => new Promise<void>((done) => { resume = done; }) });
    const [row] = await updates.rows();
    await updates.start(row!.key);
    await vi.waitFor(() => expect(stopped).toHaveLength(1));
    off.add("claudeAgent");
    resume();
    await updates.settled();
    expect(ran).toEqual([]);
  });

  it("offers one update per executable, for every account that runs it", async () => {
    const { updates } = harness();
    expect(await updates.rows()).toEqual([expect.objectContaining({
      driverKind: "claudeAgent", name: "Claude Code", instanceIds: ["claude", "claude-work"], current: "2.1.290", latest: "2.1.300",
      state: "available", command: "claude update",
    })]);
  });

  it("offers nothing when the installed version is current, newer, or unknown, or the registry is unreachable", async () => {
    expect(await harness({ latest: async () => "2.1.290" }).updates.rows()).toEqual([]);
    expect(await harness({ latest: async () => "2.1.200" }).updates.rows()).toEqual([]);
    expect(await harness({ latest: async () => null }).updates.rows()).toEqual([]);
    expect(await harness({ latest: async () => { throw new Error("offline"); } }).updates.rows()).toEqual([]);
    expect(await harness({ instances: [{ instanceId: "claude", driverKind: "claudeAgent", cli: "claude", version: null }] }).updates.rows()).toEqual([]);
    expect(await harness({ instances: [{ instanceId: "x", driverKind: "codex", cli: "codex", version: "0.1.0" }] }).updates.rows()).toEqual([]);
  });

  it("asks the registry at most every few hours, and again on opening Settings once its answer is a while old", async () => {
    const { updates, asked, tick } = harness();
    await updates.rows();
    await updates.rows();
    await updates.rows({ fresh: true });
    expect(asked).toHaveLength(1);
    tick(CLI_UPDATE_OPEN_FLOOR_MS);
    await updates.rows();
    expect(asked).toHaveLength(1);
    await updates.rows({ fresh: true });
    expect(asked).toHaveLength(2);
    tick(CLI_UPDATE_CHECK_EVERY_MS);
    await updates.rows();
    expect(asked).toHaveLength(3);
  });

  it("retries a failed lookup after half an hour even when an earlier one answered", async () => {
    let answer: string | null = "2.1.300";
    const { updates, asked, tick } = harness({ latest: async () => answer });
    await updates.rows();
    answer = null;
    tick(CLI_UPDATE_CHECK_EVERY_MS);
    expect(await updates.rows()).toHaveLength(1);
    answer = "2.1.301";
    tick(30 * 60_000);
    expect((await updates.rows())[0]).toMatchObject({ latest: "2.1.301" });
    expect(asked).toHaveLength(3);
  });

  it("asks one lookup at a time per package, and retries a failed one after half an hour", async () => {
    let answer: string | null = null;
    const { updates, asked, tick } = harness({ latest: async () => answer });
    await Promise.all([updates.rows(), updates.rows()]);
    expect(asked).toHaveLength(1);
    answer = "2.1.300";
    tick(29 * 60_000);
    expect(await updates.rows()).toEqual([]);
    tick(60_000);
    expect(await updates.rows()).toHaveLength(1);
    expect(asked).toHaveLength(2);
  });

  it("updates in the background: the press answers at once, and the row says when it lands", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const { updates, ran, updated, tick } = harness({
      run: async (_program, args) => {
        if (args[0] === "update") await gate;
        return { ok: true, output: args[0] === "--version" ? "2.1.300 (Claude Code)" : "Updated" };
      },
    });
    const [row] = await updates.rows();
    const started = await updates.start(row!.key);
    expect(started).toMatchObject({ state: "waiting" });
    await vi.waitFor(() => expect(ran).toHaveLength(1));
    expect(await updates.start(row!.key)).toMatchObject({ state: "updating" });
    expect((await updates.rows())[0]).toMatchObject({ state: "updating" });
    finish();
    await updates.settled();
    expect(ran).toEqual([["/Users/a/.local/bin/claude", ["update"]], ["/Users/a/.local/bin/claude", ["--version"]]]);
    expect(updated()).toBe(1);
    expect((await updates.rows())[0]).toMatchObject({ state: "updated", version: "2.1.300" });
    tick(CLI_UPDATE_SHOW_DONE_MS);
    expect(await updates.rows()).toEqual([]);
  });

  it("waits for a bot's turn on that app to end, holds new starts while it replaces the files, and closes the app's idle processes first", async () => {
    let bot: string | null = "Ada";
    const live: Array<readonly string[]> = [["/Users/a/.local/bin/claude", "--acp"]];
    let startedDuringUpdate: boolean | null = null;
    const { updates, ran, stopped, gate } = harness({
      busy: () => bot,
      live,
      run: async (_program, args) => {
        if (args[0] === "update") startedDuringUpdate = gate.shutNow("claudeAgent");
        return { ok: true, output: args[0] === "--version" ? "2.1.300" : "" };
      },
    });
    const [row] = await updates.rows();
    await updates.start(row!.key);
    await vi.waitFor(async () => expect((await updates.rows())[0]).toMatchObject({ state: "waiting", waitingFor: "Ada" }));
    expect(ran).toEqual([]);
    expect(stopped).toEqual([]);
    bot = null;
    await updates.settled();
    expect(stopped).toEqual([["claude", "claude-work"]]);
    expect(startedDuringUpdate).toBe(true);
    expect(gate.shutNow("claudeAgent")).toBe(false);
    expect((await updates.rows())[0]).toMatchObject({ state: "updated" });
    expect((await updates.rows())[0]).not.toHaveProperty("waitingFor");
  });

  it("upgrades a cask alone, without Homebrew's dependents check", async () => {
    const ran: Array<{ program: string; args: readonly string[]; env?: Readonly<Record<string, string>> }> = [];
    const updates = createCliUpdates({
      plans: [COPILOT],
      instances: () => [{ instanceId: "copilot", driverKind: "copilotAgent", cli: "copilot", version: "1.0.100" }],
      latest: async () => "1.0.106",
      locate: () => ({ found: "/opt/homebrew/bin/copilot", real: "/opt/homebrew/Caskroom/copilot-cli/1.0.100/copilot" }),
      facts: facts(),
      run: async (program, args, _timeout, env) => {
        ran.push({ program, args, ...(env ? { env } : {}) });
        return { ok: true, output: args[0] === "--version" ? "1.0.106" : "" };
      },
      lock: createUpdateLock(),
      gate: createEngineGate(),
    });
    const [row] = await updates.rows();
    await updates.start(row!.key);
    await updates.settled();
    expect(ran[0]).toEqual({ program: "/opt/homebrew/bin/brew", args: ["upgrade", "--cask", "copilot-cli"], env: { HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: "1" } });
  });

  it("runs one update at a time, the others waiting their turn", async () => {
    const lock = createUpdateLock();
    let release!: () => void;
    const held = lock.run(() => new Promise<void>((done) => { release = done; }));
    const { updates, ran } = harness({ lock });
    const [row] = await updates.rows();
    await updates.start(row!.key);
    await new Promise((done) => setTimeout(done, 20));
    expect(lock.held()).toBe(true);
    expect(ran).toEqual([]);
    expect((await updates.rows())[0]).toMatchObject({ state: "waiting" });
    release();
    await held;
    await updates.settled();
    expect(ran.map(([, args]) => args[0])).toEqual(["update", "--version"]);
    expect(lock.held()).toBe(false);
  });

  it("reports a failed update with its command, then offers it again", async () => {
    const { updates, tick } = harness({ run: async () => ({ ok: false, output: "npm ERR! code EACCES\nnpm ERR! permission denied" }) });
    const [row] = await updates.rows();
    await updates.start(row!.key);
    await updates.settled();
    expect((await updates.rows())[0]).toMatchObject({ state: "failed", reason: "npm ERR! permission denied", command: "claude update" });
    tick(CLI_UPDATE_SHOW_DONE_MS);
    expect((await updates.rows())[0]).toMatchObject({ state: "available" });
  });

  it("keeps the finished row while the AI's status is read again, and offers the package manager's command when the app's own update fails", async () => {
    let version: string | null = "2.1.290";
    const { updates } = harness({
      instances: () => [{ instanceId: "claude", driverKind: "claudeAgent", cli: "claude", version }],
      real: "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      run: async (_program, args) => {
        version = null;
        return args[0] === "update" ? { ok: false, output: "Error: not permitted" } : { ok: true, output: "" };
      },
    });
    const [row] = await updates.rows();
    expect(row).toMatchObject({ command: "claude update" });
    await updates.start(row!.key);
    await updates.settled();
    expect(await updates.rows()).toEqual([expect.objectContaining({ state: "failed", reason: "Error: not permitted", command: "npm install -g @anthropic-ai/claude-code@latest" })]);
  });

  it("stops offering a release the update could not reach", async () => {
    const { updates, tick } = harness({ run: async (_program, args) => ({ ok: true, output: args[0] === "--version" ? "2.1.290" : "" }) });
    const [row] = await updates.rows();
    await updates.start(row!.key);
    await updates.settled();
    expect((await updates.rows())[0]).toMatchObject({ state: "failed", reason: "Still on 2.1.290 after the update." });
    tick(CLI_UPDATE_SHOW_DONE_MS);
    expect(await updates.rows()).toEqual([]);
  });

  it("runs nothing for a copy it can only show the command for", async () => {
    const { updates, ran } = harness({
      instances: [{ instanceId: "gemini", driverKind: "geminiAgent", cli: "gemini", version: "0.66.0" }],
      latest: async () => "0.67.0",
      real: "/Users/a/.bun/install/global/node_modules/@google/gemini-cli/dist/index.js",
    });
    const [row] = await updates.rows();
    expect(row).toMatchObject({ manual: true, command: "bun add -g @google/gemini-cli@latest" });
    expect(await updates.start(row!.key)).toBe("manual");
    expect(await updates.start("claudeAgent-unknown")).toBeNull();
    expect(ran).toEqual([]);
  });
});

describe("a fake CLI's update, run for real", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  /** `<prefix>/bin/<name>` links to a script in npm's global folder that prints the version in `version.txt`. */
  function npmPrefix(pkg: string, name: string, version: string, script = "") {
    const prefix = realpathSync(mkdtempSync(join(tmpdir(), "omb-cli-update-")));
    dirs.push(prefix);
    const modules = join(prefix, "lib", "node_modules", ...pkg.split("/"));
    mkdirSync(modules, { recursive: true });
    mkdirSync(join(prefix, "bin"));
    const versionFile = join(prefix, "version.txt");
    writeFileSync(versionFile, version);
    writeFileSync(join(modules, "cli.js"), `#!/usr/bin/env node
const fs = require("node:fs");
const file = ${JSON.stringify(versionFile)};
const args = process.argv.slice(2);
if (args[0] === "--version") console.log(fs.readFileSync(file, "utf8") + " (fake)");
${script}
`);
    chmodSync(join(modules, "cli.js"), 0o755);
    symlinkSync(join(modules, "cli.js"), join(prefix, "bin", name));
    return { prefix, versionFile, cli: join(prefix, "bin", name) };
  }

  it.skipIf(process.platform === "win32")("runs the CLI's own update and reads the version it left", async () => {
    const fake = npmPrefix("@anthropic-ai/claude-code", "claude", "2.1.290", `if (args[0] === "update") fs.writeFileSync(file, "2.1.300");`);
    const updates = createCliUpdates({
      plans: [CLAUDE],
      instances: () => [{ instanceId: "claude", driverKind: "claudeAgent", cli: fake.cli, version: "2.1.290" }],
      latest: async () => "2.1.300",
    });
    const [row] = await updates.rows();
    expect(row).toMatchObject({ state: "available", command: `${fake.cli} update` });
    await updates.start(row!.key);
    await updates.settled();
    expect((await updates.rows())[0]).toMatchObject({ state: "updated", version: "2.1.300" });
  });

  it.skipIf(process.platform === "win32")("installs the newest npm release into the prefix that holds the CLI", async () => {
    const fake = npmPrefix("@google/gemini-cli", "gemini", "0.66.0");
    const log = join(fake.prefix, "npm-args.txt");
    writeFileSync(join(fake.prefix, "bin", "npm"), `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
require("node:fs").writeFileSync(${JSON.stringify(fake.versionFile)}, "0.67.0");
`);
    chmodSync(join(fake.prefix, "bin", "npm"), 0o755);
    const updates = createCliUpdates({
      plans: [GEMINI],
      instances: () => [{ instanceId: "gemini", driverKind: "geminiAgent", cli: fake.cli, version: "0.66.0" }],
      latest: async () => "0.67.0",
    });
    const [row] = await updates.rows();
    await updates.start(row!.key);
    await updates.settled();
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(["install", "-g", "--prefix", fake.prefix, "@google/gemini-cli@latest"]);
    expect((await updates.rows())[0]).toMatchObject({ state: "updated", version: "0.67.0" });
  });
});

describe("npmRegistryLatest", () => {
  it("cancels non-ok and oversized streams and handles BOM, JSON null, and invalid versions", async () => {
    let errPulled = 0;
    let errCancelled = false;
    const errStream = new ReadableStream<Uint8Array>({
      pull() { errPulled += 1; },
      cancel() { errCancelled = true; },
    }, { highWaterMark: 0 });
    expect(await npmRegistryLatest("@example/pkg", async () => new Response(errStream, { status: 503 }))).toBeNull();
    expect(errPulled).toBe(0);
    expect(errCancelled).toBe(true);

    let headerPulled = 0;
    let headerCancelled = false;
    const headerStream = new ReadableStream<Uint8Array>({
      pull() { headerPulled += 1; },
      cancel() { headerCancelled = true; },
    }, { highWaterMark: 0 });
    expect(await npmRegistryLatest("@example/pkg", async () => new Response(headerStream, {
      status: 200,
      headers: { "content-length": String(MAX_REGISTRY_BODY_BYTES + 1) },
    }))).toBeNull();
    expect(headerPulled).toBe(0);
    expect(headerCancelled).toBe(true);

    let chunkedCancelled = false;
    let sent = 0;
    const chunk = new Uint8Array(256 * 1024);
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 6) controller.close();
      },
      cancel() { chunkedCancelled = true; },
    }, { highWaterMark: 0 });
    expect(await npmRegistryLatest("@example/pkg", async () => new Response(chunkedStream, { status: 200 }))).toBeNull();
    expect(chunkedCancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(5);

    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"version":"v2.3.4"}')]);
    expect(await npmRegistryLatest("@example/pkg", async () => new Response(bom, { status: 200 }))).toBe("2.3.4");
    expect(await npmRegistryLatest("@example/pkg", async () => new Response("null", { status: 200 }))).toBeNull();
    expect(await npmRegistryLatest("@example/pkg", async () => new Response('{"version":"latest"}', { status: 200 }))).toBeNull();
  });
});
