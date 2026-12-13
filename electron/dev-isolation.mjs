import path from "node:path";

// Kept apart from DESKTOP_PORTS: a benchmark rewrites that list to its own ports.
const INSTALLED_APP_PORTS = Object.freeze([8799, 18799, 28799]);

/** The port a source checkout's window reads the server on; the installed app's own ports are never one. */
export function devServerPort(env) {
  return Number(env.OMB_PORT) || INSTALLED_APP_PORTS[0];
}

/** Why a source checkout must not start, or null: it would share the installed app's profile or server. */
export function devIsolationProblem({ packaged, userData, appData, serverPort }) {
  if (packaged) return null;
  const installed = ["openmausbot", "OpenMausBot"].map(name => path.join(appData, name));
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (installed.some(dir => same(path.resolve(userData), path.resolve(dir)))) {
    return `its profile ${userData} is the installed app's; start it with pnpm dev:desktop`;
  }
  if (INSTALLED_APP_PORTS.includes(serverPort)) {
    return `port ${serverPort} is the installed app's server; start it with pnpm dev:desktop`;
  }
  return null;
}
