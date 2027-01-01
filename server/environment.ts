// Served without auth at /.well-known/openmausbot/environment, so a saved connection can check it still reaches the same server.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { cliPrefix } from "./cli-invocation.ts";
import type { EnvironmentDescriptor, ServerInstall } from "../packages/phone-protocol/src/environment.ts";
import { SERVER_ROOT } from "./proxy-paths.ts";
import { EXTENSION_PROTOCOL, MIN_EXTENSION_VERSION } from "../shared/mausbot-protocol.ts";

export type { EnvironmentDescriptor, ServerInstall };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hasCode(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

function readEnvironmentId(file: string): string | undefined {
  let contents: string;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new Error(`Cannot read the existing environment identity at ${file}; refusing to replace it.`, {
      cause: error,
    });
  }

  const id = contents.trim();
  if (!UUID_PATTERN.test(id)) {
    throw new Error(`The existing environment identity at ${file} is not a valid UUID; refusing to replace it.`);
  }
  return id;
}

/** Read or create the id. Written once, never rotated by the server itself. */
export function loadEnvironmentId(dataDir: string): string {
  const file = join(dataDir, "environment-id");
  const existing = readEnvironmentId(file);
  if (existing) return existing;

  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const id = randomUUID();
  const temporaryFile = join(directory, `.environment-id.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | undefined;

  try {
    descriptor = openSync(temporaryFile, "wx", 0o600);
    writeFileSync(descriptor, id + "\n", "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;

    try {
      // A hard link publishes atomically without replacing, unlike rename, which overwrites on POSIX.
      linkSync(temporaryFile, file);
      return id;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const winner = readEnvironmentId(file);
      if (winner) return winner;
      throw new Error(`The environment identity at ${file} disappeared while it was being created.`);
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporaryFile);
    } catch {
    }
  }
}

let stamp: string | undefined;
/** This server's release and, on a Cloud, its image: what it runs changes with either, the engines' CLIs included. */
export function buildStamp(): string {
  stamp ??= [serverVersion(), process.env.OMB_CLOUD_IMAGE?.trim()].filter(Boolean).join(" ");
  return stamp;
}

/** The desktop's own version, else the bundle's package.json (scripts/bundle-server.mjs), else the checkout's. */
export function serverVersion(root = SERVER_ROOT): string {
  const fromEnv = process.env.OMB_APP_VERSION?.trim();
  if (fromEnv) return fromEnv;
  for (const file of [join(root, "package.json"), join(root, "..", "package.json")]) {
    try {
      const version = Reflect.get(Object(JSON.parse(readFileSync(file, "utf8"))), "version");
      if (typeof version === "string" && version) return version;
    } catch {
    }
  }
  return "unknown";
}

const RELEASE_VERSION = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** The version to tell the control plane, or none: it records what it is told, and stops serving a public address to a
 * version below its minimum, so a version this server could not read must not stand in for the release it runs. */
export function reportableServerVersion(version = serverVersion()): string | undefined {
  return RELEASE_VERSION.test(version) ? version : undefined;
}

/** How this server was started: the rootless Podman service (its unit sets OMB_PODMAN_SERVICE), the Docker image
 * (OMB_CLI_PREFIX, or Docker's own /.dockerenv), a checkout, npx, or a global install. */
export function serverInstall(env: NodeJS.ProcessEnv = process.env, script = process.argv[1] ?? "", docker = () => existsSync("/.dockerenv")): ServerInstall {
  if (env.OMB_PODMAN_SERVICE?.trim()) return "podman-service";
  const prefix = cliPrefix(env, script);
  if (prefix.includes("docker") || docker()) return "docker";
  if (prefix === "pnpm omb" || script.endsWith(".ts")) return "source";
  return prefix === "npx openmausbot" ? "npx" : "global";
}

/** What a server only its one owner signs in to takes from that owner's own desktop by default: told in the owner's own
 * /api/auth/session answer, never in the description anyone may read before pairing. */
export const OWNER_LENDING = Object.freeze({ sharedComputers: true, lendingDetails: true, commandTimeouts: true, longCommands: true, fileEdits: true, parallelJobs: true, lentMcp: true, mcpCaller: true } as const);

export function environmentDescriptor(input: { environmentId: string; desktopManaged: boolean; emailSignIn?: boolean; sharedComputers?: boolean; cloudHome?: boolean; cloudTeam?: boolean; ownHome?: boolean; cloudBotMove?: boolean; botLink?: boolean; label?: string; /** A personal Cloud's name, in place of the machine's host name, and said to the same callers. */ cloudName?: string; emailApp?: boolean; hostedApp?: boolean;
  /** MausBot's browser link opens here: a place that lends the person's Chrome, never a team Cloud or a hosted workspace. */
  link?: boolean;
  /** MausBot may sign in through this desktop app: it is one, and it trusts some extension ID (OMB_EXTENSION_IDS). */
  extensionLogin?: boolean;
  /** This place trusts some extension ID: a code MausBot redeems here is bound to its copy. */
  extensionTrusted?: boolean;
  /** Security: false for a caller who has not signed in (GET /.well-known/openmausbot/environment). A stranger learns no
   * host name (an unnamed server's label is "") and no operating system. `version` stays: released desktop apps read it
   * signed out, to confirm Update all and to say a saved server is behind. Unset: everything, as for a signed-in caller. */
  signedIn?: boolean;
  /** Asked from the server's own computer, where its terminal is. */
  atLoopback?: boolean }): EnvironmentDescriptor {
  const named = input.label?.trim() || process.env.OMB_ENVIRONMENT_LABEL?.trim() || process.env.OMB_SERVER_NAME?.trim();
  const signedIn = input.signedIn !== false;
  return {
    environmentId: input.environmentId,
    label: named || (signedIn ? input.cloudName ?? hostname() : ""),
    ...(signedIn ? { platform: process.platform } : {}),
    version: serverVersion(),
    capabilities: {
      remoteSessions: true,
      // Never advertise a protocol this server would refuse.
      // lendingDetails: a lent computer may say its platform, and this server remembers what was lent to it.
      ...(input.sharedComputers === true ? { sharedComputers: true as const, lendingDetails: true as const, commandTimeouts: true as const, longCommands: true as const, fileEdits: true as const, parallelJobs: true as const } : {}),
      ...(input.sharedComputers === true && input.cloudHome === true ? { deviceLink: true as const } : {}),
      ...(input.sharedComputers === true && input.cloudTeam !== true ? { lentMcp: true as const, mcpCaller: true as const } : {}),
      ...(input.sharedComputers === true && input.cloudHome === true && input.cloudTeam !== true ? { myChromeLink: true as const, computerAsks: true as const } : {}),
      // copyChief: a copy's Chief rule is decided here (server/cloud-send-kinds.ts applyBotFields).
      ...(input.cloudHome === true ? { cloudHome: true as const, move: 1 as const, copyChief: 1 as const } : {}),
      ...(input.ownHome === true && input.cloudHome !== true ? { move: 1 as const, botMove: input.desktopManaged ? 2 as const : 1 as const } : {}),
      // My Cloud takes part in a move of one bot with a server of the person's own only while nobody else can sign in there.
      ...(input.cloudHome === true && input.cloudTeam !== true && input.cloudBotMove === true ? { botMove: 1 as const } : {}),
      ...(input.botLink === true && input.cloudTeam !== true ? { botLink: 3 as const, ...(input.cloudHome === true ? { botLinkInvite: 1 as const } : !input.desktopManaged ? { botLinkDial: 1 as const } : {}), ...(!input.desktopManaged ? { botLinkCommands: 1 as const } : {}) } : {}),
      ...((input.cloudHome === true && input.cloudTeam !== true) || input.desktopManaged ? { moveBack: 1 as const } : {}),
      ...((input.cloudHome === true && input.cloudTeam !== true) || input.desktopManaged || input.ownHome === true ? { botCode: 1 as const } : {}),
      ...(input.cloudHome === true && input.cloudTeam === true ? { cloudTeam: true as const } : {}),
      selfUpdate: input.desktopManaged ? "desktop-managed" : "operator",
      ...(input.desktopManaged ? {} : { install: serverInstall(), ...(input.atLoopback === true && process.env.OMB_TERMINAL_START === "1" ? { terminalStart: true as const } : {}) }),
      emailSignIn: input.emailSignIn === true,
      // The phone app signs in by emailed code too (POST /api/auth/email/app-verify with platform ios or android).
      ...(input.emailSignIn === true ? { phoneEmail: 1 as const } : {}),
      jobs: true,
      // Never advertised where no extension is trusted: OMB_EXTENSION_IDS unset trusts none.
      ...((input.desktopManaged && input.extensionLogin === true) || input.extensionTrusted === true || input.emailApp === true || input.hostedApp === true || input.link === true ? {
        extension: {
          protocol: { ...EXTENSION_PROTOCOL }, minExtensionVersion: MIN_EXTENSION_VERSION,
          login: input.desktopManaged && input.extensionLogin === true, link: input.link === true && input.cloudTeam !== true && input.hostedApp !== true,
          emailApp: input.emailApp === true, hostedApp: input.hostedApp === true, bind: input.extensionTrusted === true,
        },
      } : {}),
    },
  };
}
