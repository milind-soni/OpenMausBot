/** Commands that download the program they start the first time it is used, and start it from a cache afterwards. */
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["uvx", "npx", "bunx", "pipx", "pnpm", "uv"]);

export function launcherOf(command: string): string {
  return command.replaceAll("\\", "/").replace(/\/+$/u, "").split("/").pop()!.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/u, "");
}

/** What a package runner is given to run, or null for any other command. `cmd /c npx …` is how Windows setups write it. */
export function packageRunnerArgs({ command, args }: { command: string; args: readonly string[] }): readonly string[] | null {
  if (PACKAGE_RUNNERS.has(launcherOf(command))) return args;
  return launcherOf(command) === "cmd" && args[0]?.toLowerCase() === "/c" && PACKAGE_RUNNERS.has(launcherOf(args[1] ?? "")) ? args.slice(2) : null;
}
