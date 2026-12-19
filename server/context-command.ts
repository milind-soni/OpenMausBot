// A bot's optional context command: before the engine sends a turn, the command runs with the person's message on
// stdin and its stdout goes in front of the message, the way recall passages do. The person owns the command and
// its output; any failure (non-zero exit, timeout, empty output) simply adds no context and never fails the turn.
import { spawn, type ChildProcess } from "node:child_process";

import { redactSecretsInText } from "./redact.ts";

export const CONTEXT_COMMAND_TIMEOUT_MS = 5_000;
export const CONTEXT_COMMAND_MAX_CHARS = 8_000;
/** The header that tells the model where the extra text came from. */
export const CONTEXT_COMMAND_HEADER = "Context command output (from this bot's contextCommand setting):";

export interface ContextCommandInput {
  command?: string;
  /** The person's message, written to the command's stdin. */
  message: string;
  cwd?: string;
  timeoutMs?: number;
  maxChars?: number;
}

/** Runs the command and returns its trimmed stdout, already bounded, or "" when there is nothing to add. */
export function runContextCommand(input: ContextCommandInput): Promise<string> {
  const command = (input.command ?? "").trim();
  if (!command) return Promise.resolve("");
  const timeoutMs = Math.max(100, input.timeoutMs ?? CONTEXT_COMMAND_TIMEOUT_MS);
  const maxChars = Math.max(100, input.maxChars ?? CONTEXT_COMMAND_MAX_CHARS);
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // The command is a shell line the person wrote in Settings, like a routine's; it is not model input.
      child = spawn(command, { shell: true, cwd: input.cwd, stdio: ["pipe", "pipe", "ignore"], env: process.env });
    } catch {
      resolve("");
      return;
    }
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let output = "";
    const finish = (text: string) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(text.slice(0, maxChars).trim());
    };
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish("");
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      // Past the cap the command has nothing more to say: stop it instead of reading on.
      if (output.length > maxChars) {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        finish(output);
      }
    });
    child.stdout?.on("error", () => finish(""));
    child.on("error", () => finish(""));
    child.on("close", () => finish(redactSecretsInText(output)));
    child.stdin?.on("error", () => { /* the command closed stdin early: its output still counts */ });
    child.stdin?.end(`${input.message}\n`);
  });
}

/** The block to put in front of the message, or "" when the command has no output. */
export async function contextCommandBlock(input: ContextCommandInput): Promise<string> {
  const output = await runContextCommand(input);
  if (!output) return "";
  return `${CONTEXT_COMMAND_HEADER}\n${output}`;
}
