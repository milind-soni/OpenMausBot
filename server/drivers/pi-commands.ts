// Pi's own slash commands: extension commands, prompt templates and skills. Pi lists them over RPC (`get_commands`,
// pi-coding-agent docs/rpc-commands.md) and runs one only when a prompt message starts with its `/name`.
import type { SessionSlashCommand } from "../../shared/runtime-events.ts";
import { normalizeSlashCommands } from "./acp/session-commands.ts";
import type { PiProcess } from "./pi-process.ts";

const COMMANDS_TIMEOUT_MS = 10_000;
/** How long a turn that starts with `/` waits for a new process's list before sending its words as they are. */
export const SLASH_TURN_WAIT_MS = 3_000;

/** Asks a new process for its commands; a pi or fork that refuses or never answers `get_commands` has none. */
export function loadPiCommands(proc: PiProcess): void {
  proc.commands = proc.request("get_commands", { type: "get_commands" }, COMMANDS_TIMEOUT_MS).then(
    (data) => {
      const commands = (data as { commands?: unknown } | undefined)?.commands;
      return Array.isArray(commands) ? normalizeSlashCommands(commands) : [];
    },
    () => [],
  );
}

/** The process's commands, waited for up to `ms`. */
export function piCommandsWithin(proc: PiProcess, ms: number): Promise<SessionSlashCommand[]> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve([]), ms);
    timer.unref?.();
    void proc.commands.then((commands) => { clearTimeout(timer); resolve(commands); });
  });
}

/** The advertised command `text` starts with, matched by name whatever its case. */
export function leadingPiCommand(text: string, commands: readonly SessionSlashCommand[]): string | null {
  const name = /^\/(\S+)/.exec(text)?.[1]?.toLowerCase();
  if (!name) return null;
  return commands.find((command) => command.name.toLowerCase() === name)?.name ?? null;
}
