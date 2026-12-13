// The development profile: the one place `pnpm dev`, `pnpm dev:server` and `pnpm dev:desktop` get their data folder, home,
// Electron profile and ports, so none of them can reach the installed app's data or ports.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_SERVER_PORTS, DEV_UI_PORTS } from "../shared/dev-profile-ports.ts";
import { verificationServerEnvironment } from "./control-omb.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FAKE_CLI = join(ROOT, "server", "testing", "fake-claude-cli.ts");

export const DEV_PORTS = Object.freeze({ server: 18899, ui: 5299 });


/** What the installed app, `openmausbot serve`, the companion and the browser egress allow-list use. */
export const RESERVED_PORTS: readonly number[] = Object.freeze([
  5199, 6080, 8798, 8799, 8800, 8810, 8811, 8812, 18798, 18799, 28798, 28799,
]);

export interface DevProfile {
  dir: string;
  dataDir: string;
  userData: string;
  serverPort: number;
  webhookPort: number;
  uiPort: number;
}

export class DevProfileError extends Error {}

function port(value: string | undefined, fallback: number, name: string, window: { first: number; last: number }): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < window.first || parsed > window.last) throw new DevProfileError(`${name} must be a port from ${window.first} to ${window.last}, the range an installed app's browser cannot reach`);
  return parsed;
}

export function resolveDevProfile(env: NodeJS.ProcessEnv, root = ROOT): DevProfile {
  const dir = resolve(env.OMB_DEV_PROFILE_DIR || join(root, ".omb-dev"));
  const serverPort = port(env.OMB_DEV_PORT, DEV_PORTS.server, "OMB_DEV_PORT", DEV_SERVER_PORTS);
  return {
    dir,
    dataDir: join(dir, "data"),
    userData: join(dir, "electron"),
    serverPort,
    webhookPort: serverPort + 1,
    uiPort: port(env.OMB_DEV_UI_PORT, DEV_PORTS.ui, "OMB_DEV_UI_PORT", DEV_UI_PORTS),
  };
}

/** The path with every symlink in its existing part resolved, so a link into an installed folder cannot hide there. */
function canonical(path: string): string {
  const missing: string[] = [];
  let existing = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(existing), ...missing.reverse());
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(path);
      missing.push(existing.slice(parent.length).split(sep).filter(Boolean).join(sep));
      existing = parent;
    }
  }
}

function overlaps(a: string, b: string): boolean {
  const inside = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  return inside(a, b) || inside(b, a);
}

/** The folders the installed app owns: its data, its legacy data and its Electron profile on each platform. */
export function installedAppFolders(
  home = homedir(),
  appData = process.env.APPDATA ?? join(home, "AppData", "Roaming"),
  configHome = process.env.XDG_CONFIG_HOME || join(home, ".config"),
): string[] {
  const names = ["openmausbot", "OpenMausBot"];
  const profiles = [appData, configHome, join(home, "Library", "Application Support")].flatMap((base) => names.map((name) => join(base, name)));
  return [join(home, ".openmausbot"), join(home, ".opengrokbot"), ...profiles];
}

/** Throws unless every folder and port of the profile is clear of the installed app. */
export function assertIsolated(profile: DevProfile, installed = installedAppFolders()): void {
  const own = [profile.dir, profile.dataDir, profile.userData];
  for (const folder of installed) {
    for (const mine of own) {
      if (overlaps(canonical(mine), canonical(folder))) {
        throw new DevProfileError(`${mine} overlaps ${folder}, which belongs to the installed app; choose another OMB_DEV_PROFILE_DIR`);
      }
    }
  }
  const ports = [profile.serverPort, profile.webhookPort, profile.uiPort];
  for (const value of ports) {
    if (RESERVED_PORTS.includes(value)) throw new DevProfileError(`port ${value} is one the installed app uses; choose another`);
  }
  if (new Set(ports).size !== ports.length) throw new DevProfileError("the server, webhook and UI ports must differ");
}

/** The sealed fake-engine environment of `control-omb launch`, on the profile's own folder and ports. */
export function devEnvironment(profile: DevProfile, parentEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...verificationServerEnvironment(parentEnv, profile.dataDir, profile.serverPort),
    OMB_WEBHOOK_PORT: String(profile.webhookPort),
    OMB_UI_PORT: String(profile.uiPort),
    ELECTRON_START_URL: `http://127.0.0.1:${profile.uiPort}`,
    OMB_DEV_PROFILE: profile.dir,
  };
}

/** The only engine a development profile has: the repository's fake Claude. */
export function devConfig(): Record<string, unknown> {
  return {
    features: { smartSetupChoices: false },
    instances: { fake: { driver: "claudeAgent", displayName: "Development fake engine", config: { cli: FAKE_CLI } } },
  };
}

/** Electron on Linux exits at startup without a connection to the display; nothing else of the parent's environment follows. */
export function displayVariables(parent: NodeJS.ProcessEnv, platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== "linux") return {};
  const names = ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"];
  const shown: NodeJS.ProcessEnv = Object.fromEntries(names.filter((name) => parent[name]).map((name) => [name, parent[name]]));
  if (shown.DISPLAY && !shown.XAUTHORITY) shown.XAUTHORITY = join(parent.HOME || homedir(), ".Xauthority");
  return shown;
}
