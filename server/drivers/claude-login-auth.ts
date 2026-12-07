// Signs the server's Claude Code CLI in from Settings: the unmodified `claude auth login` runs with
// pipes, only its sign-in link is shown, the pasted code goes to its stdin, and `claude auth status
// --json` confirms. Anthropic permits an end user signing in to the unmodified binary with their own
// subscription, even where a platform hosts it, and forbids flows that intermediate claude.ai
// credentials: hence no OAuth client code in this repository.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ProviderAuthenticationStart, ProviderAuthenticationStatus } from "../contracts.ts";
import { withSignInReason, type SignInOutcome } from "../../shared/sign-in-outcome.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import { canonicalPath } from "./device-auth.ts";

const MAX_OUTPUT = 32_768;
/** Where Anthropic's sign-in lives. Anything else in the CLI's output is not a link we show. */
const SIGN_IN_HOSTS = ["claude.com", "claude.ai", "console.anthropic.com", "platform.claude.com"];
// One login per credential home at a time; turns are never blocked by this.
const authenticatingHomes = new Set<string>();

export function claudeSignInLink(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const trusted = SIGN_IN_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
    return url.protocol === "https:" && trusted && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function claudeLoginPrompt(output: string): { authorizationUrl: string } | null {
  const lines = stripVTControlCharacters(output).split(/\r?\n/).slice(0, -1);
  for (const line of lines) {
    const match = /(https:\/\/\S+)/.exec(line.trim());
    const link = match ? claudeSignInLink(match[1].replace(/[),.;]+$/, "")) : null;
    if (link) return { authorizationUrl: link };
  }
  return null;
}

/** What Anthropic's page shows after sign-in: a code, sometimes with `#state`. Never the short digits-only login code
 * Claude emails, which belongs on Claude's own page. */
export function claudeLoginCode(value: string): string | null {
  const code = value.trim();
  return /^[A-Za-z0-9_\-#.:]{8,1024}$/.test(code) && !/^\d{1,8}$/.test(code) ? code : null;
}

const NOT_THE_CODE = "That is not the code from Claude's page. If it is the login code Claude emails you, enter it on Claude's page, click Authorize, then paste the longer code Claude shows.";
const EXPIRED = "This sign-in link expired. Start again.";

const OUTPUT_LINES = 40;
const OUTPUT_LINE_CHARS = 240;
/** One line of the CLI's output as a Details view may show it: no escape sequences or control characters, bounded. */
function outputLine(raw: string): string {
  return stripVTControlCharacters(raw).replace(/\t/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trimEnd().slice(0, OUTPUT_LINE_CHARS);
}

type Stream = "out" | "err";

type Flow = {
  status: ProviderAuthenticationStatus;
  child: ChildProcess | null;
  ready: boolean;
  codeSent: boolean;
  /** The CLI's raw output, only until its sign-in link is found. */
  output: string;
  received: number;
  /** The line the CLI is still writing, on each of its outputs. */
  partial: Record<Stream, string>;
  /** The CLI's own lines so far, for the status's `output`. */
  lines: string[];
  /** After the code: the CLI said it refused it. */
  refused: boolean;
  /** Claude Code was already signed in when this sign-in began: its status alone proves nothing about this one. */
  signedInBefore: boolean;
  resolve: (value: ProviderAuthenticationStart) => void;
  reject: (error: Error) => void;
  startupTimer: NodeJS.Timeout;
  expiryTimer: NodeJS.Timeout;
  homeKey: string;
  env: NodeJS.ProcessEnv;
  completion?: { resolve: () => void; reject: (error: Error) => void };
  completeTimer?: NodeJS.Timeout;
  stopping?: Promise<void>;
  terminationFailed?: boolean;
};

interface ClaudeLoginOptions {
  cli: string;
  environment: () => NodeJS.ProcessEnv;
  onAuthenticated?: () => Promise<void>;
  startupTimeoutMs?: number;
  lifetimeMs?: number;
  completeTimeoutMs?: number;
  terminateTimeoutMs?: number;
}

const NOT_AVAILABLE = "This sign-in is no longer available. Start sign-in again.";

export class ClaudeLoginController {
  private flow: Flow | null = null;
  private logoutChild: ChildProcess | null = null;
  private signingOut: Promise<void> | null = null;
  private disposed = false;
  private readonly options: ClaudeLoginOptions;

  constructor(options: ClaudeLoginOptions) {
    this.options = options;
  }

  async start(): Promise<ProviderAuthenticationStart> {
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing in.");
    if (this.flow?.status.phase === "waiting") {
      if (this.flow.ready) return { ...this.flow.status, phase: "waiting" };
      throw new Error("A Claude sign-in is already starting. Please wait for the link.");
    }
    await this.flow?.stopping;
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing in.");
    const env = this.options.environment();
    const home = env.HOME || env.USERPROFILE || homedir();
    if (!isAbsolute(home) || (env.CLAUDE_CONFIG_DIR && !isAbsolute(env.CLAUDE_CONFIG_DIR))) {
      throw new Error("Use an absolute HOME and CLAUDE_CONFIG_DIR path for this server's Claude provider before signing in.");
    }
    const homeKey = canonicalPath(resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude")));
    if (authenticatingHomes.has(homeKey)) {
      throw new Error("A Claude sign-in is already running for this server account. Finish or cancel it before starting another.");
    }
    authenticatingHomes.add(homeKey);
    return new Promise<ProviderAuthenticationStart>((resolveStart, reject) => {
      const flow: Flow = {
        status: {
          phase: "waiting",
          flowId: randomUUID(),
          authorizationUrl: null,
          expiresAt: new Date(Date.now() + (this.options.lifetimeMs ?? 15 * 60_000)).toISOString(),
        },
        child: null,
        ready: false,
        codeSent: false,
        output: "",
        received: 0,
        partial: { out: "", err: "" },
        lines: [],
        refused: false,
        signedInBefore: false,
        resolve: resolveStart,
        reject,
        homeKey,
        env,
        startupTimer: setTimeout(
          () => this.finish(flow, "failed", "Claude Code did not show a sign-in link in time. Check that it is installed and up to date on the server, then try again.", "timed_out"),
          this.options.startupTimeoutMs ?? 30_000,
        ),
        expiryTimer: setTimeout(() => this.finish(flow, "expired", EXPIRED, "expired"), this.options.lifetimeMs ?? 15 * 60_000),
      };
      flow.startupTimer.unref();
      flow.expiryTimer.unref();
      this.flow = flow;
      // A second click while a sign-in waits gets that one (above); an account already signed in signs in again.
      void this.signedIn(env).then((already) => {
        if (flow.status.phase !== "waiting") return;
        flow.signedInBefore = already;
        this.login(flow);
      });
    });
  }

  /** Not async on purpose: the pasted code lives only in this call's frame, which ends once it is written to the CLI. */
  complete(flowId: string, pasted: string): Promise<void> {
    try {
      return this.awaitResult(this.send(flowId, pasted));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private send(flowId: string, pasted: string): Flow {
    const flow = this.flow;
    if (!flowId || flow?.status.flowId !== flowId) throw new Error(NOT_AVAILABLE);
    if (flow.status.phase !== "waiting" || !flow.ready) throw new Error(NOT_AVAILABLE);
    if (flow.codeSent) throw new Error("A code was already sent for this sign-in. Wait for the result, or cancel and start again.");
    const code = claudeLoginCode(pasted);
    if (!code) throw withSignInReason(new Error(NOT_THE_CODE), "wrong_code");
    const stdin = flow.child?.stdin;
    if (!flow.child || !stdin || flow.child.exitCode !== null || flow.child.signalCode !== null) throw new Error(NOT_AVAILABLE);
    flow.codeSent = true;
    flow.partial = { out: "", err: "" };
    stdin.write(`${code}\n`, (error) => {
      if (error) this.finish(flow, "failed", "The code could not be handed to Claude Code on the server. Start sign-in again.", "failed");
    });
    return flow;
  }

  private awaitResult(flow: Flow): Promise<void> {
    return new Promise<void>((resolveDone, rejectDone) => {
      if (flow.status.phase !== "waiting") {
        if (flow.status.phase === "succeeded") resolveDone();
        else rejectDone(withSignInReason(new Error(flow.status.message ?? "Claude sign-in did not finish."), flow.status.reason ?? "failed"));
        return;
      }
      flow.completion = { resolve: resolveDone, reject: rejectDone };
      flow.completeTimer = setTimeout(
        () => this.finish(flow, "failed", "Claude Code did not finish the sign-in after the code was entered. Start sign-in again.", "timed_out"),
        this.options.completeTimeoutMs ?? 60_000,
      );
      flow.completeTimer.unref();
    });
  }

  async get(flowId: string): Promise<ProviderAuthenticationStatus> {
    if (!flowId || this.flow?.status.flowId !== flowId) throw new Error(NOT_AVAILABLE);
    const lines = this.flow.lines;
    return { ...this.flow.status, ...(lines.length ? { output: [...lines] } : {}) };
  }

  async cancel(): Promise<void> {
    if (this.flow?.status.phase === "waiting") this.finish(this.flow, "cancelled", "Claude sign-in cancelled.", "cancelled");
    await this.flow?.stopping;
    if (this.flow?.terminationFailed) throw new Error(this.flow.status.message);
    if (this.logoutChild && !await this.stopChild(this.logoutChild)) {
      throw new Error("Claude Code could not be stopped on this server. Ask the server administrator to stop the account command before trying again.");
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
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing out.");
    if (this.flow?.status.phase === "waiting") throw new Error("Finish or cancel the Claude sign-in in progress before signing out.");
    await this.flow?.stopping;
    if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing out.");
    const env = this.options.environment();
    const home = env.HOME || env.USERPROFILE || homedir();
    if (!isAbsolute(home) || (env.CLAUDE_CONFIG_DIR && !isAbsolute(env.CLAUDE_CONFIG_DIR))) {
      throw new Error("Use an absolute HOME and CLAUDE_CONFIG_DIR path for this server's Claude provider before signing out.");
    }
    const homeKey = canonicalPath(resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude")));
    if (authenticatingHomes.has(homeKey)) {
      throw new Error("A Claude sign-in is running for this server account. Finish or cancel it before signing out.");
    }
    authenticatingHomes.add(homeKey);
    try {
      await this.logout(env);
      if (this.disposed) throw new Error("This provider was removed. Refresh Settings before signing out.");
      const status = await this.authStatus(env);
      if (status === "in") throw new Error("Claude Code still reports a sign-in on this server. Update Claude Code and check its auth status before trying again.");
      if (status === "unknown") throw new Error("Claude Code could not confirm the sign-out on this server. Update Claude Code and check its auth status before trying again.");
    } finally {
      // A command the OS could not stop may still change credentials: keep the home reserved until it exits.
      const child = this.logoutChild;
      if (child && child.exitCode === null && child.signalCode === null) {
        child.once("close", () => authenticatingHomes.delete(homeKey));
      } else authenticatingHomes.delete(homeKey);
    }
  }

  private logout(env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolveDone, rejectDone) => {
      if (this.disposed) {
        rejectDone(new Error("This provider was removed. Refresh Settings before signing out."));
        return;
      }
      let child: ReturnType<typeof spawnCli>;
      try {
        child = spawnCli(this.options.cli, ["auth", "logout"], { env: { ...env, NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"] });
      } catch {
        rejectDone(new Error("Claude Code could not start on this server. Install or update the configured Claude CLI, then try again."));
        return;
      }
      this.logoutChild = child;
      child.stdin.end();
      child.stdout.on("data", () => {});
      child.stderr.on("data", () => {});
      // A hung CLI must not hold the credential-home lock forever.
      const timer = setTimeout(() => {
        void this.stopChild(child).catch(() => false).then((stopped) => {
          if (!stopped) rejectDone(new Error("Claude Code could not be stopped on this server. Ask the server administrator to stop the account command before trying again."));
        });
      }, this.options.startupTimeoutMs ?? 30_000);
      timer.unref();
      child.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        rejectDone(new Error(error.code === "ENOENT"
          ? "Claude Code is not installed on this server. Install it on the server, then try again."
          : "Claude Code could not start on this server. Check the configured CLI path and its executable permissions."));
      });
      child.once("close", () => {
        clearTimeout(timer);
        if (this.logoutChild === child) this.logoutChild = null;
        resolveDone();
      });
    });
  }

  private signedIn(env: NodeJS.ProcessEnv): Promise<boolean> {
    return this.authStatus(env).then((status) => status === "in");
  }

  private authStatus(env: NodeJS.ProcessEnv): Promise<"in" | "out" | "unknown"> {
    return new Promise((resolveStatus) => {
      let child: ReturnType<typeof spawnCli>;
      try {
        child = spawnCli(this.options.cli, ["auth", "status", "--json"], { env: { ...env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
      } catch {
        resolveStatus("unknown");
        return;
      }
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", () => {});
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveStatus("unknown");
      }, 8_000);
      timer.unref();
      child.once("error", () => {
        clearTimeout(timer);
        resolveStatus("unknown");
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        try {
          const status: unknown = JSON.parse(stdout);
          const loggedIn = typeof status === "object" && status !== null ? Reflect.get(status, "loggedIn") : undefined;
          resolveStatus(code === 0 && loggedIn === true ? "in" : code === 1 && loggedIn === false ? "out" : "unknown");
        } catch {
          resolveStatus("unknown");
        }
      });
    });
  }

  private login(flow: Flow): void {
    if (flow.status.phase !== "waiting") return;
    let child: ReturnType<typeof spawnCli>;
    try {
      // No browser on a server: the CLI then prints the link instead of opening it.
      const browserless = process.platform === "win32" ? {} : { BROWSER: "true" };
      child = spawnCli(this.options.cli, ["auth", "login"], {
        env: { ...flow.env, ...browserless, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      this.finish(flow, "failed", "Claude Code could not start on this server. Install or update the configured Claude CLI, then try again.", "failed");
      return;
    }
    flow.child = child;
    const receive = (stream: Stream) => (chunk: Buffer) => {
      if (flow.status.phase !== "waiting") return;
      flow.received += chunk.length;
      if (flow.received > MAX_OUTPUT) {
        this.finish(flow, "failed", "Claude Code returned an unexpected sign-in response. Update the server's Claude CLI and try again.", "failed");
        return;
      }
      const text = chunk.toString("utf8");
      this.keepLines(flow, stream, text);
      if (flow.ready) return;
      flow.output += text;
      const prompt = claudeLoginPrompt(flow.output);
      if (!prompt) return;
      flow.output = "";
      flow.status = { ...flow.status, authorizationUrl: prompt.authorizationUrl };
      flow.ready = true;
      clearTimeout(flow.startupTimer);
      flow.resolve({ ...flow.status, phase: "waiting" });
    };
    child.stdout.on("data", receive("out"));
    child.stderr.on("data", receive("err"));
    child.once("error", (error: NodeJS.ErrnoException) => {
      const message = error.code === "ENOENT"
        ? "Claude Code is not installed on this server. Install it on the server, then try again."
        : "Claude Code could not start on this server. Check the configured CLI path and its executable permissions.";
      this.finish(flow, "failed", message, error.code === "ENOENT" ? "not_installed" : "failed");
    });
    child.once("close", (code) => {
      if (flow.child === child) flow.child = null;
      if (flow.status.phase !== "waiting") return;
      this.keepLines(flow, "out", "\n");
      this.keepLines(flow, "err", "\n");
      flow.output = "";
      void this.signedIn(flow.env).then((signedIn) => {
        if (flow.status.phase !== "waiting") return;
        if (signedIn && (!flow.signedInBefore || (flow.codeSent && code === 0))) {
          this.finish(flow, "succeeded");
          return;
        }
        const refused = flow.refused;
        this.finish(flow, "failed", flow.codeSent
          ? refused
            ? "Anthropic did not accept that code. Start sign-in again and paste the whole code it shows."
            : "Claude Code finished but is not signed in. Start sign-in again."
          : code === 0
            ? "Claude Code finished but is not signed in. Start sign-in again."
            : "Claude Code stopped before the sign-in finished. Check the server's connection and try again.", refused ? "refused" : "exited");
      });
    });
  }

  /** Whole lines only, so a line is judged once it is complete. Security: nothing the CLI writes after the code is kept, so
   * an echo of the code can never reach a status; the outcome is told by the status's own message. */
  private keepLines(flow: Flow, stream: Stream, text: string): void {
    const parts = (flow.partial[stream] + text).split(/\r\n|\n|\r/);
    flow.partial[stream] = parts.pop()!.slice(-MAX_OUTPUT);
    for (const raw of parts) {
      if (flow.codeSent) {
        if (/invalid|expired|denied|rejected/i.test(raw)) flow.refused = true;
        continue;
      }
      const line = outputLine(raw);
      if (!line || flow.lines.at(-1) === line) continue;
      flow.lines.push(line);
      if (flow.lines.length > OUTPUT_LINES) flow.lines.shift();
    }
  }

  /** `reason`: why it ended, as a fixed code, on the status and on the error a waiting start or code gets. */
  private finish(flow: Flow, phase: Exclude<ProviderAuthenticationStatus["phase"], "waiting">, message?: string, reason?: SignInOutcome): void {
    if (flow.status.phase !== "waiting") return;
    clearTimeout(flow.startupTimer);
    clearTimeout(flow.expiryTimer);
    clearTimeout(flow.completeTimer);
    flow.status = {
      phase,
      flowId: flow.status.flowId,
      authorizationUrl: null,
      expiresAt: null,
      ...(phase !== "succeeded" && message ? { message } : {}),
      ...(phase !== "succeeded" && reason ? { reason } : {}),
    };
    flow.output = "";
    flow.partial = { out: "", err: "" };

    const failure = () => {
      const error = new Error(message ?? "Claude sign-in did not finish.");
      return reason ? withSignInReason(error, reason) : error;
    };
    if (!flow.ready) {
      if (phase === "succeeded") flow.resolve({ ...flow.status, phase });
      else flow.reject(failure());
    }
    if (flow.completion) {
      if (phase === "succeeded") flow.completion.resolve();
      else flow.completion.reject(failure());
      flow.completion = undefined;
    }
    flow.stopping = this.stopChild(flow.child)
      .catch(() => false)
      .then((stopped) => {
        const release = () => authenticatingHomes.delete(flow.homeKey);
        if (stopped) {
          release();
          return;
        }
        flow.terminationFailed = true;
        flow.status = { ...flow.status, phase: "failed", message: "Claude Code could not be stopped on this server. Ask the server administrator to stop the login process before trying again.", reason: "failed" };
        const child = flow.child;
        if (!child || child.exitCode !== null || child.signalCode !== null) release();
        else child.once("close", release);
      });
    if (phase === "succeeded") void this.options.onAuthenticated?.().catch(() => {});
  }

  private async stopChild(child: ChildProcess | null): Promise<boolean> {
    if (!child || (await killCliTree(child, this.options.terminateTimeoutMs ?? 1500))) return true;
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    } else child.kill("SIGKILL");
    await new Promise<void>((resolveStop) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolveStop();
      const timer = setTimeout(resolveStop, 1500);
      timer.unref();
      child.once("close", () => {
        clearTimeout(timer);
        resolveStop();
      });
    });
    return child.exitCode !== null || child.signalCode !== null;
  }
}
