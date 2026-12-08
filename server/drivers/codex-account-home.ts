// An added ChatGPT account (`authMode: "chatgpt-plan"`) keeps its sign-in in a folder of its own. In the desktop app it
// signs in in the person's browser, and MausBot holds its tokens. Where that browser cannot reach this server back
// (a Cloud, a hosted workspace, a server of the person's own such as a VPS), Codex's own device-code login writes into
// the account's own Codex home instead, so
// several ChatGPT accounts stay signed in side by side and none of them uses another's login. The first Codex account
// keeps the person's Codex home ($CODEX_HOME or ~/.codex).
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { DATA_DIR } from "../config.ts";
import { cloudHomeConfigured } from "../cloud-home.ts";
import { hostedWorkspaceConfigured } from "../enterprise.ts";
import type { ServerInstall } from "../../packages/phone-protocol/src/environment.ts";
import { serverInstall } from "../environment.ts";

/** One folder per added account, named by a hash of its instance id. */
export function chatgptAccountDirectory(instanceId: string, dataDir: string = DATA_DIR): string {
  return join(dataDir, "providers", "chatgpt-plan", createHash("sha256").update(instanceId).digest("hex"));
}

/** The account's own Codex home: its login (auth.json), model list and chats. */
export function chatgptAccountHome(instanceId: string, dataDir: string = DATA_DIR): string {
  return join(chatgptAccountDirectory(instanceId, dataDir), "codex");
}

/** Running from the TypeScript sources (a checkout, its tests), not a built server. */
const FROM_SOURCE = import.meta.url.endsWith(".ts");

/** A ChatGPT-plan account on a server whose browser sign-in cannot call back: it signs in with Codex's device code.
 * That is a Cloud, a hosted workspace, or a server of the person's own (installed with npm, npx, Docker or Podman, as
 * Settings → Devices → Your own server does): its browser sign-in could only finish in a browser on that machine, which a
 * VPS does not have. The desktop app's own server and a source checkout keep the browser sign-in, and a server account
 * that already holds a browser sign-in (credentials.json in its folder) keeps it, so nobody is signed out. */
export function chatgptAccountSignsInByDevice(
  config: unknown,
  env: NodeJS.ProcessEnv = process.env,
  instanceId?: string,
  { dataDir = DATA_DIR, install = () => FROM_SOURCE ? "source" : serverInstall(env) }: { dataDir?: string; install?: () => ServerInstall } = {},
): boolean {
  if ((config as { authMode?: unknown } | null | undefined)?.authMode !== "chatgpt-plan") return false;
  if (hostedWorkspaceConfigured(env) || cloudHomeConfigured(env)) return true;
  if (env.OMB_DESKTOP_PARENT === "1" || install() === "source") return false;
  return instanceId === undefined || !existsSync(join(chatgptAccountDirectory(instanceId, dataDir), "credentials.json"));
}
