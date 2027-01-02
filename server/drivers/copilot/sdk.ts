// How OpenMausBot runs the person's own GitHub Copilot CLI: through the official `@microsoft/copilot-sdk`, which starts
// `copilot` as a child process and talks to it over stdio.
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createRequire } from "node:module";
import type { CopilotClient } from "@microsoft/copilot-sdk";

type Sdk = typeof import("@microsoft/copilot-sdk");

/** The parts of the SDK the engine calls; tests hand in a fake with the same shapes. */
export type CopilotSdk = Pick<Sdk, "CopilotClient" | "RuntimeConnection" | "acceptAssistedApproval" | "createAttributedPermissionResult">;

export const CLIENT_NAME = "openmausbot";
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;

/** Why Copilot refused, for the driver to put into words. */
export type CopilotFailure =
  | "old_cli" | "new_cli" | "missing_cli" | "bad_settings" | "signed_out" | "login_refused" | "account_refused" | "usage_limit" | "rate_limit"
  | "session_missing" | "policy" | "timed_out" | "other";

export class BridgeError extends Error {
  readonly code: number;
  readonly data?: Record<string, unknown>;
  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** A failure of Copilot's own. JSON-RPC's reserved codes would read as a broken session, so these have their own. */
export function copilotError(failure: CopilotFailure, message: string, extra: Record<string, unknown> = {}): BridgeError {
  return new BridgeError(-32000, message, { copilot: failure, ...extra });
}

export async function loadSdk(fake: string | undefined): Promise<CopilotSdk> {
  return fake ? createRequire(import.meta.url)(fake) as CopilotSdk : await import("@microsoft/copilot-sdk");
}

/** What Copilot's own request to GitHub ran into, which it hands on as `GenericFailure, {…}`, whole answer included. */
function requestFailure(text: string): { message?: string; status?: number; statusText?: string } | null {
  const details = /^GenericFailure, (\{.*\})$/s.exec(text)?.[1];
  try { return details ? JSON.parse(details) as { message?: string } : null; } catch { return null; }
}

export function errorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error))
    .replace(/^Request [\w.]+ failed with message: /, "").replace(/^CLI server exited with code \d+\s*stderr: (?:Error: )?/, "").trim();
  const { message, status, statusText } = requestFailure(text) ?? {};
  return message ?? (status ? `GitHub answered ${status} ${statusText ?? ""}`.trim() : text);
}

export function failureKind(error: unknown): CopilotFailure {
  const message = error instanceof Error ? error.message : String(error);
  const answered = requestFailure(message.replace(/^Request [\w.]+ failed with message: /, "").trim())?.status;
  if (answered === 401) return "signed_out";
  if (answered === 403) return "account_refused";
  const versions = /supports versions? (\d+)-(\d+)[\s\S]*?reports version (\d+)/.exec(message);
  if (versions) return Number(versions[3]) > Number(versions[2]) ? "new_cli" : "old_cli";
  if (/protocol version mismatch|unknown option|--headless/i.test(message)) return "old_cli";
  if (/CLI not found|ENOENT/.test(message)) return "missing_cli";
  if (/settings file .*could not be parsed|State file error/i.test(message)) return "bad_settings";
  if (/session not found|no session with id|has no saved events/i.test(message)) return "session_missing";
  if (/not (?:authenticated|signed in|logged in)|authentication required/i.test(message)) return "signed_out";
  return "other";
}

export function asBridgeError(error: unknown): BridgeError {
  return error instanceof BridgeError ? error : copilotError(failureKind(error), errorText(error));
}

/** Settles with the call, or fails once `ms` have passed. */
export function within<T>(call: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(copilotError("timed_out", message)), ms); });
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}

export interface CopilotCommand {
  /** Absolute: the server checked this exact program before it started the engine. */
  path: string;
  args: string[];
}

const APPROVES_BY_ITSELF = new Set(["COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL"]);

/** What the CLI child inherits. Copilot's own switches for skipping approvals never apply: OpenMausBot decides those.
 * Windows reads a variable's name in any case. */
export function cliEnvironment(env: NodeJS.ProcessEnv, command: CopilotCommand): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !APPROVES_BY_ITSELF.has(name.toUpperCase())) out[name] = value;
  // The SDK runs a script CLI with this process's own program, which inside the desktop app is Electron.
  if (!command.path.endsWith(".js")) delete out.ELECTRON_RUN_AS_NODE;
  return out;
}

/** Tells when the CLI has ended. The SDK keeps that to itself until somebody calls it, and hands out no process, so
 * this follows Node's own report of each process started; the returned function stops looking for new ones. */
function watchCli({ path }: CopilotCommand, ended: () => void): () => void {
  const started = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };
    child.once("exit", () => { if (child.spawnfile === path || child.spawnargs.includes(path)) ended(); });
  };
  subscribe("child_process", started);
  return () => { unsubscribe("child_process", started); };
}

export interface CopilotStartOptions {
  sdk: CopilotSdk;
  command: CopilotCommand;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
  /** Called once the CLI has ended, after a start that worked. */
  ended?(): void;
}

/** A CLI that did not start fails with `unstarted` in the error's data: this process has nothing to run a chat on. */
export async function startCopilot({ sdk, command, env, cwd, version, ended }: CopilotStartOptions): Promise<CopilotClient> {
  let running = false;
  const stopWatching = watchCli(command, () => { if (running) ended?.(); });
  const client = new sdk.CopilotClient({
    mode: "coding-agent",
    clientInfo: { applicationName: CLIENT_NAME, applicationVersion: version },
    runtime: sdk.RuntimeConnection.forSpawnedStdio({ path: command.path, args: command.args, env: cliEnvironment(env, command), workingDirectory: cwd }),
  });
  try {
    await within(client.start(), START_TIMEOUT_MS, "GitHub Copilot did not start in time.");
    running = true;
    return client;
  } catch (error) {
    await client.forceStop().catch(() => {});
    const { code, message, data } = asBridgeError(error);
    throw new BridgeError(code, message, { ...data, unstarted: true });
  } finally {
    stopWatching();
  }
}

export async function stopCopilot(client: CopilotClient): Promise<void> {
  try {
    await within(client.stop(), STOP_TIMEOUT_MS, "GitHub Copilot did not stop in time.");
  } catch {
    await client.forceStop().catch(() => {});
  }
}
