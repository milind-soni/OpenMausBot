import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";

import { QwenAgentDriver } from "./qwen.ts";
import { guardQwenStdio, stdioWriteGuardFile } from "./stdio-write-guard.ts";
import { recordEvents } from "../../testing/events.ts";

// The guard quotes the preload path when it contains a space.
function requireFlag(file: string): string {
  const quoted = /[\s"]/u.test(file);
  return quoted ? '--require "' + file.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"' : '--require ' + file;
}

const QWEN_FATAL = `
process.on("uncaughtException", (error) => {
  process.stderr.write("\\nFatal: uncaught exception (logged to debug file)\\n" + (error.stack || error.message) + "\\n");
  process.exit(1);
});
`;

// Windows stdout assigns its own blocking _write (Node net.js, fd 1) and never
// calls Socket.prototype._write, so the fault has to replace the stream's writer.
const EAGAIN_SCRIPT = `
const stdout = process.stdout;
const orig = stdout._write;
let injected = false;
stdout._write = function (chunk, enc, cb) {
  if (!injected) {
    injected = true;
    const error = Object.assign(new Error("write EAGAIN"), { code: "EAGAIN", errno: -11, syscall: "write" });
    process.nextTick(() => cb(error));
    return;
  }
  return orig.call(this, chunk, enc, cb);
};
${QWEN_FATAL}
process.stdout.write("first\\n", () => {
  setImmediate(() => {
    const ok = process.stdout.write("second\\n");
    process.stderr.write(ok ? "recovered\\n" : "not-writable\\n");
    process.exit(ok ? 0 : 3);
  });
});
`;

const REAL_ERROR_SCRIPT = `
${QWEN_FATAL}
setImmediate(() => { throw new TypeError("nope"); });
`;

function runNode(script: string, nodeOptions: string | undefined, name = "qwen-cli.cjs"): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "omb-stdio-guard-"));
  const file = join(dir, name);
  writeFileSync(file, script);
  const child = spawn(process.execPath, [file], {
    env: { ...process.env, NODE_OPTIONS: nodeOptions ?? "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return once(child, "close").then(([code]) => ({ code, stdout, stderr }));
}

describe("Qwen stdio write guard", () => {
  it("appends --require once and keeps flags already in NODE_OPTIONS", () => {
    const env: Record<string, string | undefined> = { NODE_OPTIONS: "--max-old-space-size=256" };
    guardQwenStdio(env);
    const file = stdioWriteGuardFile();
    expect(env.NODE_OPTIONS).toBe(`--max-old-space-size=256 ${requireFlag(file)}`);
    guardQwenStdio(env);
    expect(env.NODE_OPTIONS).toBe(`--max-old-space-size=256 ${requireFlag(file)}`);
  });

  it("appends to an existing NODE_OPTIONS spelling on Windows", () => {
    const env: Record<string, string | undefined> = { Node_Options: "--max-old-space-size=256" };
    guardQwenStdio(env);
    expect(env.Node_Options).toBe(`--max-old-space-size=256 ${requireFlag(stdioWriteGuardFile())}`);
    expect(env.NODE_OPTIONS).toBeUndefined();
  });

  it("lets a Qwen-like process continue after write EAGAIN, and still exits on a real exception", async () => {
    const crashed = await runNode(EAGAIN_SCRIPT, "");
    expect(crashed.code).toBe(1);
    expect(crashed.stderr).toContain("Fatal: uncaught exception (logged to debug file)");
    expect(crashed.stderr).toContain("write EAGAIN");

    const env: Record<string, string | undefined> = {};
    guardQwenStdio(env);
    const recovered = await runNode(EAGAIN_SCRIPT, env.NODE_OPTIONS);
    expect(recovered.code).toBe(0);
    expect(recovered.stdout).toContain("second");
    expect(recovered.stderr).toContain("recovered");
    expect(recovered.stderr).not.toContain("Fatal:");

    const real = await runNode(REAL_ERROR_SCRIPT, env.NODE_OPTIONS);
    expect(real.code).toBe(1);
    expect(real.stderr).toContain("Fatal:");
    expect(real.stderr).toContain("TypeError: nope");
  });

  it("leaves other Node processes that inherit NODE_OPTIONS from Qwen unchanged", async () => {
    const env: Record<string, string | undefined> = {};
    guardQwenStdio(env);
    const child = await runNode(EAGAIN_SCRIPT, env.NODE_OPTIONS, "build-script.cjs");
    expect(child.code).toBe(1);
    expect(child.stderr).toContain("write EAGAIN");
  });

  it("starts Qwen with the guard required", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-qwen-guard-"));
    const marker = join(home, "node-options.txt");
    const cli = join(home, "qwen");
    writeFileSync(cli, `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.MARKER, process.env.NODE_OPTIONS ?? "");
process.exit(0);
`, { mode: 0o755 });
    chmodSync(cli, 0o755);
    const instance = await QwenAgentDriver.create({
      instanceId: "qwen-stdio",
      displayName: "Qwen",
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, MARKER: marker, NODE_OPTIONS: "--max-old-space-size=256" },
      config: { cli, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "guard", text: "hello", cwd: home });
      await recorder.until((event) => event.type === "turn.completed");
      const options = readFileSync(marker, "utf8");
      expect(options).toContain("--max-old-space-size=256");
      expect(options).toContain(requireFlag(stdioWriteGuardFile()));
    } finally {
      await instance.dispose();
    }
  });
});
