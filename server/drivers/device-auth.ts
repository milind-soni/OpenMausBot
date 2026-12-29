// Device-code CLI sign-in from the app (`codex login --device-auth`, `grok login --device-auth`, `kimi login`), or a login command that prints one
// link to finish it (Grok Build's SDK login) or to end on something the person pastes back (`devin auth login`), confirmed the way turns will see
// it; a DeviceSignIn holds the per-CLI parts.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { deviceSignInPrompt, type DeviceSignInProvider } from "../../shared/device-sign-in.ts";
import { withSignInReason, type SignInOutcome } from "../../shared/sign-in-outcome.ts";
import type { ProviderAuthenticationStart, ProviderAuthenticationStatus } from "../contracts.ts";
import { findCliCandidates } from "../env-path.ts";
import { killCliTree, spawnCli } from "../procs.ts";

const MAX_OUTPUT = 16_384;
// A program asks its terminal what it is and where the cursor stands before it reads a line. Unanswered, it waits seconds
// for each and drops what is typed meanwhile.
const TERMINAL_ANSWERS = [["\x1b[c", "\x1b[?1;2c"], ["\x1b[6n", "\x1b[1;1R"]] as const;
const shellQuoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
// Only the auth operation on a shared credential home is exclusive, never normal turns.
const authenticatingHomes = new Set<string>();

export function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), basename(path));
  }
}

type Env = Record<string, string | undefined>;
/** Worked out as the command runs, where they depend on what is installed then. */
type CommandArgs = readonly string[] | ((env: Env) => readonly string[]);

/** `other` is a sign-in by another method, never replaced from here. */
export type DeviceSignInState = "signed-in" | "signed-out" | "other" | "unknown";

export interface DeviceSignIn {
  provider: DeviceSignInProvider;
  product: string;
  account: string;
  /** Where the CLI keeps its sign-in: `$homeEnv`, else `~/homeDir`; one sign-in per home at a time. */
  homeEnv: string;
  homeDir: string;
  /** The program its commands run, when that is not the engine's own CLI. */
  cli?: string;
  loginArgs: CommandArgs;
  /** The page the login's link opens ends on something the person pastes back, which the login command reads as one line:
   * that line, or null for anything else, which `refused` then says. */
  pastedBack?: {
    line(pasted: string): string | null;
    refused: string;
    /** The command reads that line only from a terminal, so it runs under util-linux's `script`: on Linux only. */
    terminal?: true;
  };
  /** Set for every command of this sign-in, such as a CLI's switch that keeps it from opening a browser on the server. */
  env?: Readonly<Record<string, string>>;
  install: string;
  /** One safe sentence for a failed login command; never the CLI's own words, which may carry tokens. */
  failure(output: string): string;
  /** The same as a fixed code (shared/sign-in-outcome.ts); unset: `exited`. */
  failureReason?(output: string): SignInOutcome;
  /** Checked before a sign-in, so a working one is never replaced, and after it to confirm. */
  status?: { args: readonly string[]; read(code: number | null, output: string): DeviceSignInState };
  /** Without a status command: whether the sign-in a turn uses is now there. */
  signedIn?(env: Env, cli: string): boolean | Promise<boolean>;
  /** The sign-out probe when a plain boolean is not enough: a credential folder that cannot be read is `unknown`,
   * and sign-out refuses instead of reporting a removal that never happened. */
  signInState?(env: Env): DeviceSignInState | Promise<DeviceSignInState>;
  logoutArgs?: CommandArgs;
  /** Sign-out without a CLI command: remove the stored credential files the CLI reads. */
  removeCredentials?(env: Env): void | Promise<void>;
  /** How long its commands may take to answer; unset: 30 seconds. */
  startupTimeoutMs?: number;
}

/** The instance surface an ACP driver exposes for its device sign-in: start/get/cancel, plus `signOut` when the spec
 * can actually perform one (a CLI logout command or a credential removal) and `complete` when it takes something pasted
 * back. Lives beside the controller so the instance wiring stays one line in each driver. */
export function deviceAuthInstanceSurface(deviceSignIn: DeviceAuthController, spec: DeviceSignIn) {
  return {
    startAuthentication: () => deviceSignIn.start(),
    getAuthentication: (flowId: string) => deviceSignIn.get(flowId),
    cancelAuthentication: () => deviceSignIn.cancel(),
    ...(spec.pastedBack ? { completeAuthentication: (flowId: string, pasted: string) => deviceSignIn.complete(flowId, pasted) } : {}),
    ...((spec.logoutArgs || spec.removeCredentials) ? { signOut: () => deviceSignIn.signOut() } : {}),
  };
}

type Flow = {
  status: ProviderAuthenticationStatus;
  child: ChildProcess | null;
  ready: boolean;
  resolve: (value: ProviderAuthenticationStart) => void;
  reject: (error: Error) => void;
  startupTimer: NodeJS.Timeout;
  expiryTimer: NodeJS.Timeout;
  homeKey: string;
  /** Someone waits for what became of the line they pasted back, sent to the login command once. */
  sent?: { resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout };
  stopping?: Promise<void>;
  terminationFailed?: boolean;
};

export interface DeviceAuthOptions {
  cli: string;
  environment: () => Env;
  onAuthenticated?: () => Promise<void>;
  /** The provider refused the stored sign-in though the CLI still reports it. */
  signInRejected?: () => boolean;
  startupTimeoutMs?: number;
  lifetimeMs?: number;
  /** How long the login command may take over what the person pasted back; unset: a minute. */
  completeTimeoutMs?: number;
  terminateTimeoutMs?: number;
}

const NO_LONGER_AVAILABLE = "This sign-in is no longer available. Start sign-in again.";

/** A fixed login command, not a terminal: CLI output stays in bounded private memory; only the page and code leave. */
export class DeviceAuthController {
  private flow: Flow | null = null;
  private command: ChildProcess | null = null;
  private signingOut: Promise<void> | null = null;
  private disposed = false;
  private readonly spec: DeviceSignIn;
  private readonly options: DeviceAuthOptions;
  private readonly startupTimeoutMs: number;

  constructor(spec: DeviceSignIn, options: DeviceAuthOptions) {
    this.spec = spec;
    this.options = options;
    this.startupTimeoutMs = options.startupTimeoutMs ?? spec.startupTimeoutMs ?? 30_000;
  }

  private home(env: Env, action: "signing in" | "signing out"): { home: string; homeKey: string } {
    const { homeEnv, homeDir, product } = this.spec;
    const home = env.HOME || env.USERPROFILE || homedir();
    const named = env[homeEnv];
    if (!isAbsolute(home) || (named && !isAbsolute(named))) {
      throw new Error(`Use an absolute HOME and ${homeEnv} path for this server's ${product} provider before ${action}.`);
    }
    return { home, homeKey: canonicalPath(resolve(named || join(home, homeDir))) };
  }

  async start(): Promise<ProviderAuthenticationStart> {
    const { product, account, status } = this.spec;
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing in.");
    if (this.flow?.status.phase === "waiting") {
      if (this.flow.ready) return { ...this.flow.status, phase: "waiting" };
      throw new Error(`A ${account} sign-in is already starting. Please wait for the code.`);
    }
    await this.flow?.stopping;
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing in.");
    const env = this.options.environment();
    const { home, homeKey } = this.home(env, "signing in");
    if (authenticatingHomes.has(homeKey)) {
      throw new Error(`A ${account} sign-in is already running for this server account. Finish or cancel it before starting another.`);
    }
    authenticatingHomes.add(homeKey);
    return new Promise<ProviderAuthenticationStart>((resolveStart, reject) => {
      const flow: Flow = {
        status: {
          phase: "waiting", flowId: randomUUID(), authorizationUrl: null,
          expiresAt: new Date(Date.now() + (this.options.lifetimeMs ?? 15 * 60_000)).toISOString(),
        },
        child: null, ready: false, resolve: resolveStart, reject, homeKey,
        startupTimer: setTimeout(() => this.finish(flow, "failed", `${product} did not provide a sign-in code in time. Check the server connection and update ${product}, then try again.`, "timed_out"), this.startupTimeoutMs),
        expiryTimer: setTimeout(() => this.finish(flow, "expired", `The ${account} sign-in code expired. Start sign-in again.`, "expired"), this.options.lifetimeMs ?? 15 * 60_000),
      };
      flow.startupTimer.unref();
      flow.expiryTimer.unref();
      this.flow = flow;
      const login = () => {
        this.run(flow, this.spec.loginArgs, env, home, (loginCode, loginOutput) => {
          if (loginCode !== 0 || !flow.ready) {
            this.finish(flow, "failed", this.spec.failure(loginOutput), this.spec.failureReason?.(loginOutput) ?? "exited");
            return;
          }
          flow.startupTimer = setTimeout(() => this.finish(flow, "failed", `${product} finished sign-in but could not confirm the account. Refresh Settings and try again.`, "timed_out"), this.startupTimeoutMs);
          flow.startupTimer.unref();
          this.confirm(flow, env, home, (signedIn) => this.finish(flow, signedIn ? "succeeded" : "failed",
            `${product} finished sign-in but did not confirm a ${account} account. Refresh Settings and try again.`, signedIn ? undefined : "failed"));
        }, true);
      };
      // Never overwrite a working login; one the provider refused is not working, whatever status says.
      if (!status) { login(); return; }
      this.run(flow, status.args, env, home, (code, output) => {
        const state = status.read(code, output);
        if (state === "signed-in" && !this.options.signInRejected?.()) this.finish(flow, "succeeded");
        else if (state === "signed-in" || state === "signed-out") login();
        else if (state === "other") this.finish(flow, "failed", `${product} already has a different sign-in method on this server. Ask the server administrator to review it before changing accounts.`, "failed");
        else this.finish(flow, "failed", `${product} could not confirm the existing sign-in on this server. Update ${product} and check its login status before trying again.`, "failed");
      });
    });
  }

  async get(flowId: string): Promise<ProviderAuthenticationStatus> {
    if (!flowId || this.flow?.status.flowId !== flowId) throw new Error(NO_LONGER_AVAILABLE);
    return { ...this.flow.status };
  }

  /** Gives the login command the line the person pasted back and settles with the sign-in. Not async on purpose: the line
   * lives only in this call's frame, which ends once the command has it. */
  complete(flowId: string, pasted: string): Promise<void> {
    const { product, pastedBack } = this.spec;
    const flow = this.flow;
    const stdin = flow?.child?.stdin;
    if (!pastedBack || !flowId || flow?.status.flowId !== flowId || flow.status.phase !== "waiting" || !flow.ready) return Promise.reject(new Error(NO_LONGER_AVAILABLE));
    if (flow.sent) return Promise.reject(new Error(`${product} is already checking what you pasted. Wait for the result, or cancel and start again.`));
    const line = pastedBack.line(pasted);
    if (line === null) return Promise.reject(withSignInReason(new Error(pastedBack.refused), "wrong_code"));
    if (!stdin?.writable) return Promise.reject(new Error(NO_LONGER_AVAILABLE));
    const settled = new Promise<void>((resolveSent, reject) => {
      const timer = setTimeout(() => this.finish(flow, "failed", `${product} did not finish the sign-in in time. Start sign-in again.`, "timed_out"), this.options.completeTimeoutMs ?? 60_000);
      timer.unref();
      flow.sent = { resolve: resolveSent, reject, timer };
    });
    if (pastedBack.terminal) stdin.write(`${line}\r`);
    else stdin.end(`${line}\n`);
    return settled;
  }

  async cancel(): Promise<void> {
    if (this.flow?.status.phase === "waiting") this.finish(this.flow, "cancelled", `${this.spec.account} sign-in cancelled.`, "cancelled");
    await this.flow?.stopping;
    if (this.flow?.terminationFailed) throw new Error(this.flow.status.message);
    if (this.command && !await this.stopChild(this.command)) {
      throw new Error(`${this.spec.product} could not be stopped on this server. Ask the server administrator to stop the account command before trying again.`);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.cancel();
    // A stopped sign-out frees the account's lock once its pipes close, which can come after the exit cancel() waits for.
    const signingOut = this.signingOut;
    if (signingOut) await Promise.race([signingOut.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1_500).unref())]);
    this.flow = null;
  }

  /** A sign-in in progress is never pulled away underneath the browser completing it. */
  async signOut(): Promise<void> {
    const run = this.signOutNow();
    this.signingOut = run;
    try {
      await run;
    } finally {
      if (this.signingOut === run) this.signingOut = null;
    }
  }

  private async signOutNow(): Promise<void> {
    const { product, account, status, signedIn, signInState, logoutArgs, removeCredentials } = this.spec;
    if (!logoutArgs && !removeCredentials) throw new Error(`Signing out of ${account} is not available from here.`);
    if (!status && !signedIn && !signInState) throw new Error(`Signing out of ${account} is not available from here.`);
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing out.");
    if (this.flow?.status.phase === "waiting") throw new Error(`Finish or cancel the ${account} sign-in in progress before signing out.`);
    await this.flow?.stopping;
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing out.");
    const env = this.options.environment();
    const { home, homeKey } = this.home(env, "signing out");
    if (authenticatingHomes.has(homeKey)) {
      throw new Error(`A ${account} sign-in is running for this server account. Finish or cancel it before signing out.`);
    }
    authenticatingHomes.add(homeKey);
    try {
      const held = async (): Promise<DeviceSignInState> => {
        if (signInState) return signInState(env);
        if (!status) return await signedIn!(env, this.options.cli) ? "signed-in" : "signed-out";
        const probe = await this.exec(status.args, env, home);
        return status.read(probe.code, probe.output);
      };
      const state = await held();
      if (state === "signed-out") return;
      if (state !== "signed-in") {
        throw new Error(`${product} did not confirm a ${account} sign-in. Other authentication methods will not be removed; ask the server administrator to check the account.`);
      }
      if (logoutArgs) {
        const logout = await this.exec(logoutArgs, env, home);
        if (logout.code !== 0) throw new Error(`${product} could not remove the sign-in on this server. Check the server's ${product} installation and try again.`);
      } else {
        try {
          await removeCredentials!(env);
        } catch {
          throw new Error(`${product} could not remove the sign-in on this server. Check the server's ${product} installation and try again.`);
        }
      }
      if (await held() !== "signed-out") {
        throw new Error(`${product} still reports a sign-in on this server. Update ${product} and check its login status before trying again.`);
      }
    } finally {
      // A command the OS could not stop may still change credentials: keep the home reserved until it exits.
      const child = this.command;
      if (child && child.exitCode === null && child.signalCode === null) {
        child.once("close", () => authenticatingHomes.delete(homeKey));
      } else authenticatingHomes.delete(homeKey);
    }
  }

  private confirm(flow: Flow, env: Env, home: string, done: (signedIn: boolean) => void): void {
    const status = this.spec.status;
    if (status) {
      this.run(flow, status.args, env, home, (code, output) => done(status.read(code, output) === "signed-in"));
      return;
    }
    void (async () => await this.spec.signedIn?.(env, this.options.cli) === true)().catch(() => false).then(done);
  }

  private startFailure(error: NodeJS.ErrnoException): string {
    const { product, install } = this.spec;
    return error.code === "ENOENT"
      ? `${product} is not installed on this server. ${install}`
      : `${product} could not start on this server. Check the configured CLI path and its executable permissions.`;
  }

  private spawnAuthCli(args: CommandArgs, env: Env, cwd: string, terminal = false) {
    const cli = this.spec.cli ?? this.options.cli;
    const words = [...typeof args === "function" ? args(env) : args];
    const commandEnv = { ...env, NO_COLOR: "1", ...this.spec.env };
    if (!terminal) return spawnCli(cli, words, { env: commandEnv, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const [program] = findCliCandidates(cli, env.PATH);
    if (!program) throw Object.assign(new Error(`${cli} is not installed`), { code: "ENOENT" });
    return spawnCli("script", ["-qefc", `exec ${[program, ...words].map(shellQuoted).join(" ")}`, "/dev/null"],
      { env: { ...commandEnv, SHELL: "/bin/sh", TERM: "dumb" }, cwd, stdio: ["pipe", "pipe", "pipe"] });
  }

  /** Callers see an exit code and a status-line match, never the output. */
  private exec(args: CommandArgs, env: Env, cwd: string): Promise<{ code: number | null; output: string }> {
    const { product } = this.spec;
    return new Promise((resolveExec, rejectExec) => {
      if (this.disposed) {
        rejectExec(new Error("This provider was removed. Refresh Settings before signing out."));
        return;
      }
      let child: ReturnType<typeof spawnCli>;
      try {
        child = this.spawnAuthCli(args, env, cwd);
      } catch {
        rejectExec(new Error(`${product} could not start on this server. Install or update the configured ${product} CLI, then try again.`));
        return;
      }
      this.command = child;
      child.stdin.end();
      let output = "";
      const receive = (chunk: Buffer) => {
        if (output.length < MAX_OUTPUT) output += chunk.toString("utf8").slice(0, MAX_OUTPUT - output.length);
      };
      child.stdout.on("data", receive);
      child.stderr.on("data", receive);
      // A hung CLI must not hold the credential-home lock forever.
      const timer = setTimeout(() => {
        void this.stopChild(child).catch(() => false).then((stopped) => {
          if (!stopped) rejectExec(new Error(`${product} could not be stopped on this server. Ask the server administrator to stop the account command before trying again.`));
        });
      }, this.startupTimeoutMs);
      timer.unref();
      child.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        rejectExec(new Error(this.startFailure(error)));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (this.command === child) this.command = null;
        resolveExec({ code, output: stripVTControlCharacters(output) });
      });
    });
  }

  private run(flow: Flow, args: CommandArgs, env: Env, cwd: string,
    done: (code: number | null, output: string) => void, parsePrompt = false): void {
    const { product, provider } = this.spec;
    if (flow.status.phase !== "waiting") return;
    const terminal = parsePrompt && this.spec.pastedBack?.terminal === true;
    if (terminal && !findCliCandidates("script", env.PATH).length) {
      this.finish(flow, "failed", `${product}'s sign-in needs the program "script" on this server. Install util-linux there, then try again.`, "failed");
      return;
    }
    let child: ReturnType<typeof spawnCli>;
    try {
      child = this.spawnAuthCli(args, env, cwd, terminal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.finish(flow, "failed", this.startFailure(error as Error), "not_installed");
      else this.finish(flow, "failed", `${product} could not start on this server. Install or update the configured ${product} CLI, then try again.`, "failed");
      return;
    }
    flow.child = child;
    // A command that ended before it read the pasted line: `close` below says how the sign-in went.
    child.stdin.on("error", () => {});
    if (!parsePrompt || !this.spec.pastedBack) child.stdin.end();
    let output = "";
    const answered = TERMINAL_ANSWERS.map(() => 0);
    const receive = (chunk: Buffer) => {
      if (flow.status.phase !== "waiting") return;
      if (output.length + chunk.length > MAX_OUTPUT) {
        // In a terminal the command may draw its line again for every character pasted.
        if (terminal && flow.sent) return;
        this.finish(flow, "failed", `${product} returned an unexpected sign-in response. Update the server's ${product} CLI and try again.`, "failed");
        return;
      }
      output += chunk.toString("utf8");
      if (terminal) TERMINAL_ANSWERS.forEach(([question, answer], at) => {
        for (const asked = output.split(question).length - 1; answered[at]! < asked; answered[at]!++) child.stdin.write(answer);
      });
      const prompt = parsePrompt ? deviceSignInPrompt(provider, stripVTControlCharacters(output)) : null;
      if (!prompt || (prompt.userCode === flow.status.userCode && prompt.authorizationUrl === flow.status.authorizationUrl)) return;
      flow.status = { ...flow.status, ...prompt };
      if (!flow.ready) {
        flow.ready = true;
        clearTimeout(flow.startupTimer);
        flow.resolve({ ...flow.status, phase: "waiting" });
      }
    };
    child.stdout.on("data", receive);
    child.stderr.on("data", receive);
    child.once("error", (error: NodeJS.ErrnoException) => this.finish(flow, "failed", this.startFailure(error), error.code === "ENOENT" ? "not_installed" : "failed"));
    child.once("close", (code) => {
      if (flow.child === child) flow.child = null;
      if (flow.status.phase === "waiting") done(code, stripVTControlCharacters(output));
      output = "";
    });
  }

  /** `reason`: why it ended, as a fixed code, on the status and on the error a waiting start gets. */
  private finish(flow: Flow, phase: Exclude<ProviderAuthenticationStatus["phase"], "waiting">, message?: string, reason?: SignInOutcome): void {
    const { product, account } = this.spec;
    if (flow.status.phase !== "waiting") return;
    clearTimeout(flow.startupTimer);
    clearTimeout(flow.expiryTimer);
    flow.status = {
      phase, flowId: flow.status.flowId, authorizationUrl: null, expiresAt: null,
      ...(phase !== "succeeded" && message ? { message } : {}),
      ...(phase !== "succeeded" && reason ? { reason } : {}),
    };
    const failure = () => {
      const error = new Error(message ?? `${account} sign-in did not finish.`);
      return reason ? withSignInReason(error, reason) : error;
    };
    if (!flow.ready) {
      if (phase === "succeeded") flow.resolve({ ...flow.status, phase });
      else flow.reject(failure());
    }
    if (flow.sent) {
      clearTimeout(flow.sent.timer);
      if (phase === "succeeded") flow.sent.resolve();
      else flow.sent.reject(failure());
    }
    flow.stopping = this.stopChild(flow.child).catch(() => false).then((stopped) => {
      const release = () => authenticatingHomes.delete(flow.homeKey);
      if (stopped) { release(); return; }
      flow.terminationFailed = true;
      flow.status = { ...flow.status, phase: "failed", message: `${product} could not be stopped on this server. Ask the server administrator to stop the login process before trying again.`, reason: "failed" };
      // Retain the credential-home lock until the OS actually reports exit.
      const child = flow.child;
      if (!child || child.exitCode !== null || child.signalCode !== null) release();
      else child.once("close", release);
    });
    if (phase === "succeeded") void this.options.onAuthenticated?.().catch(() => {});
  }

  private async stopChild(child: ChildProcess | null): Promise<boolean> {
    if (!child || await killCliTree(child, this.options.terminateTimeoutMs ?? 1500)) return true;
    // A broken CLI may ignore SIGTERM; a cancelled device flow must not go on to write credentials.
    if (process.platform !== "win32" && child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    } else child.kill("SIGKILL");
    await new Promise<void>((resolveStop) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolveStop();
      const timer = setTimeout(resolveStop, 1500);
      timer.unref();
      child.once("close", () => { clearTimeout(timer); resolveStop(); });
    });
    return child.exitCode !== null || child.signalCode !== null;
  }
}
