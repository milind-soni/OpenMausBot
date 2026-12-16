// Finding the Antigravity runtime to start, and installing Google's Antigravity CLI.
//
// Adapted from pingdotgg/t3code@b732621b51, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/AntigravityInstallation.ts:57, 311-345, 922-966,
//     985-999 (a CLI needs no harness sibling, the hourly look at the channel,
//     and keeping an installed CLI that is newer than the channel's).
// Every account runs the CLI this app installs from Google's channel, unless its CLI path names a program of its own;
// with no copy of this app's installed, it runs the CLI the person installed themselves, when that is 1.5.1 or later.
// The Classic runtime (`agy_acp_server`, 1.4.3) serves only editors on Google's allowlist: it is never installed or
// started, its name means the CLI, and a computer that has it moves to the CLI through the engine updater. A saved `agy`
// path runs that program only when it is Google's CLI 1.5.0 or later.
import { access, readdir, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

import { execFile } from "node:child_process";

import { DATA_DIR, PROVIDER_CREDENTIAL_ENV, WORKSPACE_CREDENTIAL_ENV, stripControlPlaneEnv } from "../config.ts";
import { liveCliCommands, outsideBoxOptions } from "../procs.ts";
import { antigravityRuntimesRoot } from "../engine-roots.ts";
import { augmentedPath } from "../env-path.ts";
import {
  resolveAntigravityReleaseAsset,
  type AntigravityReleaseAsset,
} from "./antigravity-release.ts";
import { parseVersionTriple, versionAtLeast } from "./acp/version-probe.ts";
import {
  activeAntigravityCli,
  installAntigravityCli,
  type AntigravityInstallStep,
  isAntigravityCliName,
  pruneAntigravityCliReleases,
} from "./antigravity-cli-install.ts";
import { antigravityCliTarget, latestAntigravityCliRelease, type AntigravityCliReleaseAsset } from "./antigravity-cli-release.ts";
import { compiledProgramOutsideApp, foundAntigravityCliNames } from "./antigravity-found-cli.ts";

/** Windows refuses to rename or delete a held file with EPERM/EBUSY/EACCES, not "in use" (a just-stopped runtime, an antivirus scan). */
export function transientWindowsFileError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "ENOTEMPTY";
}

export interface RetryOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Which errors are worth another try; Windows file locks by default. */
  retryable?: (error: unknown) => boolean;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function retryOnWindowsFileLock<T>(step: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 8;
  const sleep = options.sleep ?? wait;
  const retryable = options.retryable ?? transientWindowsFileError;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= attempts || !retryable(error)) throw error;
      await sleep(Math.min(2_000, (options.delayMs ?? 250) * 2 ** (attempt - 1)));
    }
  }
}

const INSTALL_RECORD = ".install-complete.json";

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const CLI_VERSION_PROBE_MS = 5_000;

export interface AntigravityRuntime {
  executablePath: string;
  /** Null for the native CLI, which embeds the harness and runs as `agy acp`. */
  harnessPath: string | null;
  source: "managed" | "override" | "path";
  version: string | null;
}

export class AntigravitySetupError extends Error {
  readonly status = 409;

  /** Nothing is installed that could run: the card's install is the next step, not a failure to show. */
  readonly missing: boolean;
  /** The person's own CLI found here, too old to run. */
  readonly old: { path: string; version: string } | undefined;

  constructor(message: string, missing = false, old?: { path: string; version: string }) {
    super(message);
    this.name = "AntigravitySetupError";
    this.missing = missing;
    this.old = old;
  }
}

interface InstallRecord {
  sha256: string;
  version: string;
  executable: { name: string; bytes: number };
  harness: { name: string; bytes: number };
}

export interface AntigravityInstallOptions {
  baseDir?: string;
  /** The native CLI release to install, instead of asking Google's channel. */
  cliRelease?: AntigravityCliReleaseAsset | null;
  fetchImpl?: typeof fetch;
  validate?: (runtime: AntigravityRuntime, expectedVersion: string) => Promise<void>;
}

const installs = new Map<string, Promise<AntigravityRuntime>>();
const installSteps = new Map<string, AntigravityInstallStep>();

function runtimeRoot(baseDir = DATA_DIR): string {
  return join(antigravityRuntimesRoot(baseDir), `${process.platform}-${process.arch}`);
}

function executableNames(platform: NodeJS.Platform = process.platform) {
  return platform === "win32"
    ? { executable: "agy_acp_server.exe", harness: "localharness_external.exe" }
    : { executable: "agy_acp_server.par", harness: "localharness_external" };
}

async function executableFile(path: string, bytes?: number): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || (bytes !== undefined && info.size !== bytes)) return false;
    if (process.platform !== "win32") await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function completedRelease(directory: string, asset: AntigravityReleaseAsset): Promise<AntigravityRuntime | null> {
  try {
    const record = JSON.parse(await readFile(join(directory, INSTALL_RECORD), "utf8")) as InstallRecord;
    if (
      record.sha256 !== asset.sha256 ||
      record.version !== asset.version ||
      record.executable.name !== asset.executable.name ||
      record.executable.bytes !== asset.executable.bytes ||
      record.harness.name !== asset.harness.name ||
      record.harness.bytes !== asset.harness.bytes
    ) return null;
    const executablePath = join(directory, asset.executable.name);
    const harnessPath = join(directory, asset.harness.name);
    if (!(await executableFile(executablePath, asset.executable.bytes))) return null;
    if (!(await executableFile(harnessPath, asset.harness.bytes))) return null;
    return { executablePath, harnessPath, source: "managed", version: asset.version };
  } catch {
    return null;
  }
}

function pathCandidates(binary: string, env: NodeJS.ProcessEnv): string[] {
  if (isAbsolute(binary) || binary.includes("/") || binary.includes("\\")) return [resolve(binary)];
  const pathValue = process.platform === "win32"
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === "PATH")?.[1]
    : env.PATH;
  return (pathValue ?? augmentedPath())
    .split(delimiter)
    .map((part) => part.trim().replace(/^"|"$/gu, ""))
    .filter(Boolean)
    .map((part) => resolve(part, binary));
}

const cliVersions = new Map<string, { stamp: string; version: string | null }>();

const CLI_NOT_INSTALLED = "The Google Antigravity CLI is not installed yet. Install it here.";

/** Security: a program a path names never gets the server's, the workspace's or a provider's credentials. */
function versionProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const probe = { ...env };
  stripControlPlaneEnv(probe);
  const credentials = new Set([...WORKSPACE_CREDENTIAL_ENV, ...PROVIDER_CREDENTIAL_ENV].map((key) => key.toUpperCase()));
  for (const key of Object.keys(probe)) if (credentials.has(key.toUpperCase())) delete probe[key];
  return probe;
}

/** The version a program reports to `--version`, whatever release it names. */
async function reportedCliVersion(executablePath: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const info = await stat(executablePath);
  const stamp = `${info.size}:${info.mtimeMs}`;
  const known = cliVersions.get(executablePath);
  if (known?.stamp === stamp) return known.version;
  // Security: the probe runs outside the bot box, so the program-trust rule decides whether it may run at all.
  const options = outsideBoxOptions(executablePath, { env: versionProbeEnv(env), timeout: CLI_VERSION_PROBE_MS, killSignal: "SIGKILL" as const, maxBuffer: 64 * 1024, windowsHide: true, encoding: "utf8" as const });
  const output = await new Promise<string | null>((done) => {
    execFile(executablePath, ["--version"], options, (error, stdout, stderr) => done(error ? null : `${stdout}\n${stderr}`));
  });
  // A probe that failed or ran out of time (a first start of a large CLI) is asked again next time.
  if (output === null) return null;
  const version = parseVersionTriple(output)?.join(".") ?? null;
  if (cliVersions.size >= 32) cliVersions.delete(cliVersions.keys().next().value!);
  cliVersions.set(executablePath, { stamp, version });
  return version;
}

const servesAcp = (version: string | null): version is string => version !== null && versionAtLeast(parseVersionTriple(version)!, [1, 5, 0]);

/** The version a custom `antigravity` executable reports, when it is 1.5.0 or newer: only those serve ACP themselves. */
async function nativeCliVersion(executablePath: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const version = await reportedCliVersion(executablePath, env);
  return servesAcp(version) ? version : null;
}

async function externalRuntime(candidate: string, source: "override" | "path", env?: NodeJS.ProcessEnv): Promise<AntigravityRuntime | null> {
  const names = executableNames();
  const executablePath = resolve(candidate);
  if (!(await executableFile(executablePath))) return null;
  const harnessPath = join(dirname(executablePath), names.harness);
  if (await executableFile(harnessPath)) return { executablePath, harnessPath, source, version: null };
  if (env === undefined || !isAntigravityCliName(executablePath)) return null;
  const version = await nativeCliVersion(executablePath, env);
  return version === null ? null : { executablePath, harnessPath: null, source, version };
}

/** The Antigravity CLI the person installed on this machine themselves, found on PATH: the first compiled program under
 * its name that reports a version, preferring one that serves ACP (1.5.0 or later). A program the server may not run
 * outside the bot box is passed over. */
export async function foundAntigravityCli(env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath() }): Promise<AntigravityRuntime | null> {
  let older: AntigravityRuntime | null = null;
  for (const name of foundAntigravityCliNames()) {
    for (const candidate of pathCandidates(name, env)) {
      const found = await ownCliAt(candidate, env, "path");
      if (found && servesAcp(found.version)) return found;
      older ??= found;
    }
  }
  return older;
}

/** The person's own Antigravity CLI at `path`, with the version it reports; null for anything else there. */
async function ownCliAt(path: string, env: NodeJS.ProcessEnv, source: "path" | "override"): Promise<AntigravityRuntime | null> {
  if (!(await executableFile(path)) || !(await compiledProgramOutsideApp(path))) return null;
  const version = await reportedCliVersion(path, env).catch(() => null);
  return version === null ? null : { executablePath: path, harnessPath: null, source, version };
}

/** Whether the person's own Antigravity CLI here can run this app's accounts. */
export function foundCliServes(found: AntigravityRuntime | null): found is AntigravityRuntime {
  return found !== null && antigravityServesThisApp(found.version);
}

/** Whether the engine's CLI path asks for the native CLI this app installs: the bare name, as the CLI itself is named. */
export function isAntigravityNativeAlias(cli: string | undefined): boolean {
  const name = cli?.trim() ?? "";
  return !/[\\/]/u.test(name) && isAntigravityCliName(name);
}

/** Whether the engine's CLI path asks for the pinned runtime this app installs and never the native CLI: the runtime's
 * name with no extension, which names no program on PATH. */
export function isAntigravityPinnedAlias(cli: string | undefined): boolean {
  return /^agy_acp_server$/iu.test(cli?.trim() ?? "");
}

const LEGACY_AGY = /(?:^|[\\/])agy(?:\.(?:cmd|bat|exe|ps1))?$/iu;

/** Whether a CLI path names Google's CLI by its `agy` name, which resolves as Antigravity does rather than as typed. */
export function isAntigravityAgyPath(cli: string | undefined): boolean {
  return LEGACY_AGY.test(cli?.trim() ?? "");
}

/** Whether an instance with this CLI path runs the native CLI, or would once installed, told from files alone: unlike
 * resolving it, this starts no program. */
export async function antigravityPathRunsNativeCli(cli: string | undefined, env: NodeJS.ProcessEnv): Promise<boolean> {
  const override = cli?.trim();
  if (!override || override === "agy" || isAntigravityNativeAlias(override) || isAntigravityPinnedAlias(override)) return true;
  const legacyCli = LEGACY_AGY.test(override);
  for (const candidate of pathCandidates(override, env)) {
    const executablePath = resolve(candidate);
    if (!(await executableFile(executablePath))) continue;
    if (await executableFile(join(dirname(executablePath), executableNames().harness))) return false;
    if (!legacyCli) return isAntigravityCliName(executablePath);
  }
  return legacyCli || isAntigravityCliName(override);
}

/** The oldest Antigravity release that serves every ACP client by its own name: older ones keep some or all of their
 * models for editors on Google's allowlist. */
export const ANTIGRAVITY_MIN_VERSION = [1, 5, 1] as const;

/** Whether a runtime that reports `version` serves this app; a version that names no release is left to the runtime. */
export function antigravityServesThisApp(version: string | null | undefined): boolean {
  const triple = parseVersionTriple(version ?? "");
  return triple === null || versionAtLeast(triple, [...ANTIGRAVITY_MIN_VERSION]);
}

function antigravityTooOldMessage(version: string): string {
  return `Antigravity ${version.replace(/^agy_acp_server_/u, "")} serves only editors on Google's allowlist. Install Google's Antigravity CLI ${ANTIGRAVITY_MIN_VERSION.join(".")} or later here, then sign in with Google again.`;
}

/** Throws for an `initialize` answer from a runtime too old to serve this app, by the version it reports. */
export function refuseAntigravityTooOld(initialized: unknown): void {
  const version = (initialized as { agentInfo?: { version?: unknown } } | null)?.agentInfo?.version;
  if (typeof version === "string" && !antigravityServesThisApp(version)) throw new AntigravitySetupError(antigravityTooOldMessage(version));
}

function servedHere(runtime: AntigravityRuntime): AntigravityRuntime {
  if (!antigravityServesThisApp(runtime.version)) throw new AntigravitySetupError(antigravityTooOldMessage(runtime.version!));
  return runtime;
}

/** A saved `agy` path runs that program when it is Google's CLI 1.5.0 or later; otherwise, like Windows shims and the
 * retired Classic runtime's name, it runs what an account with no path runs. A custom path runs that program, checked
 * again by the version it reports when it starts. */
export async function resolveAntigravityRuntime(
  binaryPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  baseDir = DATA_DIR,
): Promise<AntigravityRuntime> {
  const override = binaryPath?.trim();
  const legacyCli = override !== undefined && LEGACY_AGY.test(override);
  if (legacyCli && /[\\/]/u.test(override)) {
    const own = await ownCliAt(resolve(override), env, "override");
    if (own && servesAcp(own.version)) return servedHere(own);
  }
  if (override && override !== "agy" && !isAntigravityNativeAlias(override) && !isAntigravityPinnedAlias(override)) {
    for (const candidate of pathCandidates(override, env)) {
      const found = await externalRuntime(candidate, "override", env);
      if (found) return servedHere(found);
    }
    if (!legacyCli) {
      throw new AntigravitySetupError("The custom Antigravity ACP executable or its localharness_external sibling is missing. Google's Antigravity CLI, under its name antigravity, needs no sibling.");
    }
  }
  const installedCli = await activeAntigravityCli(runtimeRoot(baseDir));
  if (installedCli) return servedHere(installedCli);
  const found = await foundAntigravityCli(env);
  if (found && servesAcp(found.version)) return servedHere(found);
  if (found) {
    throw new AntigravitySetupError(`The Antigravity CLI at ${found.executablePath} is ${found.version}; ${ANTIGRAVITY_MIN_VERSION.join(".")} or later is needed. Install it here, or update that one.`,
      true, { path: found.executablePath, version: found.version! });
  }
  if (!antigravityManagedInstallAvailable()) {
    throw new AntigravitySetupError(`Google does not publish the Antigravity CLI for ${process.platform}-${process.arch}. Set a custom executable path.`);
  }
  throw new AntigravitySetupError(CLI_NOT_INSTALLED, true);
}

/** Google's Antigravity CLI from its update channel, or this app's newer copy of it. Any failure is thrown: nothing
 * stands in for the CLI. */
async function installOnce(options: AntigravityInstallOptions): Promise<AntigravityRuntime> {
  const root = runtimeRoot(options.baseDir);
  if (!antigravityCliTarget(process.platform, process.arch)) {
    throw new Error(`Google does not publish the Antigravity CLI for ${process.platform}-${process.arch}. Set a custom executable path.`);
  }
  const active = await activeAntigravityCli(root);
  const release = options.cliRelease !== undefined ? options.cliRelease : await latestAntigravityCliRelease({ fetchImpl: options.fetchImpl });
  if (!release) throw new Error("Could not find a native Antigravity CLI release. Check the network connection and try again.");
  if (active?.version && isNewer(active.version, release.version)) {
    await options.validate?.(active, active.version);
    return active;
  }
  const installed = await installAntigravityCli(release, {
    root, fetchImpl: options.fetchImpl, validate: options.validate, retry: retryOnWindowsFileLock, progress: (step) => installSteps.set(root, step),
  });
  await pruneAntigravityCliReleases(root, runningFrom).catch(() => []);
  return installed;
}

function isNewer(version: string, than: string): boolean {
  const left = parseVersionTriple(version), right = parseVersionTriple(than);
  return left !== null && right !== null && versionAtLeast(left, right) && left.join(".") !== right.join(".");
}

/** One install at a time, so the card's install asked during the updater's (or the other way round) finds that release in
 * place instead of downloading it again. */
export function installAntigravityRuntime(options: AntigravityInstallOptions = {}): Promise<AntigravityRuntime> {
  const key = runtimeRoot(options.baseDir);
  const existing = installs.get(key);
  if (existing) return existing;
  const running = installOnce(options).finally(() => { installs.delete(key); installSteps.delete(key); });
  installs.set(key, running);
  return running;
}

/** Where the install running on this computer now is, once it has begun downloading. */
export function antigravityInstallStep(baseDir?: string): AntigravityInstallStep | undefined {
  return installSteps.get(runtimeRoot(baseDir));
}

/** An install is running on this computer now. */
export function antigravityInstallRunning(baseDir?: string): boolean {
  return installs.has(runtimeRoot(baseDir));
}

/** No Antigravity CLI here, and no Classic runtime this app installed (a computer that has one moves to the CLI through
 * antigravityCliUpdate). Starts no program. */
export async function antigravityNothingInstalled(baseDir = DATA_DIR): Promise<boolean> {
  return !(await activeAntigravityCli(runtimeRoot(baseDir))) && (await antigravityClassicVersion(baseDir)) === null;
}

let channelAnswer: { at: number; version: string } | undefined;

/** The version to update from when Google's channel has a newer CLI than the one installed here, or when this computer
 * still has only the retired Classic runtime: every account moves to the CLI. The channel's answer is kept for an hour,
 * so an update found while the engine is busy is still there on the next look; a channel that did not answer is asked
 * again. */
export async function antigravityCliUpdate(options: {
  baseDir?: string; now?: number; latest?: () => Promise<AntigravityCliReleaseAsset | null>; asset?: AntigravityReleaseAsset | null;
} = {}): Promise<string | null> {
  const root = runtimeRoot(options.baseDir);
  const active = await activeAntigravityCli(root);
  const pinned = options.asset === undefined ? resolveAntigravityReleaseAsset() : options.asset;
  const from = active?.version ?? (await antigravityClassicVersion(options.baseDir, pinned));
  if (!from) return null;
  const now = options.now ?? Date.now();
  if (channelAnswer === undefined || now - channelAnswer.at >= UPDATE_CHECK_INTERVAL_MS || now < channelAnswer.at) {
    const latest = await (options.latest ?? latestAntigravityCliRelease)();
    if (!latest) return null;
    channelAnswer = { at: now, version: latest.version };
  }
  if (!active) return from;
  return active.version && isNewer(channelAnswer.version, active.version) ? active.version : null;
}

/** The Antigravity CLI this app installed here and the newest on Google's channel (null until the channel answers), for
 * Update all's row; null when this app installed none here. Starts no program. */
export async function antigravityCliVersions(options: Parameters<typeof antigravityCliUpdate>[0] = {}): Promise<{ current: string; latest: string | null } | null> {
  const active = await activeAntigravityCli(runtimeRoot(options.baseDir));
  const current = active?.version ?? (await antigravityClassicVersion(options.baseDir));
  if (!current) return null;
  await antigravityCliUpdate(options).catch(() => null);
  return { current, latest: channelAnswer?.version ?? null };
}

/** Whether a process this server started runs a program from `directory`. */
function runningFrom(directory: string): boolean {
  const root = resolve(directory);
  for (const line of liveCliCommands()) {
    if (line.some((part) => typeof part === "string" && resolve(part).startsWith(root))) return true;
  }
  return false;
}

/** The newest Classic runtime this app installed here, which no account runs any more; null when there is none. */
async function antigravityClassicVersion(baseDir = DATA_DIR, asset = resolveAntigravityReleaseAsset()): Promise<string | null> {
  const versions = join(runtimeRoot(baseDir), "versions");
  if (asset && await completedRelease(join(versions, asset.sha256), asset)) return asset.version;
  const found: string[] = [];
  for (const name of await readdir(versions).catch(() => [] as string[])) {
    try {
      const record = JSON.parse(await readFile(join(versions, name, INSTALL_RECORD), "utf8")) as Partial<InstallRecord>;
      if (record.sha256 === name && typeof record.version === "string") found.push(record.version);
    } catch {}
  }
  return found.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0] ?? null;
}

export function antigravityManagedInstallAvailable(): boolean {
  return antigravityCliTarget(process.platform, process.arch) !== null;
}
