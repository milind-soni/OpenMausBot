// How a command reaches the MausBot server on this computer, and what it shows to be let in.
import type { CommandWriter } from "./cli-invocation.ts";
import { tokenInFile } from "./given-token.ts";
import { savedSessionHeaders } from "./headless/saved-servers.ts";

/** On a service-trust server: the secret `serve` handed the server it started, which opens its pairing route. */
let serveOwnerToken: string | undefined;
/** `--token-file`'s token, for the pairing and session routes. Never printed. */
let givenToken: string | undefined;

export function setServeOwnerToken(token: string | undefined): void {
  serveOwnerToken = token;
}

/** What is wrong with the file, or null once its token is in use. */
export function readGivenToken(file: string | undefined): string | null {
  givenToken = undefined;
  if (!file) return null;
  const given = tokenInFile(file);
  if ("problem" in given) return given.problem;
  givenToken = given.token;
  return null;
}

async function credential(port: number, path: string): Promise<Record<string, string>> {
  if (serveOwnerToken) return { "x-openmausbot-cli-owner": serveOwnerToken };
  if (!path.startsWith("/api/auth/")) return {};
  return givenToken ? { authorization: `Bearer ${givenToken}` } : savedSessionHeaders(`http://127.0.0.1:${port}`);
}

export async function api(port: number, path: string, init: { method?: string; body?: string } = {}): Promise<{ status: number; body: any }> {
  // x-openmausbot-cli names the tool in the activity log; on loopback it grants nothing.
  const headers = { "content-type": "application/json", "x-openmausbot-cli": "1", ...await credential(port, path) };
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: init.method, body: init.body, headers, signal: AbortSignal.timeout(3000) });
  const body: unknown = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

export function serviceTrustHelp(command: CommandWriter): string {
  const access = command("access add you@example.com");
  return `This server does not treat commands on this computer as its owner (OMB_LOOPBACK_TRUST=service, or a hosted workspace), so it will not pair devices or list sessions for them. Add an admin's token (--token-file FILE), sign in as an admin and use Settings → Devices, let people sign in with their email (${access}${access.includes(" --data-dir ") ? "" : "; if the server has its own data folder, add its --data-dir"}), or restart the server with OMB_LOOPBACK_TRUST=owner.`;
}

export function refusedAsService(status: number, body: any): boolean {
  return status === 403 && typeof body?.error === "string" && /shared server|Sign in through the workspace portal/.test(body.error);
}

/** The request went through a proxy, so the server took it for another machine's. */
export function refusedAsRemote(status: number, body: any): boolean {
  return status === 403 && typeof body?.error === "string" && body.error.includes("pair this device to use the server remotely");
}
