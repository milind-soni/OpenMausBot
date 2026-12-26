// The person's own Copilot CLI, and this app's engine process (bridge.ts) that runs it.
import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";
import { ENGINE_VERSIONS } from "../../engine-versions.ts";
import { findCliCandidates, resolveCliSpawn, sealedFixture } from "../../env-path.ts";
import { serverVersion } from "../../environment.ts";
import { resolveProxy } from "../../proxy-paths.ts";

export const COPILOT_DRIVER = "copilotAgent";
export const COPILOT_NAME = "GitHub Copilot";
export const COPILOT_INSTALL = "npm install -g @github/copilot";

export type Env = Record<string, string | undefined>;

const { target, minimum } = ENGINE_VERSIONS[COPILOT_DRIVER];
/** Why the installed CLI cannot run at all, by the engine process's word for it. */
export const CLI_PROBLEMS: Readonly<Partial<Record<string, string>>> = {
  old_cli: `This ${COPILOT_NAME} CLI is too old: it needs to be version ${minimum} or newer. Install a newer one in Settings → AI → Providers, or with ${COPILOT_INSTALL}, then try again.`,
  new_cli: `This ${COPILOT_NAME} CLI is newer than this app can run. Update the app, or install version ${target} with ${COPILOT_INSTALL}@${target}.`,
  bad_settings: `${COPILOT_NAME} could not read its own settings. Fix or remove settings.json and config.json in its .copilot folder, then try again.`,
};

const BRIDGE = resolveProxy("drivers/copilot/bridge");
/** The engine process runs on this app's own program, which in the desktop app is Electron. */
export const BRIDGE_ENV = { ELECTRON_RUN_AS_NODE: "1" } as const;

/** Tests run it on a stand-in SDK; only a test runner or a verification server can name one. */
const testSdk = () => process.env.VITEST || sealedFixture() ? process.env.OMB_COPILOT_TEST_SDK : undefined;

/** The program behind the configured CLI. Throws what starting it would run into. */
export function findCopilot(cli: string, env: Env): { path: string; args: string[] } {
  const { command, args } = resolveCliSpawn(cli, [], env as NodeJS.ProcessEnv);
  let refusal: unknown = Object.assign(new Error(`${command} is not installed`), { code: "ENOENT" });
  for (const path of findCliCandidates(command, env.PATH ?? "")) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return { path: resolve(path), args };
    } catch (error) {
      refusal = error;
    }
  }
  throw refusal;
}

/** What starts the engine process: for chats, or for one `errand` about the account. */
export function bridgeArgs({ path, args }: { path: string; args: string[] }, errand: string[] = []): string[] {
  const sdk = testSdk();
  return [
    BRIDGE, ...errand, "--cli", path, ...args.map((arg) => `--cli-arg=${arg}`),
    "--app-version", serverVersion(), ...(sdk ? ["--sdk-module", sdk] : []),
  ];
}

/** Why the engine process gave up on an errand, in its own word, and what Copilot said, for a log. */
export function errandFailure(output: string): { failure: string; said: string } | null {
  const match = /^failed: (\w+)\r?\ncopilot: ([\s\S]*)$/m.exec(output);
  return match ? { failure: match[1], said: match[2].trim() } : null;
}
