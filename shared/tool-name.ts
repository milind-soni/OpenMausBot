// A tool chip's display title is not a tool identity: Codex and ACP agents title
// a command chip with the command line itself. Anything that counts or groups
// tool calls needs the identity instead.
import { HELD_SECRET_MASK } from "./redact.ts";
import { TOOL_NAMESPACE } from "./tool-surface.ts";

/** The generic identity every command-titled chip counts under. */
export const SHELL_TOOL = "shell";
export const TOOL_TITLE_MAX = 80;
export const COMMAND_SUMMARY_MAX = 200;

const REDACTED_MARKER = new RegExp(`«redacted(?: \\d+ chars)?»|\\[redacted\\]|${HELD_SECRET_MASK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "powershell",
  "pwsh",
  "shell",
  "local_shell",
  "terminal",
  "run_command",
  "run_shell_command",
  "shell_command",
  "exec",
  "execute",
  "exec_command",
  "execute_command",
  "run_terminal_cmd",
  "commandexecution",
  "usershell",
  "computer_exec",
  "vm_exec",
  "composio_remote_bash_tool",
]);

/** A tool name that is itself a command line rather than a bare tool name
 * such as `Bash`. Whitespace or a slash: no provider names a tool that way,
 * and every shell command has one by the time it carries an argument or a
 * path. */
export function nameIsCommand(name: string): boolean {
  return /[\s/]/.test(name);
}

const REGISTERED_SHELL_SERVER = /^(?:mcp_)?(?:agents|computer|composio)_/;

export function isShellToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const bare = name.trim().toLowerCase().replace(TOOL_NAMESPACE, "").split(/\s+/, 1)[0] ?? "";
  return SHELL_TOOL_NAMES.has(bare) || SHELL_TOOL_NAMES.has(bare.replace(REGISTERED_SHELL_SERVER, ""));
}

/** Whether a tool call carrying `summary` is a shell command (named after a
 * shell tool or titled by its command line), rather than a non-shell tool that
 * carries a summary. */
export function isShellCommandCall(name: string | undefined, summary: string | undefined): boolean {
  const command = summary?.trim();
  if (!command) return false;
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed || isShellToolName(trimmed)) return true;
  const oneLine = trimmed.replace(/\s+/g, " ");
  const normalizedCommand = command.replace(/\s+/g, " ");
  const withoutAssignments = normalizedCommand.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:«redacted \d+ chars»|\S*) )+/, "");
  if (
    oneLine === normalizedCommand ||
    (nameIsCommand(trimmed) && oneLine === withoutAssignments) ||
    (summary?.length === COMMAND_SUMMARY_MAX && oneLine.startsWith(normalizedCommand)) ||
    (name?.length === TOOL_TITLE_MAX && normalizedCommand.startsWith(oneLine))
  ) {
    return true;
  }
  const redactedPrefix = normalizedCommand.split(REDACTED_MARKER, 1)[0] ?? "";
  return nameIsCommand(trimmed) && redactedPrefix.length > 0 && redactedPrefix.length < normalizedCommand.length && oneLine.startsWith(redactedPrefix);
}

/** What a tool chip should be counted as. Command-titled chips collapse to
 * one `shell` bucket: keyed on the raw command they never aggregate (a turn
 * that ran one tool twelve times reads as twelve tools), and the raw title
 * is unredacted — unlike `tool.summary`, which drivers bound and redact. */
export function toolIdentity(name: string): string {
  return nameIsCommand(name) ? SHELL_TOOL : name;
}
