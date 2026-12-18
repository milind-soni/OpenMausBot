import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SERVER_ROOT } from "../../proxy-paths.ts";

/** The preload Qwen loads before its own code. Beside this module in a checkout; copied under dist-server in a bundle. */
export function stdioWriteGuardFile(): string {
  const beside = join(dirname(fileURLToPath(import.meta.url)), "stdio-write-guard.cjs");
  return existsSync(beside) ? beside : join(SERVER_ROOT, "drivers", "acp", "stdio-write-guard.cjs");
}

function nodeOptionToken(file: string): string {
  return /[\s"]/u.test(file) ? `"${file.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : file;
}

/** Ask Node to load the stdio guard in this Qwen process. An existing NODE_OPTIONS is kept. */
export function guardQwenStdio(env: Record<string, string | undefined>): void {
  const file = stdioWriteGuardFile();
  if (!existsSync(file)) return;
  // Windows treats environment names case-insensitively, so keep an existing spelling such as Node_Options.
  const key = Object.keys(env).find((name) => name.toUpperCase() === "NODE_OPTIONS") ?? "NODE_OPTIONS";
  const current = env[key] ?? "";
  if (current.includes(file)) return;
  const flag = `--require ${nodeOptionToken(file)}`;
  env[key] = current.trim() ? `${current.trim()} ${flag}` : flag;
}
