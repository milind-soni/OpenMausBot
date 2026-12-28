// OpenCode keeps its logins in <xdg data>/opencode/auth.json. OpenMausBot never reads that file: which logins it holds comes
// from OpenCode's own `opencode auth list` (1.18.27 names each stored login's provider and kind, never a key), asked again only
// when the file's stat changes, and whether one changed comes from that stat alone. OpenCode 2 runs some commands through a
// shared background service that keeps the environment it started with; `auth list` there is unverified, so on any CLI but
// OpenCode 1 the file being there stands for a login.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { execCliBoxed } from "../../procs.ts";

type Env = Record<string, string | undefined>;

/** The CLI is xdg-flavoured on every platform (`opencode auth list` on macOS prints
 * `~/.local/share/opencode/auth.json`), so the xdg path comes first. */
export function storedAuthPaths(env: Env): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const roots = [
    env.XDG_DATA_HOME || join(home, ".local", "share"),
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : process.platform === "win32"
        ? env.LOCALAPPDATA || join(home, "AppData", "Local")
        : "",
  ].filter(Boolean);
  return [...new Set(roots)].map((root) => join(root, "opencode", "auth.json"));
}

/** The login files' stats, never their contents: a sign-in, a sign-out and a key rotated in place each change one (a rewrite
 * changes ctime even when size and mtime are put back). */
export function openCodeLoginsFingerprint(env: Env): string {
  return storedAuthPaths(env).map((path) => {
    try {
      const stat = statSync(path);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch {
      return "-";
    }
  }).join("|");
}

/** `any`: OpenCode holds a login of any provider; `go`: one of them is OpenCode Go. */
export interface OpenCodeSignIns { any: boolean; go: boolean }

/** `opencode auth list` as OpenCode 1.18.27 prints it: a Credentials box with one `●  <Provider> <kind>` line per stored
 * login and an `N credentials` count, then, when provider keys are set, an Environment box. Null for anything else. */
export function parseOpenCodeAuthList(stdout: string): OpenCodeSignIns | null {
  // oxlint-disable-next-line no-control-regex
  const stored = stdout.replace(/\u001b\[[0-9;]*m/g, "").split(/^\S*\s*Environment\b/m)[0]!;
  const count = /^\S*\s*(\d+) credentials?\s*$/m.exec(stored);
  if (!count) return null;
  return { any: Number(count[1]) > 0, go: /^●\s+(?:OpenCode Go|opencode-go)\s/m.test(stored) };
}

/** When OpenCode cannot answer (an older or newer CLI, a failure): a login file there, or logins handed in by environment. */
function presentByFile(env: Env): OpenCodeSignIns {
  const held = Boolean(env.OPENCODE_AUTH_CONTENT?.trim()) || storedAuthPaths(env).some((path) => {
    try { return statSync(path).size > 0; } catch { return false; }
  });
  return { any: held, go: held };
}

function askOpenCode(cli: string, args: string[], env: Env, allowEnv: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execCliBoxed(cli, args, { timeout: 15_000, env, box: { allowEnv, engine: "opencodeGo" } }, (error, stdout) => resolve(error ? null : stdout));
  });
}

const answers = new Map<string, { stamp: string; answer: Promise<OpenCodeSignIns> }>();

/** OpenCode's own word on the logins it holds, asked once per change to the login files or the logins handed in by
 * environment. */
export function openCodeSignIns(cli: string, env: Env, allowEnv: readonly string[] = []): Promise<OpenCodeSignIns> {
  const place = JSON.stringify([cli, storedAuthPaths(env)]);
  const stamp = createHash("sha256").update(JSON.stringify([openCodeLoginsFingerprint(env), env.OPENCODE_AUTH_CONTENT ?? ""])).digest("hex");
  const known = answers.get(place);
  if (known?.stamp === stamp) return known.answer;
  const answer = (async () => {
    // The version is asked as the engine's version probe asks it. The listing starts no catalog refetch (whose lock a process
    // that ends early leaves held).
    if (/^\D*(\d+)\./.exec(await askOpenCode(cli, ["--version"], env, allowEnv) ?? "")?.[1] !== "1") return presentByFile(env);
    // Two OpenCode processes starting together in a fresh home race to create its database and one fails: asked once more.
    const ask = () => askOpenCode(cli, ["auth", "list"], { ...env, OPENCODE_DISABLE_MODELS_FETCH: "1" }, allowEnv);
    const said = await ask() ?? await ask();
    return (said !== null ? parseOpenCodeAuthList(said) : null) ?? presentByFile(env);
  })();
  answers.set(place, { stamp, answer });
  return answer;
}

/** Forget every answer (tests). */
export function resetOpenCodeSignIns(): void { answers.clear(); }
