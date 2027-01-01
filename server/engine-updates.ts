// Keeps the engine copies the app installed itself at the versions this release was tested with (engine-versions.ts),
// with no button and no setting. An engine the app did not install is never touched, nor is a copy newer than its
// target. Updates wait until no turn runs and no process runs the engine (a copy its driver refuses to run waits for its
// own processes alone), then install beside the old copy and switch only once the new one has started, with new turns on
// that engine held at its gate (engine-gate.ts) until the switch is done; a failure keeps the old copy and is tried
// again later.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { cliProbeEnvironment } from "./cli-probe.ts";
import { DATA_DIR, stripControlPlaneEnv } from "./config.ts";
import type { AnyProviderDriver, StandaloneRelease } from "./contracts.ts";
import { startDueTimer, type DueTimer } from "./due-timer.ts";
import { engineGate, type EngineGate } from "./engine-gate.ts";
import { acpHandshake } from "./engine-handshake.ts";
import { enginesBinDir, enginesPrefix, npmCopyVersion, npmLatestVersion, npmModulesIn, npmPackageOf, npmRunning } from "./engine-install.ts";
import { EngineInUse, npmCommandNames, removeNpmCopy, sweepNpmLeftovers, updateNpmEngineStaged, type StagedNpmUpdate } from "./engine-npm-update.ts";
import { installStandaloneEngine, standaloneAssetFor, standaloneCurrentVersion, standaloneEngineDir, type StandaloneInstallOptions } from "./engine-standalone.ts";
import { ENGINE_VERSIONS, LATEST, type EngineVersionPin } from "./engine-versions.ts";
import { imageCopyTooOld, orderImageEngines, runningImageVersion } from "./image-engines.ts";
import { liveCliCommands } from "./procs.ts";
import { isNewerVersion } from "./update-check.ts";

export const ENGINE_UPDATE_START_DELAY_MS = 2 * 60_000;
export const ENGINE_UPDATE_EVERY_MS = 24 * 60 * 60_000;
export const ENGINE_UPDATE_BUSY_RETRY_MS = 5 * 60_000;
const FIRST_RETRY_MS = 60 * 60_000;
const BELOW_MINIMUM_RETRY_CAP_MS = 6 * 60 * 60_000;
/** How long "Updated to" stays on the engine's row. */
const SHOW_UPDATED_MS = 7 * 24 * 60 * 60_000;
/** Once a new copy is ready, how long the switch waits for the engine to be free before trying another day. */
const SWITCH_WAIT_MS = 10 * 60_000;
const SWITCH_POLL_MS = 15_000;

/** A runtime the app manages itself (Antigravity): it installs each version beside the others and checks it. */
export interface ManagedRuntime {
  /** The version installed when a newer one is to be installed, else null; with the release channel that version came
   * from when the runtime has more than one. `skip` names the channels this pass already tried. `first`: nothing is
   * installed yet and this is the first install, which is not shown as an update. */
  older(skip?: readonly string[]): Promise<string | { version: string; channel: string; first?: true } | null>;
  /** Installs from `channel` (the one `older` named). Resolves with the version of the runtime it installed when that
   * is not the pinned one. */
  install(channel?: string): Promise<string | void>;
  /** The version this app installed here and the newest one, for Update all's row; null when it installed none. */
  versions?(): Promise<{ current: string; latest: string | null } | null>;
  folder: string;
}

export interface EnginePlan {
  driverKind: string;
  name: string;
  pin: EngineVersionPin;
  cli?: string;
  npm?: string;
  /** Only when it has a build for this computer. */
  standalone?: StandaloneRelease;
  managed?: ManagedRuntime;
}

export function enginePlans(drivers: readonly AnyProviderDriver[], managed: Readonly<Record<string, ManagedRuntime>> = {}): EnginePlan[] {
  return drivers.flatMap((driver) => {
    const pin = ENGINE_VERSIONS[driver.driverKind];
    if (!pin || !driver.install) return [];
    let cli: string | undefined;
    try {
      const value = (driver.defaultConfig() as { cli?: unknown })?.cli;
      cli = typeof value === "string" && value ? value : undefined;
    } catch {}
    const standalone = driver.install.standalone && standaloneAssetFor(driver.install.standalone) ? driver.install.standalone : undefined;
    return [{
      driverKind: driver.driverKind, name: driver.metadata.displayName, pin, cli,
      npm: npmPackageOf(driver.install) ?? undefined, standalone, managed: managed[driver.driverKind],
    }];
  });
}

export interface UpdateSteps {
  npmVersion(pkg: string, baseDir: string): string | null;
  npmLatest(pkg: string, baseDir: string): Promise<string>;
  updateNpm(options: StagedNpmUpdate): Promise<void>;
  removeNpm(pkg: string, baseDir: string): Promise<void>;
  sweep(baseDir: string): Promise<void>;
  standaloneVersion(release: StandaloneRelease, baseDir: string): string | null;
  installStandalone(release: StandaloneRelease, options: StandaloneInstallOptions): Promise<unknown>;
  handshake(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | null>;
  /** The version of the Cloud image's own copy of an npm package when that copy is the one that runs, with
   * OMB_IMAGE_ENGINES=1 (image-engines.ts); else null. */
  imageVersion(pkg: string, baseDir: string): string | null;
  /** After an npm copy changed: whether the image's copies or the data folder's go first on PATH. */
  orderPath(baseDir: string): void;
}

const STEPS: UpdateSteps = {
  npmVersion: npmCopyVersion,
  npmLatest: npmLatestVersion,
  updateNpm: updateNpmEngineStaged,
  removeNpm: removeNpmCopy,
  sweep: sweepNpmLeftovers,
  standaloneVersion: standaloneCurrentVersion,
  installStandalone: installStandaloneEngine,
  handshake: acpHandshake,
  imageVersion: (pkg, baseDir) => runningImageVersion(pkg, baseDir),
  orderPath: (baseDir) => { orderImageEngines(baseDir); },
};

export interface EngineUpdaterOptions {
  plans: readonly EnginePlan[];
  baseDir?: string;
  statePath: string;
  /** A turn is running somewhere on this server. */
  turnRunning(): boolean;
  /** The command lines of processes still running, to find one that runs an engine's copy. */
  liveCommands?(): Iterable<readonly string[]>;
  /** CLI paths set on engines: an npm copy one of them runs is kept. */
  configuredClis?(): readonly string[];
  /** After an update: engine statuses are read again. */
  updated?(): void;
  log?(line: string): void;
  now?(): number;
  steps?: Partial<UpdateSteps>;
  switchWait?: { forMs: number; everyMs: number };
  /** Where turns on an engine wait while its copy switches. */
  gate?: EngineGate;
  /** Disabled driver kinds: never checked, installed, updated or listed. */
  disabled?: () => ReadonlySet<string>;
}

interface EngineState {
  failures?: number;
  retryAt?: number;
  updatedTo?: string;
  /** Every version a pass moved this engine's channels to, `updatedTo` last. */
  updatedVersions?: string[];
  updatedAt?: number;
}

interface UpdaterState {
  checkedAt: number | null;
  engines: Record<string, EngineState>;
}

type Outcome =
  | { kind: "absent" | "current" | "busy" | "waiting" }
  | { kind: "updated"; from: string; to: string; moves?: Move[]; busyAfter?: true }
  | { kind: "failed"; from: string; to: string; reason: string; moves?: Move[]; busyAfter?: true };

type Move = { from: string; to: string; first?: true };

/** One engine the app installed, for Update all: `latest` is null while the newest npm release is not known yet. */
export interface EngineUpdateRow {
  driverKind: string;
  name: string;
  current: string;
  latest: string | null;
  state: "current" | "behind" | "updating" | "updated" | "waiting" | "failed";
  reason?: string;
}

export interface EngineUpdater {
  /** One pass over every engine now; resolves when it has finished. `force` ignores each engine's retry backoff (a
   * press of Update all); an engine in use still waits. */
  check(options?: { force?: boolean }): Promise<void>;
  /** A pass is running. */
  running(): boolean;
  /** Each engine the app installed, with the newest version; `fresh` asks npm for a `latest` pin's newest release. */
  engines(options?: { fresh?: boolean }): Promise<EngineUpdateRow[]>;
  /** `autoUpdated` for an engine updated in the last week, for its row in Settings: the version it runs, when a pass moved
   * more than one of its channels. */
  shown(driverKind: string, running?: string | null): { autoUpdated?: { version: string; at: number } };
  /** The earliest time a pass is due. */
  dueAt(): number;
  start(): DueTimer;
}

function inside(path: string, root: string): boolean {
  const full = resolve(path);
  return full === root || full.startsWith(`${root}${sep}`);
}

function readState(path: string): UpdaterState {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<UpdaterState>;
    return {
      checkedAt: typeof raw.checkedAt === "number" ? raw.checkedAt : null,
      engines: raw.engines && typeof raw.engines === "object" ? raw.engines : {},
    };
  } catch {
    return { checkedAt: null, engines: {} };
  }
}

export function createEngineUpdater(options: EngineUpdaterOptions): EngineUpdater {
  const baseDir = options.baseDir ?? DATA_DIR;
  const steps: UpdateSteps = { ...STEPS, ...options.steps };
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(line));
  const switchWait = options.switchWait ?? { forMs: SWITCH_WAIT_MS, everyMs: SWITCH_POLL_MS };
  const gate = options.gate ?? engineGate;
  const state = readState(options.statePath);
  const startedAt = now();
  let passed = false;
  let busyRetryAt: number | null = null;
  let running: Promise<void> | null = null;
  const lastOutcome = new Map<string, Outcome>();
  const knownLatest = new Map<string, string>();
  const switchedOff = (plan: EnginePlan): boolean => options.disabled?.().has(plan.driverKind) === true;
  const activePlans = () => {
    const off = options.disabled?.();
    return off?.size ? options.plans.filter((plan) => !off.has(plan.driverKind)) : options.plans;
  };

  const save = () => {
    try {
      mkdirSync(dirname(options.statePath), { recursive: true });
      writeFileAtomic(options.statePath, `${JSON.stringify(state)}\n`, { durable: false });
    } catch {}
  };

  /** The folders a copy of this engine lives in: a process whose command line reaches into one runs it. */
  const enginePaths = (plan: EnginePlan): string[] => {
    const npmPackages = [plan.npm, ...(plan.pin.formerNpm ?? [])].filter((pkg): pkg is string => Boolean(pkg));
    const modules = npmModulesIn(enginesPrefix(baseDir));
    return [
      ...npmPackages.map((pkg) => join(modules, ...pkg.split("/"))),
      ...(plan.cli ? [join(enginesBinDir(baseDir), plan.cli)] : []),
      ...(plan.standalone ? [standaloneEngineDir(plan.standalone.engine, baseDir)] : []),
      ...(plan.managed ? [plan.managed.folder] : []),
    ].map((path) => resolve(path));
  };

  /** No turn can run on this engine's copy before it is updated. */
  const unusable = (plan: EnginePlan): boolean => {
    const version = plan.pin.refusesOlder ? installedVersion(plan) : null;
    return version !== null && isNewerVersion(plan.pin.minimum, version);
  };

  /** A turn runs that may be on this engine, or a process runs one of its copies. */
  const engineInUse = (plan: EnginePlan): boolean => {
    if (options.turnRunning() && !unusable(plan)) return true;
    const roots = enginePaths(plan);
    for (const line of options.liveCommands?.() ?? liveCliCommands()) {
      // A prefix match: Windows runs an npm command through `<name>.cmd` beside the path named here.
      if (line.some((part) => roots.some((root) => resolve(part).startsWith(root)))) return true;
    }
    return false;
  };

  /** In use, or an install from Settings is running npm for it. */
  const engineBusy = (plan: EnginePlan): boolean =>
    engineInUse(plan) || [plan.npm, ...(plan.pin.formerNpm ?? [])].some((pkg) => pkg && npmRunning(pkg, baseDir));

  /** Run just before a new copy takes over: it must answer the engine's handshake, and the engine must be free. The
   * engine's gate is shut from then until `switching.open()`, once the switch is done or failed. */
  const beforeSwitch = (plan: EnginePlan, aborted: { busy: boolean }, switching: { open?: () => void }) => async (command: string): Promise<string | null> => {
    if (switchedOff(plan)) {
      aborted.busy = true;
      return "it was disabled";
    }
    if (plan.pin.acp) {
      const env = { ...cliProbeEnvironment(), ...plan.standalone?.runEnv };
      stripControlPlaneEnv(env as Record<string, string | undefined>);
      const refused = await steps.handshake(command, plan.pin.acp, env);
      if (refused) return refused;
    }
    for (const until = now() + switchWait.forMs; ;) {
      if (switchedOff(plan)) {
        aborted.busy = true;
        return "it was disabled";
      }
      if (!engineInUse(plan)) {
        const open = await gate.shut(plan.driverKind);
        if (open && !switchedOff(plan) && !engineInUse(plan)) {
          switching.open = open;
          return null;
        }
        open?.();
      }
      if (now() >= until) {
        aborted.busy = true;
        return "it is still in use";
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, switchWait.everyMs).unref?.());
    }
  };

  const configuredInto = (pkg: string): boolean => {
    const folder = resolve(join(npmModulesIn(enginesPrefix(baseDir)), ...pkg.split("/")));
    const commands = npmCommandNames(folder, pkg)
      .flatMap((name) => [name, `${name}.cmd`, `${name}.ps1`])
      .map((entry) => resolve(join(enginesBinDir(baseDir), entry)));
    return (options.configuredClis?.() ?? []).some((cli) => inside(cli, folder) || commands.includes(resolve(cli)));
  };

  async function updateStandalone(plan: EnginePlan, release: StandaloneRelease): Promise<Outcome> {
    const current = steps.standaloneVersion(release, baseDir);
    const npmCopies = [plan.npm, ...(plan.pin.formerNpm ?? [])]
      .filter((pkg): pkg is string => Boolean(pkg))
      .map((pkg) => ({ pkg, version: steps.npmVersion(pkg, baseDir) }))
      .filter((copy): copy is { pkg: string; version: string } => copy.version !== null);
    if (current === null && npmCopies.length === 0) return { kind: "absent" };
    const from = current ?? npmCopies[0]!.version;
    let outcome: Outcome = { kind: "current" };
    if (current === null || isNewerVersion(release.version, current)) {
      if (engineBusy(plan)) return { kind: "busy" };
      if (switchedOff(plan)) return { kind: "waiting" };
      const aborted = { busy: false };
      const switching: { open?: () => void } = {};
      try {
        await steps.installStandalone(release, { baseDir, beforeSwitch: beforeSwitch(plan, aborted, switching) });
      } catch (error) {
        if (aborted.busy) return { kind: "waiting" };
        return { kind: "failed", from, to: release.version, reason: error instanceof Error ? error.message : String(error) };
      } finally {
        switching.open?.();
      }
      outcome = { kind: "updated", from, to: release.version };
    }
    // The npm copies an earlier install left go only once the app's own build is in place, and never one a setting runs.
    for (const { pkg } of npmCopies) {
      if (switchedOff(plan) || engineBusy(plan) || configuredInto(pkg)) continue;
      await steps.removeNpm(pkg, baseDir).catch((error: unknown) => {
        if (!(error instanceof EngineInUse)) log(`Engine update: ${plan.name}'s old copy (${pkg}) could not be removed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return outcome;
  }

  async function updateNpm(plan: EnginePlan, pkg: string): Promise<Outcome> {
    const current = steps.npmVersion(pkg, baseDir);
    if (current === null) return { kind: "absent" };
    // The image's copy runs instead of one here no newer than it: nothing to download, unless the driver needs a newer
    // one than the image carries, or a saved CLI path runs this copy.
    const image = steps.imageVersion(pkg, baseDir);
    if (image !== null && !isNewerVersion(current, image) && !imageCopyTooOld(plan.pin, image) && !configuredInto(pkg)) return { kind: "current" };
    if (engineBusy(plan)) return { kind: "busy" };
    let target = plan.pin.target;
    if (target === LATEST) {
      try {
        target = await steps.npmLatest(pkg, baseDir);
      } catch (error) {
        return { kind: "failed", from: current, to: LATEST, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    if (!isNewerVersion(target, current)) return { kind: "current" };
    if (switchedOff(plan)) return { kind: "waiting" };
    const aborted = { busy: false };
    const switching: { open?: () => void } = {};
    try {
      await steps.updateNpm({ pkg, version: target, baseDir, cli: plan.cli, beforeSwitch: beforeSwitch(plan, aborted, switching) });
    } catch (error) {
      if (aborted.busy || error instanceof EngineInUse) return { kind: "waiting" };
      return { kind: "failed", from: current, to: target, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      switching.open?.();
    }
    steps.orderPath(baseDir);
    return { kind: "updated", from: current, to: target };
  }

  async function installManaged(plan: EnginePlan, managed: ManagedRuntime, older: string, channel: string | undefined): Promise<Outcome> {
    let installed: string | void;
    try {
      installed = await managed.install(channel);
    } catch (error) {
      return { kind: "failed", from: older, to: plan.pin.target, reason: error instanceof Error ? error.message : String(error) };
    }
    const to = installed ?? plan.pin.target;
    return to === older ? { kind: "failed", from: older, to, reason: "the install left the same version in place" } : { kind: "updated", from: older, to };
  }

  /** Each channel is tried once a pass; one channel's failure is the pass's outcome (so it is retried), and never keeps
   * another channel from updating. */
  async function updateManaged(plan: EnginePlan, managed: ManagedRuntime): Promise<Outcome> {
    const tried: string[] = [];
    const moves: Move[] = [];
    let failed: Extract<Outcome, { kind: "failed" }> | undefined;
    let busyAfter = false;
    for (;;) {
      if (switchedOff(plan)) break;
      const found = await managed.older(tried);
      if (found === null || switchedOff(plan)) break;
      if (engineBusy(plan)) {
        if (!moves.length && !failed) return { kind: "busy" };
        busyAfter = true;
        break;
      }
      const { version: older, channel, first } = typeof found === "string" ? { version: found, channel: undefined, first: undefined } : found;
      const outcome = await installManaged(plan, managed, older, channel);
      if (outcome.kind === "updated") moves.push({ from: outcome.from, to: outcome.to, ...(first ? { first } : {}) });
      else if (outcome.kind === "failed") failed ??= outcome;
      if (channel === undefined || tried.includes(channel)) break;
      tried.push(channel);
    }
    const busy = busyAfter ? { busyAfter: true as const } : {};
    if (failed) return { ...failed, ...(moves.length ? { moves } : {}), ...busy };
    const last = moves.at(-1);
    return last ? { kind: "updated", ...last, moves, ...busy } : { kind: "absent" };
  }

  const updateOne = (plan: EnginePlan): Promise<Outcome> => {
    if (plan.standalone) return updateStandalone(plan, plan.standalone);
    if (plan.npm) return updateNpm(plan, plan.npm);
    if (plan.managed) return updateManaged(plan, plan.managed);
    return Promise.resolve({ kind: "absent" });
  };

  const retryDelay = (plan: EnginePlan, from: string, failures: number): number => {
    const cap = isNewerVersion(plan.pin.minimum, from) ? BELOW_MINIMUM_RETRY_CAP_MS : ENGINE_UPDATE_EVERY_MS;
    return Math.min(cap, FIRST_RETRY_MS * 2 ** Math.min(failures - 1, 10));
  };

  async function pass(force = false): Promise<void> {
    await steps.sweep(baseDir).catch(() => {});
    let waiting = false;
    let changed = false;
    for (const plan of activePlans()) {
      if (switchedOff(plan)) continue;
      const engine = state.engines[plan.driverKind] ?? {};
      if (!force && engine.retryAt !== undefined && engine.retryAt > now()) continue;
      let outcome: Outcome;
      try {
        outcome = await updateOne(plan);
      } catch (error) {
        outcome = { kind: "failed", from: "?", to: plan.pin.target, reason: error instanceof Error ? error.message : String(error) };
      }
      lastOutcome.set(plan.driverKind, outcome);
      if (outcome.kind === "busy" || outcome.kind === "waiting" || ("busyAfter" in outcome && outcome.busyAfter)) waiting = true;
      const moves = outcome.kind === "updated" ? outcome.moves ?? [{ from: outcome.from, to: outcome.to }] : outcome.kind === "failed" ? outcome.moves ?? [] : [];
      for (const move of moves) log(move.first ? `Engine update: ${plan.name} ${move.to} installed` : `Engine update: ${plan.name} ${move.from} → ${move.to}`);
      const shownMoves = moves.filter((move) => !move.first);
      const moved = shownMoves.length ? { updatedTo: shownMoves.at(-1)!.to, updatedVersions: shownMoves.map((move) => move.to), updatedAt: now() } : {};
      if (moves.length) changed = true;
      if (outcome.kind === "updated") {
        state.engines[plan.driverKind] = moved;
      } else if (outcome.kind === "failed") {
        const failures = (engine.failures ?? 0) + 1;
        // A channel the pass did not reach for a turn is due in minutes, not on the failed channel's backoff.
        const retryAt = now() + (outcome.busyAfter ? ENGINE_UPDATE_BUSY_RETRY_MS : retryDelay(plan, outcome.from, failures));
        state.engines[plan.driverKind] = { ...engine, ...moved, failures, retryAt };
        log(`Engine update: ${plan.name} stays on ${outcome.from}; ${outcome.to} could not be installed (${outcome.reason.split("\n")[0]}). Trying again later.`);
      } else if (engine.failures) {
        state.engines[plan.driverKind] = { updatedTo: engine.updatedTo, updatedVersions: engine.updatedVersions, updatedAt: engine.updatedAt };
      }
    }
    passed = true;
    busyRetryAt = waiting ? now() + ENGINE_UPDATE_BUSY_RETRY_MS : null;
    if (!waiting) state.checkedAt = now();
    save();
    if (changed) options.updated?.();
  }

  const dueAt = (): number => {
    if (!passed) return startedAt + (activePlans().some(unusable) ? 0 : ENGINE_UPDATE_START_DELAY_MS);
    const times = [(state.checkedAt ?? startedAt) + ENGINE_UPDATE_EVERY_MS];
    if (busyRetryAt !== null) times.push(busyRetryAt);
    const off = options.disabled?.();
    for (const [driverKind, engine] of Object.entries(state.engines)) {
      if (off?.has(driverKind)) continue;
      if (engine.failures && engine.retryAt !== undefined) times.push(engine.retryAt);
    }
    return Math.min(...times);
  };

  const check = (checkOptions: { force?: boolean } = {}): Promise<void> => {
    running ??= pass(checkOptions.force === true).finally(() => { running = null; });
    return running;
  };

  const installedVersion = (plan: EnginePlan): string | null => {
    const standalone = plan.standalone ? steps.standaloneVersion(plan.standalone, baseDir) : null;
    if (standalone) return standalone;
    for (const pkg of [plan.npm, ...(plan.pin.formerNpm ?? [])]) {
      const version = pkg ? steps.npmVersion(pkg, baseDir) : null;
      if (version) return version;
    }
    return null;
  };

  async function newest(plan: EnginePlan, fresh: boolean): Promise<string | null> {
    if (plan.standalone) return plan.standalone.version;
    if (plan.pin.target !== LATEST) return plan.pin.target;
    if (!plan.npm) return null;
    if (fresh || !knownLatest.has(plan.npm)) {
      try {
        knownLatest.set(plan.npm, await steps.npmLatest(plan.npm, baseDir));
      } catch {
        return knownLatest.get(plan.npm) ?? null;
      }
    }
    return knownLatest.get(plan.npm) ?? null;
  }

  async function engines({ fresh = false } = {}): Promise<EngineUpdateRow[]> {
    const rows: EngineUpdateRow[] = [];
    for (const plan of activePlans()) {
      if (switchedOff(plan)) continue;
      const copy = installedVersion(plan);
      const managed = !copy && plan.managed?.versions ? await plan.managed.versions().catch(() => null) : null;
      const current = copy ?? managed?.current;
      if (!current) continue;
      const latest = managed ? managed.latest : await newest(plan, fresh);
      const behind = latest !== null && isNewerVersion(latest, current);
      const last = lastOutcome.get(plan.driverKind);
      const row: EngineUpdateRow = { driverKind: plan.driverKind, name: plan.name, current, latest, state: behind ? "behind" : "current" };
      if (running && behind) row.state = "updating";
      else if (last?.kind === "updated" && !behind) row.state = "updated";
      else if ((last?.kind === "busy" || last?.kind === "waiting") && behind) row.state = "waiting";
      else if (last?.kind === "failed" && (behind || latest === null)) Object.assign(row, { state: "failed", reason: last.reason.split("\n")[0] });
      rows.push(row);
    }
    const off = options.disabled?.();
    return off?.size ? rows.filter((row) => !off.has(row.driverKind)) : rows;
  }

  return {
    check,
    running: () => running !== null,
    engines,
    dueAt,
    shown(driverKind, running) {
      if (options.disabled?.().has(driverKind)) return {};
      const engine = state.engines[driverKind];
      if (!engine?.updatedTo || engine.updatedAt === undefined || now() - engine.updatedAt >= SHOW_UPDATED_MS) return {};
      const versions = engine.updatedVersions ?? [engine.updatedTo];
      const version = running ? versions.find((one) => one === running) : engine.updatedTo;
      return version ? { autoUpdated: { version, at: engine.updatedAt } } : {};
    },
    start() {
      return startDueTimer({
        now,
        next: dueAt,
        retryMs: ENGINE_UPDATE_BUSY_RETRY_MS,
        run: () => (now() >= dueAt() ? check() : undefined),
        onError: (error) => log(`Engine update: ${error instanceof Error ? error.message : String(error)}`),
      });
    },
  };
}
