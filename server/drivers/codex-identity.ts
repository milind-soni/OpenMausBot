// Codex resolves its own effective account (keyring included): reading auth.json directly can label an
// API-key or keyring login with an old file's email. Only the protocol's display email leaves here.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { userHome } from "../env-path.ts";
import { botBox } from "../bot-box/box.ts";
import { killCliTree, spawnCli } from "../procs.ts";

const MAX_OUTPUT = 16_384;
const RATE_LIMITS_MAX_OUTPUT = 262_144;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function codexHome(env: Record<string, string | undefined>): string | null {
  if (env.CODEX_HOME) return isAbsolute(env.CODEX_HOME) ? resolve(env.CODEX_HOME) : null;
  const home = userHome(env);
  return isAbsolute(home) ? join(home, ".codex") : null;
}

/**
 * Security: the server's own reads of Codex (this account read, the model catalog) run outside the bot box with the
 * server's HOME, where a bot can write ~/.codex/config.toml. A provider there with an `auth.command` is run by
 * `codex app-server` when it lists models (seen with codex-cli 0.160.1), so on a self-hosted server whose box is on, or
 * required, these reads
 * name OpenAI's provider (the account and catalog they are about) and a planted one is never active. Elsewhere nothing
 * boxed writes that HOME, and they read as before. server/drivers/planted-home-config.test.ts.
 */
export const CODEX_OFFICIAL_READ_ARGS: readonly string[] = ["app-server", "-c", 'model_provider="openai"'];

export function codexReadArgs(boxOn = botBox.hardensServerReads()): string[] {
  return boxOn ? [...CODEX_OFFICIAL_READ_ARGS] : ["app-server"];
}

/** Unsupported CLIs and uncertain answers stay unnamed; never fall back to a possibly inactive credential file. */
export async function codexAccountEmail(
  cli: string,
  env: Record<string, string | undefined>,
  timeoutMs = 3_000,
): Promise<string | null> {
  const email = (await readCodexAccount(cli, env, timeoutMs))?.email;
  return typeof email === "string" && email.length <= 254 && EMAIL.test(email) && !/[\p{Cc}\p{Cf}]/u.test(email) ? email : null;
}

/** Who Codex says it is signed in as (codex-cli 0.174.0 `account/read`: `apiKey`, or `chatgpt` with its email, plan, workspace,
 * user id and, in `workspaceRouting`, the ChatGPT account id), resolved by Codex itself, keyring included. Null when Codex
 * reports no account, undefined when it could not tell (no Codex home, no answer, an error such as an unsupported CLI). */
export interface CodexAccount { type: string; email: string | null; plan: string | null; workspace: string | null; user: string | null; account: string | null }
export async function readCodexAccount(cli: string, env: Record<string, string | undefined>, timeoutMs = 3_000): Promise<CodexAccount | null | undefined> {
  const answer = await askCodexAppServer(cli, env, "account/read", { refreshToken: false }, timeoutMs, MAX_OUTPUT);
  if (!answer || !("result" in answer)) return undefined;
  const result = answer.result as { account?: Record<string, unknown> | null; userId?: unknown; workspaceRouting?: { chatgptAccountId?: unknown } | null } | null;
  const account = result?.account;
  if (account === null) return null;
  if (!account || typeof account.type !== "string") return undefined;
  const text = (value: unknown) => typeof value === "string" ? value : null;
  return account.type === "chatgpt"
    ? { type: "chatgpt", email: text(account.email), plan: text(account.planType), workspace: text(account.workspaceName), user: text(result?.userId), account: text(result?.workspaceRouting?.chatgptAccountId) }
    : { type: account.type, email: null, plan: null, workspace: null, user: null, account: null };
}

/** `account/rateLimits/read` (openai/codex app-server-protocol v2): Codex reads its own sign-in's limits from OpenAI. Null
 * when there are none to read: no Codex home, a CLI without the method (-32601), or an invalid request (-32600: no login,
 * an API-key login, a provider with no usage). Rejects when it does not answer or fails to fetch them. */
export async function readCodexRateLimits(cli: string, env: Record<string, string | undefined>, timeoutMs = 15_000): Promise<unknown> {
  const answer = await askCodexAppServer(cli, env, "account/rateLimits/read", undefined, timeoutMs, RATE_LIMITS_MAX_OUTPUT);
  if (answer === undefined) return null;
  if (answer === null) throw new Error("Codex did not answer the usage read");
  if ("result" in answer) return answer.result;
  const code = (answer.error as { code?: unknown } | null)?.code;
  if (code === -32601 || code === -32600) return null;
  throw new Error("Codex could not read its usage");
}

/** One request to a `codex app-server` started for it, which is stopped before this answers: its result or error, null when
 * it gave neither (no CLI, a timeout, bad output, a process that would not stop), undefined when there is no Codex home to
 * ask about. */
async function askCodexAppServer(
  cli: string,
  env: Record<string, string | undefined>,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
  maxOutput: number,
): Promise<{ result: unknown } | { error: unknown } | null | undefined> {
  const cwd = env.HOME || env.USERPROFILE || homedir();
  if (!isAbsolute(cwd) || !codexHome(env)) return undefined;
  return new Promise((resolveAnswer) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      child = spawnCli(cli, codexReadArgs(), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolveAnswer(null);
      return;
    }
    let finishing = false;
    let buffer = "";
    let outputBytes = 0;
    let initialized = false;
    const finish = async (answer: { result: unknown } | { error: unknown } | null) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      let stopped = await killCliTree(child, 1_000);
      if (!stopped && child.pid) {
        try {
          if (process.platform === "win32") child.kill("SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
        stopped = await killCliTree(child, 1_000);
      }
      resolveAnswer(stopped ? answer : null);
    };
    const timer = setTimeout(() => { void finish(null); }, timeoutMs);
    timer.unref();
    const send = (message: unknown) => {
      try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { void finish(null); }
    };
    child.stdin.on("error", () => { void finish(null); });
    child.stderr.resume(); // Do not retain or log raw CLI errors or credentials.
    child.on("error", () => { void finish(null); });
    child.on("close", () => { void finish(null); });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (finishing) return;
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > maxOutput) { void finish(null); return; }
      buffer += chunk;
      let newline: number;
      while (!finishing && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message: any;
        try { message = JSON.parse(line); } catch { void finish(null); return; }
        if (!initialized && message?.id === 1) {
          if (message.error || !message.result) { void finish(null); return; }
          initialized = true;
          send({ method: "initialized", params: {} });
          send({ id: 2, method, ...(params ? { params } : {}) });
        } else if (initialized && message?.id === 2) {
          void finish(message.error ? { error: message.error } : { result: message.result ?? null });
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "openmausbot", version: "1" } } });
  });
}
