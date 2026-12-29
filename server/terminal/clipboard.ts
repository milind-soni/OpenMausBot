import { spawn } from "node:child_process";

import type { Terminal } from "./terminal.ts";

/** What puts text on this computer's clipboard, in the order to try. */
function programs(platform: NodeJS.Platform): Array<[string, ...string[]]> {
  if (platform === "darwin") return [["pbcopy"]];
  if (platform === "win32") {
    return [["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"]];
  }
  return [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--input", "--clipboard"]];
}

const piped = ([program, ...args]: [string, ...string[]], text: string): Promise<boolean> => new Promise((resolve) => {
  const child = spawn(program, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  child.on("error", () => resolve(false));
  child.on("close", (code) => resolve(code === 0));
  child.stdin.on("error", () => undefined);
  child.stdin.end(text);
});

/** "asked" when only the terminal could be told to copy it, which does not say whether it did. */
export async function copyText(text: string, terminal: Terminal, { env = process.env, platform = process.platform, run = piped } = {}): Promise<"copied" | "asked"> {
  // Over SSH the person's clipboard is on the other computer, which only their terminal reaches.
  if (!env.SSH_CONNECTION && !env.SSH_TTY) for (const program of programs(platform)) if (await run(program, text)) return "copied";
  terminal.write(`\u001b]52;c;${Buffer.from(text).toString("base64")}\u001b\\`);
  return "asked";
}
