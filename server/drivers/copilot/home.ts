import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The folder that holds the CLI's account, settings and conversations. */
export function copilotHome(env: Record<string, string | undefined>): string {
  return env.COPILOT_HOME || join((process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(), ".copilot");
}

/** The logins Copilot keeps, to compare: `copilot login` in a terminal, or another account chosen there, changes them. */
export function savedLogins(env: Record<string, string | undefined>): string {
  try {
    const { lastLoggedInUser, loggedInUsers } = readCopilotConfig(env)?.values ?? {};
    return JSON.stringify([lastLoggedInUser, loggedInUsers]);
  } catch {
    return "";
  }
}

/** Copilot's own `config.json`, which it heads with comment lines; null when there is none. Throws when it does not read. */
export function readCopilotConfig(env: Record<string, string | undefined>): { path: string; comments: string; values: Record<string, unknown> } | null {
  const path = join(copilotHome(env), "config.json");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const comments = /^(?:[ \t]*(?:\/\/[^\n]*)?\r?\n)*/.exec(text)![0];
  return { path, comments, values: JSON.parse(text.slice(comments.length)) as Record<string, unknown> };
}
