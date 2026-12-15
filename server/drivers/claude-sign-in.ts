// How a Claude account signs in and how its sign-in is read.
//
// Reading: the installed CLI through the official Claude Agent SDK. A query whose prompt never yields starts the CLI,
// which answers `initialize` with the account it is signed in as and sends no request to Anthropic. `claude auth status`
// adds the one fact `initialize` leaves out: when a stored claude.ai login ends.
//
// Signing in, by viewer (server/claude-sign-in-viewer.ts): a person at this computer signs in in its own terminal
// (`claude auth login`, opened for them here or run themselves), so the sign-in never passes through OpenMausBot. Anyone
// else (a Cloud home, a Team Cloud, a phone or a remote browser) uses the relay that runs the unmodified
// `claude auth login` on this server and writes the code the person pastes to its standard input (claude-login-auth.ts).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

import { boxMemory, isSmallBox } from "../box-memory.ts";
import { cliToLaunch } from "../cli-version-probe.ts";
import type { ModelCatalog, ProviderInstance, ProviderSnapshot } from "../contracts.ts";
import { claudeSignInCommand } from "../claude-accounts.ts";
import { findCliCandidates } from "../env-path.ts";
import { claudeAuthStatus } from "./claude-auth-status.ts";
import { ClaudeLoginController } from "./claude-login-auth.ts";
import { mergeClaudeAccountModels } from "./claude-model-extras.ts";
import { claudeSpawner, loadClaudeSdk, neverYields } from "./claude-sdk.ts";

/** What the installed CLI says it is signed in as. */
export interface ClaudeAccountRead {
  /** Undefined when the read could not finish: it says nothing about the sign-in. */
  authenticated?: boolean;
  account?: ProviderSnapshot["account"];
}

interface InitializeAccount {
  email?: unknown;
  organization?: unknown;
  subscriptionType?: unknown;
  tokenSource?: unknown;
  apiKeySource?: unknown;
  apiProvider?: unknown;
}

const boundedText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : undefined;

const hasApiKey = (source: unknown) => typeof source === "string" && source !== "" && source !== "none";

/** A cloud provider or gateway signs in outside Claude; otherwise only a token source of "none" with no key, address or
 * plan says signed out. A token from the environment (CLAUDE_CODE_OAUTH_TOKEN) is named, as it reads no plan usage. */
export function claudeAccountFromInitialize(account: InitializeAccount | undefined | null): ClaudeAccountRead {
  if (!account || typeof account !== "object") return {};
  const provider = typeof account.apiProvider === "string" ? account.apiProvider : "firstParty";
  const keyed = hasApiKey(account.apiKeySource);
  const email = boundedText(account.email, 254);
  const plan = boundedText(account.subscriptionType, 80);
  const tokenSource = typeof account.tokenSource === "string" ? account.tokenSource : undefined;
  const signedIn = provider !== "firstParty" || (tokenSource !== undefined && tokenSource !== "none") || keyed || Boolean(email) || Boolean(plan);
  if (!signedIn) return { authenticated: false };
  const organization = boundedText(account.organization, 160);
  const method = keyed ? "api-key" as const : tokenSource?.startsWith("CLAUDE_CODE_OAUTH_TOKEN") ? "token" as const : undefined;
  const identity = {
    ...(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email } : {}),
    ...(organization ? { organization } : {}),
    ...(method ? { method } : {}),
    ...(plan && !keyed ? { plan } : {}),
  };
  return { authenticated: true, ...(Object.keys(identity).length ? { account: identity } : {}) };
}

const ACCOUNT_READ_TIMEOUT_MS = 20_000;

/** Starts the CLI in an empty folder, reads its `initialize` answer and stops it. */
export async function readClaudeInitializeAccount(input: { cli: string; executable: string; env: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<ClaudeAccountRead> {
  let sdk: Awaited<ReturnType<typeof loadClaudeSdk>>;
  try {
    sdk = await loadClaudeSdk();
  } catch {
    return {};
  }
  const cwd = mkdtempSync(join(tmpdir(), "omb-claude-account-"));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), input.timeoutMs ?? ACCOUNT_READ_TIMEOUT_MS);
  timer.unref?.();
  try {
    const q = sdk.query({
      prompt: neverYields(abort.signal),
      options: {
        cwd,
        env: input.env,
        abortController: abort,
        persistSession: false,
        strictMcpConfig: true,
        // None of the person's settings: a hook or an apiKeyHelper there is a command, and `auth status` reads the sign-in it makes.
        settingSources: [],
        tools: [],
        systemPrompt: { type: "preset", preset: "claude_code" },
        pathToClaudeCodeExecutable: input.executable,
        spawnClaudeCodeProcess: claudeSpawner({ cli: input.cli, executable: input.executable, options: {} }),
      },
    });
    const init = await Promise.race([
      q.initializationResult(),
      new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true })),
    ]);
    q.close();
    return claudeAccountFromInitialize(init.account as InitializeAccount | undefined);
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
    abort.abort();
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
}

/** Starts the CLI in an empty folder, asks the SDK for the models the signed-in account can run and stops it: the same
 * short-lived query as the initialize read, answering `supportedModels`. The empty folder keeps a project's
 * `availableModels` narrowing out of the list. Never throws: a read that cannot finish answers null, where an empty
 * answer is a real list. */
export async function readClaudeAccountModels(input: { cli: string; executable: string; env: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<ModelInfo[] | null> {
  let sdk: Awaited<ReturnType<typeof loadClaudeSdk>>;
  try {
    sdk = await loadClaudeSdk();
  } catch {
    return null;
  }
  let cwd: string | undefined;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), input.timeoutMs ?? ACCOUNT_READ_TIMEOUT_MS);
  timer.unref?.();
  try {
    cwd = mkdtempSync(join(tmpdir(), "omb-claude-models-"));
    const q = sdk.query({
      prompt: neverYields(abort.signal),
      options: {
        cwd,
        env: input.env,
        abortController: abort,
        persistSession: false,
        strictMcpConfig: true,
        // None of the person's settings: a hook or an apiKeyHelper there is a command.
        settingSources: [],
        tools: [],
        systemPrompt: { type: "preset", preset: "claude_code" },
        pathToClaudeCodeExecutable: input.executable,
        spawnClaudeCodeProcess: claudeSpawner({ cli: input.cli, executable: input.executable, options: {} }),
      },
    });
    const models = await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true })),
    ]);
    q.close();
    return Array.isArray(models) ? models : [];
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    abort.abort();
    if (cwd !== undefined) try { rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
}

/** The picker's catalog plus the account's models, read beside it so the read's wait overlaps the local probes. A
 * hardened read or a small box goes without the engine start, as the account read does. A read that cannot finish
 * answers null — the caller keeps the list it had — where an empty answer just merges nothing. Under vitest the
 * engine start is skipped like the local-inject probes, so process-count tests stay about turns; a test that wants
 * the real read sets OPENMAUSBOT_READ_ACCOUNT_MODELS=1. */
export async function withClaudeAccountModels(catalog: Promise<ModelCatalog>, input: {
  cli: string;
  env: NodeJS.ProcessEnv;
  hardened?: boolean;
  small?: boolean;
  timeoutMs?: number;
}): Promise<ModelCatalog | null> {
  const vitest = input.env.VITEST ?? process.env.VITEST;
  const optedIn = (input.env.OPENMAUSBOT_READ_ACCOUNT_MODELS ?? process.env.OPENMAUSBOT_READ_ACCOUNT_MODELS) === "1";
  const skip = input.hardened || (input.small ?? isSmallBox(boxMemory().bytes)) || (vitest === "true" && !optedIn);
  const at = findCliCandidates(input.cli, input.env.PATH ?? "")[0];
  const read = skip
    ? Promise.resolve<ModelInfo[] | null>([])
    : readClaudeAccountModels({ cli: cliToLaunch(input.cli, at), executable: at ?? input.cli, env: input.env, timeoutMs: input.timeoutMs });
  const [resolved, rows] = await Promise.all([catalog, read]);
  return rows === null ? null : mergeClaudeAccountModels(resolved, rows);
}

/** The account as `initialize` reports it, merged with `claude auth status`, which adds when a stored claude.ai login
 * ends and sees a sign-in made through the person's own settings (an apiKeyHelper). Security: where the server's own reads
 * are hardened (botBox.hardensServerReads), a bot may have written the server's ~/.claude, so only `auth status` runs, the
 * read planted-home-config.test.ts shows runs none of it. */
export async function readClaudeAccount(input: { cli: string; executable: string; env: NodeJS.ProcessEnv; hardened?: boolean; small?: boolean }): Promise<ClaudeAccountRead> {
  // The initialize read starts a whole engine, 200 to 300 MB, for the plan's name only: a small box goes without it.
  const [read, status] = await Promise.all([
    input.hardened || (input.small ?? isSmallBox(boxMemory().bytes)) ? Promise.resolve<ClaudeAccountRead>({}) : readClaudeInitializeAccount(input),
    claudeAuthStatus(input.cli, input.env),
  ]);
  const authenticated = read.authenticated === true || status.authenticated === true ? true
    : read.authenticated === false || status.authenticated === false ? false : undefined;
  if (authenticated !== true) return authenticated === undefined ? {} : { authenticated };
  const account = { ...status.account, ...read.account };
  if (account.method === undefined && status.signInEndsAt) account.signInEndsAt = status.signInEndsAt;
  return { authenticated, ...(Object.keys(account).length ? { account } : {}) };
}

/** The command that opens this computer's own terminal running `command`, for this platform; null where none is found. */
export function terminalLaunch(command: string, platform: NodeJS.Platform = process.platform, has: (program: string) => boolean = onPath): { command: string; args: string[] } | null {
  if (platform === "darwin") {
    const script = `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(command)}\nend tell`;
    return { command: "osascript", args: ["-e", script] };
  }
  if (platform === "win32") {
    // An encoded command carries the PowerShell line with no second layer of quoting.
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", `Start-Process powershell.exe -ArgumentList '-NoExit','-EncodedCommand','${encoded}'`] };
  }
  const shell = ["sh", "-c", `${command}; exec "\${SHELL:-sh}"`];
  for (const [program, flag] of [["x-terminal-emulator", "-e"], ["gnome-terminal", "--"], ["konsole", "-e"], ["xfce4-terminal", "-x"], ["xterm", "-e"]] as const) {
    if (has(program)) return { command: program, args: [flag, ...shell] };
  }
  return null;
}

function onPath(program: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${program}`], { stdio: "ignore", windowsHide: true }).status === 0;
}

/** Opens Terminal (macOS), a PowerShell window (Windows) or the desktop's terminal (Linux) running `claude auth login`
 * for this account's folder. On macOS and Windows the launcher exits once the window is open, so its exit status says
 * whether it opened; a Linux terminal is the window itself. */
export async function openClaudeLoginTerminal(cli: string, configDir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const launch = terminalLaunch(claudeSignInCommand(cli, configDir, platform), platform);
  if (!launch) throw new Error("No terminal app was found on this computer. Run `claude auth login` in a terminal yourself.");
  const waitsForExit = platform === "darwin" || platform === "win32";
  await new Promise<void>((resolve, reject) => {
    // Windows: a hidden PowerShell hands the visible one to Start-Process, which gets its own console.
    const child = spawn(launch.command, launch.args, { detached: !waitsForExit, stdio: "ignore", windowsHide: true });
    const failed = () => reject(new Error("The terminal could not be opened. Run `claude auth login` in a terminal yourself."));
    child.once("error", failed);
    if (waitsForExit) child.once("exit", (code) => (code === 0 ? resolve() : failed()));
    else child.once("spawn", () => { child.unref(); resolve(); });
  });
}

type SignInCalls = Pick<ProviderInstance, "startAuthentication" | "getAuthentication" | "completeAuthentication" | "cancelAuthentication" | "signOut" | "openSignInTerminal" | "readTerminalSignIn">;

/** The calls an account offers to sign in with: this computer's terminal for a person at it, the relay for anyone else
 * (the route picks by viewer), and signing out through the CLI's own `claude auth logout`. */
export function claudeSignIn(input: {
  cli: string;
  configDir: () => string;
  environment: () => NodeJS.ProcessEnv;
  onAuthenticated: () => Promise<void>;
}): { calls: SignInCalls; dispose(): Promise<void> } {
  const login = new ClaudeLoginController({ cli: input.cli, environment: input.environment, onAuthenticated: input.onAuthenticated });
  return {
    calls: {
      startAuthentication: () => login.start(),
      getAuthentication: (flowId) => login.get(flowId),
      completeAuthentication: (flowId, code) => login.complete(flowId, code),
      cancelAuthentication: () => login.cancel(),
      signOut: () => login.signOut(),
      openSignInTerminal: () => openClaudeLoginTerminal(input.cli, input.configDir()),
      readTerminalSignIn: async () => (await claudeAuthStatus(input.cli, input.environment())).authenticated === true,
    },
    dispose: () => login.dispose(),
  };
}
