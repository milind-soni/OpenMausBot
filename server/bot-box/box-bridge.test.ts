import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const bridgeModule = fileURLToPath(new URL("./box-bridge.ts", import.meta.url));

// Runs the bridge in its own Node process with socket stdio, the way a box starts it. The bridge touches its own
// stdout and stderr after the engine has started (as any log line does), and the engine then reports its fd flags.
function engineFdFlags(): Promise<string> {
  const engine = "sleep 0.5; grep -h flags /proc/self/fdinfo/1 /proc/self/fdinfo/2";
  const script = `const { runBridged } = await import(${JSON.stringify(bridgeModule)});
setTimeout(() => { process.stdout; process.stderr; }, 100);
process.exitCode = await runBridged(["--", "sh", "-c", ${JSON.stringify(engine)}]);`;
  return new Promise((resolve, reject) => {
    const bridge = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    bridge.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    bridge.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    const timer = setTimeout(() => { bridge.kill("SIGKILL"); reject(new Error("bridge did not finish")); }, 10_000);
    bridge.once("error", reject);
    bridge.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`bridge exited ${code}: ${err}`));
    });
  });
}

describe.skipIf(process.platform !== "linux")("box-bridge engine stdio", () => {
  it("keeps the engine's stdout and stderr blocking when the bridge itself writes to its own", async () => {
    const flags = (await engineFdFlags()).trim().split("\n").map((line) => Number.parseInt(line.split(/\s+/)[1]!, 8));
    expect(flags).toHaveLength(2);
    for (const value of flags) expect(value & 0o4000).toBe(0);
  });
});
