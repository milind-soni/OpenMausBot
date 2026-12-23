// Codex keeps its own login in <CODEX_HOME>/auth.json unless config.toml moves it to the keyring
// (`cli_auth_credentials_store`, "file" by default in codex-cli 0.160.1). OpenMausBot never reads that file: whether a
// login is there, and whether it changed, comes from its place on disk (stat), and who it is from Codex's own `account/read`.
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { execCli } from "../procs.ts";
import { inconclusiveFailure } from "../harness/probe-hold.ts";
import { codexHome, readCodexAccount, type CodexAccount } from "./codex-identity.ts";

type Env = Record<string, string | undefined>;

/** The login file's stat, never its contents: a sign-in, a sign-out, a switch and a renewal each change it. Null when there is
 * no file login (none, or a keyring one). */
export function codexLoginStamp(env: Env): string | null {
  const home = codexHome(env);
  if (!home) return null;
  try {
    const stat = statSync(join(home, "auth.json"));
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;
  } catch {
    return null;
  }
}

/** Codex's answer per login file (a bot's or a plan's home links the person's in), for the file as it was when Codex was asked:
 * its account, null for none, undefined when it could not tell (asked again after RETRY_MS). `type` is the last kind it named. */
const accounts = new Map<string, { stamp: string; account: CodexAccount | null | undefined; at: number; type?: string }>();
const RETRY_MS = 10 * 60_000;
const loginFile = (home: string): string => {
  const file = join(home, "auth.json");
  try { return realpathSync(file); } catch { return file; }
};
const asking = new Map<string, Promise<CodexAccount | null | undefined>>();
const kicked = new Map<string, string>();

/** Codex's account for the file login there now: asked once per change to the file, so a turn on an unchanged login starts no
 * process. Null without a file login or with none Codex can name; undefined when Codex could not tell. */
export function refreshCodexAccount(cli: string, env: Env): Promise<CodexAccount | null | undefined> {
  const home = codexHome(env), stamp = codexLoginStamp(env);
  if (!home || stamp === null) return Promise.resolve(null);
  const file = loginFile(home), known = accounts.get(file);
  if (known?.stamp === stamp && (known.account !== undefined || Date.now() - known.at < RETRY_MS)) return Promise.resolve(known.account);
  const key = `${file}\0${stamp}`;
  const pending = asking.get(key) ?? readCodexAccount(cli, env).then((account) => {
    // Another Codex may have rewritten the file meanwhile: that answer is about a login no longer there.
    if (codexLoginStamp(env) === stamp) {
      const type = account === undefined ? accounts.get(file)?.type : account?.type;
      accounts.set(file, { stamp, account, at: Date.now(), ...(type ? { type } : {}) });
    }
    return account;
  }).finally(() => asking.delete(key));
  asking.set(key, pending);
  return pending;
}

/** The account Codex last named for the file login there now; undefined when it was not asked since the file changed. */
export function knownCodexAccount(env: Env): CodexAccount | null | undefined {
  const home = codexHome(env), stamp = codexLoginStamp(env);
  if (!home || stamp === null) return null;
  const known = accounts.get(loginFile(home));
  return known?.stamp === stamp ? known.account : undefined;
}

/** The stored ChatGPT login as a key-rejection mark: its stamp, which a new sign-in changes. A login Codex last named as an API
 * key is not one (a ChatGPT sign-in cannot fix it), nor a file it names no account for; one never asked about counts as
 * ChatGPT, the kind Codex signs in. With `cli`, a file that changed since Codex last answered is asked about in the background,
 * once, for the next call. */
export function codexChatgptLoginMark(env: Env, cli?: string): [string, string] | null {
  const home = codexHome(env), stamp = codexLoginStamp(env);
  if (!home || stamp === null) return null;
  const file = loginFile(home), known = accounts.get(file);
  if (cli && known?.stamp !== stamp && kicked.get(file) !== stamp) {
    kicked.set(file, stamp);
    void refreshCodexAccount(cli, env);
  }
  if (known?.stamp === stamp && known.account === null) return null;
  return known?.type === undefined || known.type === "chatgpt" ? [`codex-login:${home}`, stamp] : null;
}

/** Forget every answer (tests). */
export function resetCodexAccounts(): void { accounts.clear(); kicked.clear(); }

/** codex-cli 0.160.1 says "Logged in using …", "Not logged in", or "Error checking login status: …" for an auth.json it
 * cannot read; 0.165.0 says "API key configured - …" for an API-key login. */
export function codexReportsLogin(said: string): boolean {
  return /^(?:logged in|api key configured)\b/im.test(said);
}

/** 0.160.1 says "Logged in using an API key - …", 0.165.0 "API key configured - …": a key, not a ChatGPT sign-in. */
const API_KEY_LOGIN = /^(?:api key configured|logged in using an api key)\b/im;

export type CodexLoginStatus = "signed-in" | "signed-out" | "unknown";

/** `apiKey` is true for an API-key login, which `codex logout` as a ChatGPT sign-out cannot confirm. */
/** `busy`: the check could not finish (out of time, killed, no room to start it), which says nothing about the login. */
export function readCodexLogin(cli: string, env: Env): Promise<{ status: CodexLoginStatus; apiKey: boolean; busy?: true }> {
  return new Promise((resolve) => execCli(cli, ["login", "status"], { timeout: 8000, env }, (err, stdout, stderr) => {
    const said = `${stdout}\n${stderr ?? ""}`;
    const signedIn = !err && codexReportsLogin(said);
    resolve({
      status: signedIn ? "signed-in" : err && /^(?:not logged in|error checking login status)\b/im.test(said) ? "signed-out" : "unknown",
      apiKey: signedIn && API_KEY_LOGIN.test(said),
      ...(!signedIn && inconclusiveFailure(err) ? { busy: true as const } : {}),
    });
  }));
}

/** Whether Codex is signed in, by its last check that finished: one that could not finish keeps the answer before it. */
export function keptCodexLogin(): (login: { status: CodexLoginStatus; busy?: true }) => boolean {
  let last: boolean | undefined;
  return (login) => (login.busy && last !== undefined ? last : (last = login.status === "signed-in"));
}

export async function codexLoginStatus(cli: string, env: Env): Promise<CodexLoginStatus> {
  return (await readCodexLogin(cli, env)).status;
}

/** Without a login Codex still runs a turn and fails only after a minute of reconnects. Only Codex's own "not
 * logged in" counts, and a login it reads from elsewhere is remembered so later turns skip the check, until
 * `forget` is called because a turn found that login gone. */
export function codexLoginCheck(cli: string): { check: (env: Env) => Promise<"missing" | "present">; forget: () => void } {
  let confirmedWithout: string | null | undefined;
  let forgets = 0;
  // A file login Codex names an account for is there; one it names none for (unreadable, half written), or could not say, is
  // asked about below.
  const held = async (env: Env) => codexLoginStamp(env) !== null && await refreshCodexAccount(cli, env) != null;
  return {
    check: async (env) => {
      const stamp = codexLoginStamp(env), forgetsBefore = forgets;
      if (await held(env) || stamp === confirmedWithout) return "present";
      const status = await codexLoginStatus(cli, env);
      if (status === "signed-in" && forgets === forgetsBefore) confirmedWithout = stamp;
      // Another Codex may be rewriting auth.json: a file that changed since is not a missing login.
      return status === "signed-out" && codexLoginStamp(env) === stamp && !await held(env) ? "missing" : "present";
    },
    forget: () => { forgets += 1; confirmedWithout = undefined; },
  };
}
