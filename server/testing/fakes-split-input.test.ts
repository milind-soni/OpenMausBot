import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./cleanup.ts";

const rpc = (id: string) => ({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: 1 } });
const control = (id: string) => ({ type: "control_request", request_id: id, request: { subtype: "get_usage" } });

it.each([
  ["fake-codex-app-server.ts", ["app-server"], rpc],
  ["fake-acp-cli.ts", [], rpc],
  ["fake-claude-cli.ts", ["--output-format", "stream-json", "--input-format", "stream-json"], control],
])("%s reads a character that arrives in two parts", async (file, args, request) => {
  const home = mkdtempSync(join(tmpdir(), "omb-split-input-"));
  const child = spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], {
    cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.resume();
  try {
    const whole = `${JSON.stringify(request("first"))}\n`;
    const split = Buffer.from(`${JSON.stringify(request("あ"))}\n`);
    const middle = split.indexOf(Buffer.from("あ")) + 1;
    child.stdin.write(Buffer.concat([Buffer.from(whole), split.subarray(0, middle)]));
    // Its answer to the first request shows that it read the first part by itself.
    await expect.poll(() => output, { timeout: 10_000 }).toContain('"first"');
    child.stdin.write(split.subarray(middle));
    await expect.poll(() => output, { timeout: 10_000 }).toMatch(/"(あ|\uFFFD+)"/);
    expect(output).toContain('"あ"');
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  }
});
