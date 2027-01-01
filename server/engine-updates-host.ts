import { join } from "node:path";

import { DATA_DIR } from "./config.ts";
import { currentDisabledEngines } from "./disabled-engines.ts";
import type { AnyProviderDriver } from "./contracts.ts";
import { validateAntigravityRuntime } from "./drivers/antigravity-acp.ts";
import { ANTIGRAVITY_CLI_FIRST } from "./drivers/antigravity-cli-install.ts";
import { antigravityCliTarget } from "./drivers/antigravity-cli-release.ts";
import {
  antigravityCliUpdate, antigravityCliVersions, antigravityManagedInstallAvailable, antigravityNothingInstalled, foundAntigravityCli, foundCliServes, installAntigravityRuntime,
  isAntigravityNativeAlias, type AntigravityInstallOptions,
} from "./drivers/antigravity-runtime.ts";
import { antigravityRuntimesRoot } from "./engine-roots.ts";
import { createEngineUpdater, enginePlans, type EngineUpdater, type ManagedRuntime } from "./engine-updates.ts";

type Selection = { instanceId?: string } | undefined;

/** Someone on this server uses Antigravity: an added Google account, the account's path set to the CLI, or a bot (or one
 * of its tasks) or the default model on an Antigravity account. The built-in account every home lists does not count. */
export function antigravityInUse(
  instances: Readonly<Record<string, { driver: string; config?: unknown }>>,
  selections: Iterable<Selection>,
): boolean {
  const ids = new Set(Object.entries(instances).filter(([, entry]) => entry.driver === "antigravityAgent").map(([id]) => id));
  for (const id of ids) {
    const cli = (instances[id]!.config as { cli?: unknown } | undefined)?.cli;
    if (id !== "antigravity" || (typeof cli === "string" && isAntigravityNativeAlias(cli))) return true;
  }
  for (const selection of selections) if (selection?.instanceId && ids.has(selection.instanceId)) return true;
  return false;
}

/** Google's Antigravity CLI, updated from its channel; a computer with the retired Classic runtime gets the CLI in its
 * place. On a computer with no Antigravity runtime at all, the CLI is installed when the server is opted in
 * (OMB_ANTIGRAVITY_NATIVE_CLI=1) or Antigravity is in use here, unless the person installed the CLI here themselves;
 * otherwise nothing is downloaded until the card's install. */
export function antigravityManagedRuntime(
  options: Pick<AntigravityInstallOptions, "baseDir" | "fetchImpl" | "cliRelease" | "validate"> & {
    latest?: NonNullable<Parameters<typeof antigravityCliUpdate>[0]>["latest"];
    /** Antigravity is in use on this server. */
    wanted?: () => boolean;
    /** The opt-in, read at start; given in tests. */
    cliFirst?: boolean;
    /** An install starts or ends: the cards read the engine again. */
    changed?: () => void;
    /** The person installed the CLI here themselves; given in tests. */
    foundCli?: () => Promise<boolean>;
  } = {},
): ManagedRuntime {
  const firstInstall = async (): Promise<boolean> =>
    antigravityCliTarget(process.platform, process.arch) !== null
    && ((options.cliFirst ?? ANTIGRAVITY_CLI_FIRST) || options.wanted?.() === true)
    && await antigravityNothingInstalled(options.baseDir)
    && !(await (options.foundCli ?? (async () => foundCliServes(await foundAntigravityCli())))());
  return {
    older: async (skip = []) => {
      if (!skip.includes("native") && await firstInstall()) return { version: "none", channel: "native", first: true };
      const cli = skip.includes("native") ? null : await antigravityCliUpdate({ baseDir: options.baseDir, latest: options.latest });
      return cli ? { version: cli, channel: "native" } : null;
    },
    install: async () => {
      options.changed?.();
      try {
        return (await installAntigravityRuntime({
          validate: options.validate ?? validateAntigravityRuntime,
          baseDir: options.baseDir,
          fetchImpl: options.fetchImpl,
          cliRelease: options.cliRelease,
        })).version ?? undefined;
      } finally {
        options.changed?.();
      }
    },
    versions: () => antigravityCliVersions({ baseDir: options.baseDir, latest: options.latest }),
    folder: antigravityRuntimesRoot(options.baseDir ?? DATA_DIR),
  };
}

function managedRuntimes(wanted: () => boolean, changed: () => void): Record<string, ManagedRuntime> {
  if (!antigravityManagedInstallAvailable()) return {};
  return { antigravityAgent: antigravityManagedRuntime({ wanted, changed }) };
}

/** The server's engine updater; `start()` it once the server is up. */
export function engineUpdatesFor(deps: {
  drivers: readonly AnyProviderDriver[];
  turnRunning(): boolean;
  configuredClis(): readonly string[];
  /** Antigravity is in use on this server (antigravityInUse). */
  antigravityWanted?(): boolean;
  /** Disabled driver kinds: skipped by checks, installs and update listings. */
  disabled?(): ReadonlySet<string>;
  updated(): void;
}): EngineUpdater {
  const disabled = deps.disabled ?? currentDisabledEngines;
  return createEngineUpdater({
    plans: enginePlans(deps.drivers, managedRuntimes(() => !disabled().has("antigravityAgent") && deps.antigravityWanted?.() === true, deps.updated)),
    statePath: join(DATA_DIR, "providers", "engine-updates.json"),
    turnRunning: deps.turnRunning,
    configuredClis: deps.configuredClis,
    disabled,
    updated: deps.updated,
  });
}
