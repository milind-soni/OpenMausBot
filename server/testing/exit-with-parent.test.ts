import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";

import { waitForExit } from "./cleanup.ts";

const hook = new URL("exit-with-parent.mjs", import.meta.url).href;
const signIn = new URL("fake-antigravity-signin.ts", import.meta.url).href;
const HOLD = "setInterval(() => {}, 1000); console.log('READY');";

/** A parent that starts `args` as its child and passes the child its own output pipe, so the pipe ends when both are gone. */
async function parentOf(args: string[], firstLine = "") {
  const parent = spawn(process.execPath, ["-e", [
    'const { spawn } = require("node:child_process");',
    `const child = spawn(process.execPath, ${JSON.stringify(args)}, { stdio: ["pipe", "inherit", "inherit"] });`,
    'console.log("PID:" + child.pid);',
    `child.stdin.write(${JSON.stringify(firstLine)});`,
    "setInterval(() => {}, 1000);",
  ].join("\n")], { stdio: ["ignore", "pipe", "pipe"] });
  const seen = { output: "", ended: false };
  parent.stdout.on("data", (chunk) => { seen.output += chunk; });
  parent.stderr.on("data", (chunk) => { seen.output += chunk; });
  parent.stdout.on("end", () => { seen.ended = true; });
  return { parent, seen };
}

it.each([
  ["a server that shuts down on SIGTERM", ["--import", hook, "-e", HOLD], "READY", ""],
  ["a server whose own PID for its parent never changes, as on Windows",
    ["--import", `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "ppid", { value: process.ppid });')}`, "--import", hook, "-e", HOLD], "READY", ""],
  ["the fake Google sign-in, waiting on its callback", ["--experimental-strip-types", "--input-type=module", "-e", `await import(${JSON.stringify(signIn)});`],
    "Open the following link", `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "authenticate" })}\n`],
])("ends %s once its parent is killed", async (_, args, ready, firstLine) => {
  const { parent, seen } = await parentOf(args, firstLine);
  try {
    await expect.poll(() => seen.output, { timeout: 10_000 }).toContain(ready);
    expect(seen.ended).toBe(false);
    const exited = once(parent, "exit");
    parent.kill("SIGKILL");
    await exited;
    await expect.poll(() => seen.ended, { timeout: 10_000 }).toBe(true);
  } finally {
    const pid = Number(/PID:(\d+)/.exec(seen.output)?.[1]);
    if (!seen.ended && pid > 0) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    await waitForExit(parent, { signal: "SIGKILL" });
  }
});
