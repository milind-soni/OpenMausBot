import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const bridgeModule = fileURLToPath(new URL("./box-bridge.ts", import.meta.url));

// Runs the bridge in its own Node process with socket stdio, the way a box starts it. Once the engine is running, the
// bridge writes a line to its own stderr and stdout; the engine waits for "go" on stdin, then reports its
// stdout/stderr flags.
function engineFdFlags(): Promise<number[]> {
  const engine = "read go; grep -h flags /proc/self/fdinfo/1 /proc/self/fdinfo/2";
  const script = `const { runBridged } = await import(${JSON.stringify(bridgeModule)});
const done = runBridged(["--", "sh", "-c", ${JSON.stringify(engine)}]);
setImmediate(() => { process.stderr.write("bridge\\n"); process.stdout.write("ready\\n"); });
process.exitCode = await done;`;
  return new Promise((resolve, reject) => {
    const bridge = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    bridge.stdout.on("data", (chunk: Buffer) => {
      const before = out;
      out += chunk.toString();
      if (!before.includes("ready\n") && out.includes("ready\n")) bridge.stdin.end("go\n");
    });
    bridge.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    const timer = setTimeout(() => { bridge.kill("SIGKILL"); reject(new Error(`bridge did not finish in 10 s: ${out}${err}`)); }, 10_000);
    bridge.once("error", reject);
    bridge.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`bridge exited ${code}: ${err}`));
      resolve(out.split("\n").filter((line) => line.startsWith("flags:")).map((line) => Number.parseInt(line.split(/\s+/)[1]!, 8)));
    });
  });
}

describe.skipIf(process.platform !== "linux")("box-bridge engine stdio", () => {
  it("keeps the engine's stdout and stderr blocking when the bridge itself writes to its own", async () => {
    const flags = await engineFdFlags();
    expect(flags).toHaveLength(2);
    for (const value of flags) expect(value & 0o4000).toBe(0);
  });
});
