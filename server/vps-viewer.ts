// How the live desktop of a VPS computer is reached: its viewer port, the SSH forward to it, and what Docker may publish.
import { isValidSshAlias } from "./vps-config.ts";

export const VPS_VIEWER_PORT = 6901;

type PortMap = Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null;

/** What `docker inspect` says about a container's network, as far as the viewer needs it. */
export interface VpsViewerDetail {
  Config?: { Env?: string[] };
  HostConfig?: { NetworkMode?: string; PortBindings?: PortMap; PublishAllPorts?: boolean };
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> | null; Ports?: PortMap };
}

export interface VpsViewerConnection {
  targetHost: string;
  targetPort: number;
  password: string;
}

/** SSH forwards one local loopback port to noVNC: on the VPS's loopback when the container publishes it there, else on the container's private address. */
export function vpsSshTunnelArgs(
  alias: string,
  localPort: number,
  targetHost: string,
  configPath: string | null = null,
  targetPort = VPS_VIEWER_PORT,
): string[] {
  if (!isValidSshAlias(alias)) throw new Error("invalid VPS SSH config alias");
  if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) throw new Error("invalid VPS viewer port");
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error("invalid VPS viewer port");
  if (targetHost !== "127.0.0.1" && !privateDockerIpv4(targetHost)) {
    throw new Error("invalid VPS private container address");
  }
  return [
    ...(configPath ? ["-F", configPath] : []),
    "-N",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "-L",
    `127.0.0.1:${localPort}:${targetHost}:${targetPort}`,
    alias,
  ];
}

function privateDockerIpv4(value: string | undefined): boolean {
  if (!value) return false;
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return (
    parts[0] === 10 ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
    (parts[0] === 192 && parts[1] === 168)
  );
}

function viewerPassword(env: string[] | undefined): string | null {
  const value = env?.find((entry) => entry.startsWith("VNC_PW="))?.slice("VNC_PW=".length);
  return value && /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null;
}

/** True when the container publishes nothing, or only its viewer, and that only on the VPS's own 127.0.0.1. */
export function hasOnlyLoopbackViewerPort(detail: VpsViewerDetail | undefined): boolean {
  const config = detail?.HostConfig;
  if (!config) return false;
  const networkMode = (config.NetworkMode ?? "").toLowerCase();
  if (!["default", "bridge"].includes(networkMode)) return false;
  const attached = Object.keys(detail.NetworkSettings?.Networks ?? {}).map((name) => name.toLowerCase());
  if (attached.length !== 1 || !["default", "bridge"].includes(attached[0]!)) return false;
  if (config.PublishAllPorts === true) return false;
  const bindings = Object.entries(config.PortBindings ?? {}).filter(
    ([, value]) => Array.isArray(value) && value.length > 0,
  );
  if (bindings.length === 0) return true;
  return (
    bindings.length === 1 &&
    bindings[0]![0] === `${VPS_VIEWER_PORT}/tcp` &&
    bindings[0]![1]!.every((entry) => entry.HostIp === "127.0.0.1")
  );
}

function loopbackViewerPort(ports: PortMap | undefined): number | null {
  const raw = ports?.[`${VPS_VIEWER_PORT}/tcp`]?.find((entry) => entry.HostIp === "127.0.0.1")?.HostPort;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? parsed : null;
}

/** Where the VPS finds the container's viewer: its own loopback when the port is published there, else the container's private address. */
export function vpsViewerConnection(detail: VpsViewerDetail | undefined): VpsViewerConnection | null {
  const password = viewerPassword(detail?.Config?.Env);
  if (!password) return null;
  const targetPort = loopbackViewerPort(detail?.NetworkSettings?.Ports);
  if (targetPort !== null) return { targetHost: "127.0.0.1", targetPort, password };
  const targetHost = Object.values(detail?.NetworkSettings?.Networks ?? {})[0]?.IPAddress;
  return targetHost && privateDockerIpv4(targetHost) ? { targetHost, targetPort: VPS_VIEWER_PORT, password } : null;
}

/** Before 28.0.0, Docker lets other machines on the VPS's network segment reach a port published on its 127.0.0.1. */
export async function loopbackPortsStayLocal(run: (args: string[], timeoutMs?: number) => Promise<{ stdout: string }>): Promise<boolean> {
  try { return Number.parseInt((await run(["version", "--format", "{{.Server.Version}}"], 20_000)).stdout, 10) >= 28; }
  catch { return false; }
}
