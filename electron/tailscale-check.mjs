// Runs only when the person presses Turn on or Check again on the Tailscale route (or the app starts with its share for
// other computers on), and only Tailscale's command-line tool: never the macOS app's executable, so the app is never
// opened or signed in. Never logs Tailscale's raw output (it can carry auth keys and node names).
import { execFile } from "node:child_process";
import { Resolver } from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isNodeName, isTailnetName, parseTailscaleProfiles, readTailscaleNetworkJson, readTailscaleStatusJson, tailnetInterfaceAddresses, tailscaleEnvironment } from "./tailnet.mjs";

export { tailscaleEnvironment };

/** Tailscale's command-line tool where its installers put it, then PATH. */
export const TAILSCALE_CLI_PATHS = Object.freeze([
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/usr/bin/tailscale",
  "/run/current-system/sw/bin/tailscale",
  "C:\\Program Files\\Tailscale\\tailscale.exe",
  "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
  "tailscale",
]);

const macApps = (home) => ["/Applications/Tailscale.app", path.join(home, "Applications", "Tailscale.app")];
const onPath = (name, env) => (env.PATH ?? "").split(path.delimiter).filter(Boolean).some((dir) => fs.existsSync(path.join(dir, name)));

/** Looks for files only: nothing is run. "app-only" is the macOS app without its command-line tool. */
export function tailscaleInstall({ exists = fs.existsSync, env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const cli = TAILSCALE_CLI_PATHS.some((candidate) => (candidate === "tailscale" ? onPath(platform === "win32" ? "tailscale.exe" : "tailscale", env) : exists(candidate)));
  if (cli) return "cli";
  return macApps(home).some((app) => exists(app)) ? "app-only" : "none";
}

const runCli = (cli, args) =>
  new Promise((resolve) => {
    execFile(cli, args, { timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, env: tailscaleEnvironment(), windowsHide: true },
      (error, stdout, stderr) => resolve({ missing: error?.code === "ENOENT", stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
  });

const runStatus = (cli) => runCli(cli, ["status", "--json"]);
const runSwitchList = (cli) => runCli(cli, ["switch", "--list"]);

/** What one `tailscale status --json` says, in the row's words: ready (with this computer's MagicDNS name, its tailnet
 * addresses and whether the tailnet hands out HTTPS certificates), connected but without a MagicDNS name, connected
 * under a name outside .ts.net (a Headscale tailnet's own suffix unless `allowCustomDomain` is opted in),
 * signed out, not running, waiting for the tailnet's admin to approve this computer, or not allowed to ask. */
export function readTailscaleStatus(stdout, stderr = "", { allowCustomDomain = false } = {}) {
  const read = readTailscaleStatusJson(stdout);
  if (!read) {
    const text = stderr.toLowerCase();
    if (/access denied|permission denied|operator|not permitted/.test(text)) return { state: "needs-permission" };
    return { state: "not-running" };
  }
  if (read.state === "not-running" || read.state === "needs-approval") return { state: read.state };
  if (read.state !== "ready") return { state: "signed-out" };
  if (!read.name) return { state: "magicdns" };
  if (!isTailnetName(read.name) && !(allowCustomDomain && isNodeName(read.name))) return { state: "custom-name" };
  return { state: "ready", name: read.name, addresses: read.addresses, https: read.https };
}

/** This computer's MagicDNS name, asked of Tailscale's own resolver (100.100.100.100) for its tailnet address: how a Mac
 * with only the Tailscale app, and no command-line tool, still learns it. Null when MagicDNS doesn't say. */
export async function magicDnsName(address, { resolver = new Resolver({ timeout: 2_000, tries: 1 }) } = {}) {
  if (!address) return null;
  try {
    resolver.setServers(["100.100.100.100"]);
    const names = await resolver.reverse(address);
    const name = names.map((found) => String(found).toLowerCase().replace(/\.$/, "")).find(isTailnetName);
    return name ?? null;
  } catch {
    return null;
  }
}

/** `cli` is the command-line tool that answered, for `tailscale serve`; null when the name came from MagicDNS. */
export async function checkTailscale({ run = runStatus, install = () => tailscaleInstall(), candidates = TAILSCALE_CLI_PATHS, interfaces = () => os.networkInterfaces(), reverse = magicDnsName, allowCustomDomain = false } = {}) {
  const found = install();
  if (found === "none") return { state: "not-installed" };
  if (found === "app-only") {
    const addresses = tailnetInterfaceAddresses(interfaces());
    const name = await reverse(addresses.find((address) => !address.includes(":")));
    return name ? { state: "ready", name, addresses, https: false, cli: null } : { state: addresses.length ? "no-cli" : "not-running" };
  }
  let last = { state: "not-installed" };
  for (const cli of candidates) {
    const result = await run(cli);
    if (result.missing) continue;
    last = readTailscaleStatus(result.stdout, result.stderr, { allowCustomDomain });
    if (last.state === "ready") return { ...last, cli };
    break;
  }
  return last;
}

/** Reads the active tailnet identity and known peers from `tailscale status --json` without launching the GUI app. */
export async function listTailscalePeers({ run = runStatus, install = () => tailscaleInstall(), candidates = TAILSCALE_CLI_PATHS } = {}) {
  if (install() !== "cli") return { tailnet: null, peers: [], cli: null };
  for (const cli of candidates) {
    const result = await run(cli);
    if (result.missing) continue;
    const network = readTailscaleNetworkJson(result.stdout);
    if (network) return { tailnet: network.tailnet, peers: network.peers, cli };
    break;
  }
  return { tailnet: null, peers: [], cli: null };
}

/** Lists Tailscale profiles (`tailscale switch --list`) on this computer so multi-tailnet users can spot account switches. */
export async function listTailscaleProfiles({ run = runSwitchList, install = () => tailscaleInstall(), candidates = TAILSCALE_CLI_PATHS } = {}) {
  if (install() !== "cli") return [];
  for (const cli of candidates) {
    const result = await run(cli);
    if (result.missing) continue;
    return parseTailscaleProfiles(result.stdout);
  }
  return [];
}
