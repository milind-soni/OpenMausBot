import { resolve } from "node:path";

/**
 * A folder of this server as the container engine's host names it. The Podman installer's `--local-vm`
 * (deploy/podman/install.sh) runs this server in a container whose data folder the host mounts somewhere else, and
 * gives that pair as OMB_LOCAL_VM_PATH_MAP=<path here>:<path on the host>. Without it, or outside that folder, the
 * path is the same on both sides.
 */
export function engineHostPath(path: string, map = process.env.OMB_LOCAL_VM_PATH_MAP): string {
  const [inside, host, extra] = (map ?? "").split(":").map((part) => part.replace(/\/+$/, ""));
  if (extra !== undefined || !inside?.startsWith("/") || !host?.startsWith("/")) return path;
  if (path === inside) return host;
  return path.startsWith(`${inside}/`) ? host + path.slice(inside.length) : path;
}

export function sameWorkspaceSource(
  source: string | undefined,
  platform: NodeJS.Platform,
  expectedWorkspace: string,
): boolean {
  if (!source) return false;
  const actual = resolve(source);
  const expected = resolve(expectedWorkspace);
  return platform === "win32" ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

/**
 * Podman Machine and Rancher Desktop (dockerd) expose a Windows bind source through its WSL mount path;
 * accept only the exact translation, ignoring slash style, doubled slashes and a trailing slash.
 */
export function sameWslWindowsWorkspaceSource(source: string | undefined, expectedWorkspace: string): boolean {
  if (!source) return false;
  const match = expectedWorkspace.match(/^([A-Za-z]):[\\/](.+)$/);
  if (!match) return false;
  const tidy = (path: string) => path.replaceAll("\\", "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
  return tidy(source) === tidy(`/mnt/${match[1]}/${match[2]}`);
}
