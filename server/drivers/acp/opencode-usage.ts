// OpenCode Go's quota, read with OpenCode's own CLI: `opencode api --standalone GET /api/experimental/usage/limits`
// (opencode 2.5.1) prints the signed-in account's rolling, weekly and monthly Go meters. A private standalone server
// keeps the read on this instance's environment instead of sharing a background service started with another one.
import { execCliBoxed } from "../../procs.ts";

type Env = Record<string, string | undefined>;

const USAGE_TIMEOUT_MS = 15_000;
const USAGE_MAX_BUFFER = 262_144;
const USAGE_ARGS = ["api", "--standalone", "GET", "/api/experimental/usage/limits"];
const NO_USAGE = /unknown (?:command|subcommand|option|flag)|no such command|HTTP (?:401|403|404)\b/i;

/** The CLI's usage reply, or null when this CLI has no Go usage to report (an older CLI, no Go plan, or signed out).
 * Rejects when the read does not answer or fails. */
export function readOpenCodeGoUsage(cli: string, env: Env, allowEnv: readonly string[] = [], timeoutMs = USAGE_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execCliBoxed(cli, USAGE_ARGS, {
      timeout: timeoutMs, maxBuffer: USAGE_MAX_BUFFER, env: { ...env, OPENCODE_DISABLE_MODELS_FETCH: "1" },
      box: { allowEnv, engine: "opencodeGo" },
    }, (error, stdout, stderr) => {
      if (NO_USAGE.test(`${stdout}\n${stderr}`)) {
        resolve(null);
        return;
      }
      if (error) {
        reject(new Error(stderr.trim() || error.message));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as unknown);
      } catch {
        reject(new Error("OpenCode returned an unreadable usage reply"));
      }
    });
  });
}
