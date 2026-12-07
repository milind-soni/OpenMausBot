// Offers to update the AI command-line apps a person installed themselves (their Claude Code, Codex, Gemini CLI…),
// never the copies the app installed (engine-updates.ts keeps those at their tested versions). Each update uses that
// app's own update command when it has one, otherwise the package manager its path shows it came from; when neither can
// be told safely, nothing runs and the row carries the command to copy. An update runs in the background while bots keep
// working: a turn already running finishes on the old copy, and the next start runs whatever is installed by then.
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";

import type { CliUpdateRow } from "../shared/cli-update.ts";
import { cliProbeEnvironment } from "./cli-probe.ts";
import { DATA_DIR } from "./config.ts";
import type { AnyProviderDriver, ProviderSnapshot } from "./contracts.ts";
import { npmPackageOf } from "./engine-install.ts";
import { findCliCandidates, resetPathCache, sealedFixture, splitCliString } from "./env-path.ts";
import { execCli } from "./procs.ts";
import { isNewerVersion } from "./update-check.ts";

export const CLI_UPDATE_CHECK_EVERY_MS = 6 * 60 * 60_000;
/** Opening Settings asks the registry again once its answer is this old. */
export const CLI_UPDATE_OPEN_FLOOR_MS = 15 * 60_000;
const LOOKUP_RETRY_MS = 30 * 60_000;
/** How long a finished update keeps its "Updated to" or failure row. */
export const CLI_UPDATE_SHOW_DONE_MS = 10 * 60_000;
const SELF_UPDATE_TIMEOUT_MS = 5 * 60_000;
const PACKAGE_UPDATE_TIMEOUT_MS = 10 * 60_000;
const VERSION_TIMEOUT_MS = 30_000;

/** The update subcommand each app has: `claude update` and `codex update` find how that copy was installed (npm,
 * Homebrew, the vendor's installer) and update it. */
const SELF_UPDATE: Readonly<Record<string, readonly string[]>> = {
  claudeAgent: ["update"],
  codex: ["update"],
};

/** The npm package whose `latest` tag follows an app's releases, where its install descriptor is a script instead. */
const RELEASE_PACKAGE: Readonly<Record<string, string>> = {
  qwenAgent: "@qwen-code/qwen-code",
};

const NAMES: Readonly<Record<string, string>> = {
  claudeAgent: "Claude Code", codex: "Codex", geminiAgent: "Gemini CLI", opencodeGo: "OpenCode", qwenAgent: "Qwen Code",
  kimiAgent: "Kimi Code", copilotAgent: "GitHub Copilot CLI", clineAgent: "Cline", piAgent: "pi", ompAgent: "OMP",
};

/** One AI whose separately installed command-line app can be checked for a newer release. */
export interface CliPlan {
  driverKind: string;
  name: string;
  /** Its default command name, such as `claude`. */
  cli: string;
  /** The npm package whose `latest` is the newest release. */
  npm: string;
  selfUpdate?: readonly string[];
  /** The vendor's install command for this platform, offered to copy when nothing else fits. */
  installer?: string;
}

export function cliPlans(drivers: readonly AnyProviderDriver[], platform: NodeJS.Platform = process.platform): CliPlan[] {
  return drivers.flatMap((driver) => {
    // The app downloads Antigravity's runtime itself (engine-updates-host.ts).
    if (driver.install?.managed) return [];
    let cli: string | undefined;
    try {
      const value = (driver.defaultConfig() as { cli?: unknown } | undefined)?.cli;
      cli = typeof value === "string" && value ? value : undefined;
    } catch {}
    const npm = RELEASE_PACKAGE[driver.driverKind] ?? npmPackageOf(driver.install);
    if (!cli || !npm) return [];
    const installer = driver.install?.command?.[platform as "darwin" | "win32" | "linux"];
    return [{
      driverKind: driver.driverKind, name: NAMES[driver.driverKind] ?? driver.metadata.displayName, cli, npm,
      ...(SELF_UPDATE[driver.driverKind] ? { selfUpdate: SELF_UPDATE[driver.driverKind] } : {}),
      ...(installer ? { installer } : {}),
    }];
  });
}

/** The version a CLI's `--version` prints: "2.1.232 (Claude Code)", "codex-cli 0.167.0", "v1.2.3". */
export function cliVersionOf(output: string | null | undefined): string | null {
  const match = /(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)(?![\w.])/.exec(output ?? "");
  return match ? match[1]! : null;
}

export type CliInstall =
  /** A copy the app installed: engine-updates.ts updates it, to its tested version. */
  | { kind: "app" }
  /** `fallback`: the package manager's own command, offered when the app's own update fails. */
  | { kind: "self"; program: string; args: readonly string[]; command: string; fallback?: string }
  | { kind: "npm"; program: string; prefix: string; pkg: string; command: string }
  | { kind: "brew"; program: string; name: string; cask: boolean; command: string }
  | { kind: "manual"; command: string };

export interface InstallFacts {
  platform: NodeJS.Platform;
  /** Where the app keeps the AIs it installed itself. */
  appRoot: string;
  exists(path: string): boolean;
  /** Writable as this server's user: an install that needs sudo is the person's to run. */
  writable(path: string): boolean;
}

const slash = (path: string) => path.replaceAll("\\", "/");
const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const quoted = (path: string) => /^[\w./:@-]+$/.test(path) ? path : `"${path}"`;

/** How the copy at `real` (the executable's real path) was installed, found by `found` (the path PATH or the setting
 * named). `custom`: the person set this path themselves; a self-update runs there only when a package manager owns it. */
export function cliInstallOf(plan: CliPlan, found: string, real: string, custom: boolean, facts: InstallFacts): CliInstall {
  const path = slash(real);
  const root = slash(facts.appRoot).replace(/\/+$/, "");
  if (path === root || path.startsWith(`${root}/`) || slash(found).startsWith(`${root}/`)) return { kind: "app" };
  const pkg = plan.npm;
  const npmCommand = `npm install -g ${pkg}@latest`;
  const owner = packageOwner(plan, found, real, facts);
  if (plan.selfUpdate && (owner || !custom)) {
    const shown = custom ? quoted(found) : plan.cli;
    return { kind: "self", program: found, args: plan.selfUpdate, command: `${shown} ${plan.selfUpdate.join(" ")}`, ...(owner ? { fallback: owner.command } : {}) };
  }
  if (owner) return owner;
  if (/\/\.volta\//.test(path)) return { kind: "manual", command: `volta install ${pkg}@latest` };
  if (/\/pnpm\/global\//.test(path)) return { kind: "manual", command: `pnpm add -g ${pkg}@latest` };
  if (/\/\.bun\/install\/global\//.test(path)) return { kind: "manual", command: `bun add -g ${pkg}@latest` };
  if (/\/yarn\/global\//.test(path)) return { kind: "manual", command: `yarn global add ${pkg}@latest` };
  if (plan.selfUpdate) return { kind: "manual", command: `${quoted(found)} ${plan.selfUpdate.join(" ")}` };
  if (new RegExp(`/node_modules/${escape(pkg)}/`).test(path)) return { kind: "manual", command: npmCommand };
  return { kind: "manual", command: plan.installer && !plan.installer.startsWith("npm ") ? plan.installer : npmCommand };
}

/** npm's global folder or Homebrew, when the path shows one of them installed this copy and this user may change it. */
function packageOwner(plan: CliPlan, found: string, real: string, facts: InstallFacts): Extract<CliInstall, { kind: "npm" | "brew" }> | null {
  const path = slash(real);
  const pkg = plan.npm;
  const win = facts.platform === "win32";
  const sep = win ? "\\" : "/";
  if (/\/(?:\.volta|pnpm\/global|\.bun\/install\/global|yarn\/global)\//.test(path)) return null;
  let prefix: string | null = null;
  const npm = new RegExp(win ? `^(.*)/node_modules/${escape(pkg)}/` : `^(.*)/lib/node_modules/${escape(pkg)}/`).exec(path);
  if (npm) prefix = real.slice(0, npm[1]!.length);
  else if (win && facts.exists([folderOf(found), "node_modules", ...pkg.split("/")].join(sep))) prefix = folderOf(found);
  if (prefix !== null) {
    const modules = win ? [prefix, "node_modules"].join(sep) : [prefix, "lib", "node_modules"].join(sep);
    const bin = win ? prefix : [prefix, "bin"].join(sep);
    if (!facts.writable(modules) || !facts.writable(bin)) return null;
    const own = win ? [prefix, "npm.cmd"].join(sep) : [prefix, "bin", "npm"].join(sep);
    return { kind: "npm", program: facts.exists(own) ? own : "npm", prefix, pkg, command: `npm install -g ${pkg}@latest` };
  }
  const brew = win ? null : /^(.*)\/(Cellar|Caskroom)\/([^/]+)\//.exec(path);
  if (brew) {
    const program = `${real.slice(0, brew[1]!.length)}/bin/brew`;
    const cask = brew[2] === "Caskroom";
    if (!facts.exists(program)) return null;
    return { kind: "brew", program, name: brew[3]!, cask, command: `brew upgrade ${cask ? "--cask " : ""}${brew[3]}` };
  }
  return null;
}

/** The newest release on npm, or null when the registry did not answer. */
export async function npmRegistryLatest(pkg: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await fetchImpl(`https://registry.npmjs.org/${pkg}/latest`, {
      signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const version = (await response.json() as { version?: unknown }).version;
    return typeof version === "string" && cliVersionOf(version) === version.replace(/^v/, "") ? version.replace(/^v/, "") : null;
  } catch {
    return null;
  }
}

/** An instance as the checker needs it: the CLI it runs and the version its status read. */
export interface CliInstanceFacts {
  instanceId: string;
  driverKind: string;
  cli: string | null;
  version: string | null;
}

export interface RunResult {
  ok: boolean;
  output: string;
}

export interface CliUpdatesOptions {
  plans: readonly CliPlan[];
  instances(): CliInstanceFacts[];
  latest?(pkg: string): Promise<string | null>;
  /** The executable a CLI setting runs and its real path; null when it is not found or carries arguments. */
  locate?(cli: string): { found: string; real: string } | null;
  facts?: InstallFacts;
  run?(program: string, args: readonly string[], timeoutMs: number): Promise<RunResult>;
  /** After an update ended: engine statuses are read again. */
  updated?(): void;
  now?(): number;
}

export interface CliUpdates {
  /** `fresh`: Settings opened, so a registry answer older than CLI_UPDATE_OPEN_FLOOR_MS is asked again. */
  rows(options?: { fresh?: boolean }): Promise<CliUpdateRow[]>;
  /** Starts that row's update without waiting for it; null when there is no such row, `manual` when it runs nothing. */
  start(key: string): Promise<CliUpdateRow | "manual" | null>;
  /** Resolves once the updates under way have ended. */
  settled(): Promise<void>;
}

interface Job {
  group: Group;
  state: "updating" | "updated" | "failed";
  latest: string;
  version?: string;
  reason?: string;
  endedAt?: number;
  done: Promise<void>;
}

interface Group {
  key: string;
  plan: CliPlan;
  found: string;
  install: Exclude<CliInstall, { kind: "app" }>;
  instanceIds: string[];
  current: string;
}

function lastLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? "";
}

export function createCliUpdates(options: CliUpdatesOptions): CliUpdates {
  const now = options.now ?? Date.now;
  const latestOf = options.latest ?? ((pkg: string) => npmRegistryLatest(pkg));
  const locate = options.locate ?? locateCli;
  const facts = options.facts ?? hostFacts();
  const run = options.run ?? runCli;
  const plans = new Map(options.plans.map((plan) => [plan.driverKind, plan]));
  const answers = new Map<string, { at: number; version: string | null }>();
  const asking = new Map<string, Promise<void>>();
  const jobs = new Map<string, Job>();
  /** The release an update could not reach (a package manager that has not caught up): no offer until a newer one. */
  const unreached = new Map<string, string>();
  /** The version an update installed, until the engine's status read shows it too. */
  const installed = new Map<string, string>();

  const groups = (): Group[] => {
    const byKey = new Map<string, Group>();
    for (const instance of options.instances()) {
      const plan = plans.get(instance.driverKind);
      const current = cliVersionOf(instance.version);
      if (!plan || !instance.cli || !current) continue;
      const at = locate(instance.cli);
      if (!at) continue;
      const key = `${plan.driverKind}-${createHash("sha256").update(at.real).digest("hex").slice(0, 12)}`;
      const group = byKey.get(key);
      if (group) {
        group.instanceIds.push(instance.instanceId);
        continue;
      }
      const install = cliInstallOf(plan, at.found, at.real, instance.cli !== plan.cli, facts);
      if (install.kind === "app") continue;
      const after = installed.get(key);
      byKey.set(key, { key, plan, found: at.found, install, instanceIds: [instance.instanceId], current: after && isNewerVersion(after, current) ? after : current });
    }
    return [...byKey.values()];
  };

  const ask = (pkg: string, fresh: boolean): Promise<void> => {
    const answer = answers.get(pkg);
    const age = answer ? now() - answer.at : Infinity;
    const due = age < 0 || age >= CLI_UPDATE_CHECK_EVERY_MS || (fresh && age >= CLI_UPDATE_OPEN_FLOOR_MS)
      || (answer?.version === null && age >= LOOKUP_RETRY_MS);
    if (!due) return Promise.resolve();
    let pending = asking.get(pkg);
    if (!pending) {
      pending = latestOf(pkg).catch(() => null).then((version) => {
        answers.set(pkg, { at: now(), version: version ?? answers.get(pkg)?.version ?? null });
      }).finally(() => asking.delete(pkg));
      asking.set(pkg, pending);
    }
    return pending;
  };

  const liveJob = (key: string): Job | undefined => {
    const job = jobs.get(key);
    if (job?.endedAt !== undefined && now() - job.endedAt >= CLI_UPDATE_SHOW_DONE_MS) jobs.delete(key);
    return jobs.get(key);
  };

  const rowOf = (group: Group): CliUpdateRow | null => {
    const shown = liveJob(group.key);
    const latest = shown?.latest ?? answers.get(group.plan.npm)?.version ?? null;
    if (!latest) return null;
    if (!shown && (!isNewerVersion(latest, group.current) || unreached.get(group.key) === latest)) return null;
    return {
      key: group.key, driverKind: group.plan.driverKind, name: group.plan.name, instanceIds: group.instanceIds,
      current: group.current, latest, state: shown?.state ?? "available",
      command: shown?.state === "failed" && group.install.kind === "self" && group.install.fallback ? group.install.fallback : group.install.command,
      ...(group.install.kind === "manual" ? { manual: true as const } : {}),
      ...(shown?.version ? { version: shown.version } : {}),
      ...(shown?.reason ? { reason: shown.reason } : {}),
    };
  };

  const update = async (group: Group, latest: string): Promise<Omit<Job, "done" | "latest" | "group">> => {
    const install = group.install;
    const step = install.kind === "self" ? { program: install.program, args: [...install.args], timeout: SELF_UPDATE_TIMEOUT_MS }
      : install.kind === "npm" ? { program: install.program, args: ["install", "-g", "--prefix", install.prefix, `${install.pkg}@latest`], timeout: PACKAGE_UPDATE_TIMEOUT_MS }
      : install.kind === "brew" ? { program: install.program, args: ["upgrade", ...(install.cask ? ["--cask"] : []), install.name], timeout: PACKAGE_UPDATE_TIMEOUT_MS }
      : null;
    if (!step) return { state: "failed", reason: "Nothing to run here." };
    const result = await run(step.program, step.args, step.timeout);
    if (!result.ok) return { state: "failed", reason: lastLine(result.output) || `${basename(step.program)} did not finish.` };
    const version = cliVersionOf((await run(group.found, ["--version"], VERSION_TIMEOUT_MS)).output);
    if (version && (version === latest || isNewerVersion(version, group.current))) {
      installed.set(group.key, version);
      return { state: "updated", version };
    }
    unreached.set(group.key, latest);
    return { state: "failed", reason: version ? `Still on ${version} after the update.` : "Could not read the version after the update." };
  };

  return {
    async rows({ fresh = false } = {}) {
      const found = groups();
      await Promise.all([...new Set(found.map((group) => group.plan.npm))].map((pkg) => ask(pkg, fresh)));
      // An update's row stays while its AI's status is read again after it.
      const keys = new Set(found.map((group) => group.key));
      const ended = [...jobs.keys()].filter((key) => !keys.has(key)).flatMap((key) => liveJob(key)?.group ?? []);
      return [...found, ...ended].flatMap((group) => rowOf(group) ?? []);
    },
    async start(key) {
      const group = groups().find((one) => one.key === key);
      const row = group && rowOf(group);
      if (!group || !row) return null;
      if (row.manual) return "manual";
      if (row.state === "updating") return row;
      const job: Job = { group, state: "updating", latest: row.latest, done: Promise.resolve() };
      jobs.set(key, job);
      job.done = update(group, row.latest)
        .catch((error: unknown) => ({ state: "failed" as const, reason: lastLine(error instanceof Error ? error.message : String(error)) }))
        .then((ended) => {
          Object.assign(job, ended, { endedAt: now() });
          resetPathCache();
          options.updated?.();
        });
      return rowOf(group);
    },
    async settled() {
      await Promise.all([...jobs.values()].map((job) => job.done));
    },
  };
}

function locateCli(cli: string): { found: string; real: string } | null {
  const tokens = splitCliString(cli);
  if (tokens.length !== 1) return null;
  const found = findCliCandidates(tokens[0]!)[0];
  if (!found) return null;
  try {
    return { found, real: realpathSync(found) };
  } catch {
    return null;
  }
}

function hostFacts(): InstallFacts {
  return {
    platform: process.platform,
    appRoot: join(DATA_DIR, "tools"),
    exists: existsSync,
    writable: (path) => {
      try {
        accessSync(path, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Runs outside the bots' sandbox, with provider credentials taken out of the environment. */
function runCli(program: string, args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execCli(program, [...args], { env: cliProbeEnvironment(), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: `${stdout ?? ""}\n${stderr ?? ""}${error && !stdout && !stderr ? `\n${error.message}` : ""}` });
    });
  });
}

/** This server's checker. A sealed test fixture never asks the registry. */
export function cliUpdatesFor(deps: {
  drivers: readonly AnyProviderDriver[];
  registry: {
    instances(): ReadonlyArray<{ instanceId: string; driverKind: string }>;
    cliTarget(instanceId: string): { cli: string | null } | null;
    lastSnapshot(instanceId: string): ProviderSnapshot | undefined;
  };
  updated(): void;
}): CliUpdates {
  return createCliUpdates({
    plans: cliPlans(deps.drivers),
    instances: () => deps.registry.instances().map(({ instanceId, driverKind }) => {
      const snapshot = deps.registry.lastSnapshot(instanceId);
      return { instanceId, driverKind, cli: deps.registry.cliTarget(instanceId)?.cli ?? null, version: snapshot?.state === "available" ? snapshot.version ?? null : null };
    }),
    ...(sealedFixture() ? { latest: async () => null } : {}),
    updated: deps.updated,
  });
}
