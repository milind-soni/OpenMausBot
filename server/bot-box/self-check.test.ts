import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BotBox, type WrappedSpawn } from "./box.ts";
import { isElectronRuntime, probeNodeEnv, runBoxSelfCheck } from "./self-check.ts";

function stubElectronVersion(version: string | undefined, run: () => void | Promise<void>): void | Promise<void> {
  const prev = (process.versions as Record<string, string | undefined>).electron;
  const restore = () => {
    if (prev === undefined) delete (process.versions as Record<string, string | undefined>).electron;
    else Object.defineProperty(process.versions, "electron", { value: prev, configurable: true });
  };
  if (version === undefined) delete (process.versions as Record<string, string | undefined>).electron;
  else Object.defineProperty(process.versions, "electron", { value: version, configurable: true });
  try {
    const res = run();
    if (res && typeof (res as Promise<void>).finally === "function") return (res as Promise<void>).finally(restore);
    restore();
  } catch (error) {
    restore();
    throw error;
  }
}

describe("self-check Electron RunAsNode detection", () => {
  it("enables ELECTRON_RUN_AS_NODE only when running under Electron", () => {
    expect(isElectronRuntime({ node: "26.0.0" })).toBe(false);
    expect(probeNodeEnv({ node: "26.0.0" })).toEqual({});
    expect(isElectronRuntime({ node: "26.0.0", electron: "43.8.13" })).toBe(true);
    expect(probeNodeEnv({ node: "26.0.0", electron: "43.8.13" })).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
  });
});

describe("BotBox required fail-closed self-check policy", () => {
  const fakeRunnerBox = async (required = true) => {
    const box = new BotBox();
    await box.start({ dataDir: "/tmp/omb-test-data", home: "/tmp/omb-test-home", port: 8799, env: required ? { OMB_BOT_BOX: "required" } : {}, denyEnv: new Set(), detect: () => ({ box: "off", reason: "not-linux", tools: null }) });
    const internal = box as unknown as { runner: { wrap: () => WrappedSpawn } | null };
    internal.runner = { wrap: () => ({ command: "/usr/bin/bwrap", args: [], env: {}, plan: { net: "isolated", botId: "b1", mounts: [], writable: [], readable: [], extraFds: [] } as never, token: null, release: () => {}, unbrokered: [], extraFds: [] }) };
    return box;
  };

  it("refuses spawns when the probe fails to answer or fails a mandatory check", async () => {
    const noAnswer = await fakeRunnerBox(true);
    noAnswer.noteChecks({ passed: 0, total: 0, failed: [], at: Date.now(), error: "probe exited without output" }, () => {});
    expect(noAnswer.sandboxStatus()).toMatchObject({ state: "refusing", reason: "self-check-failed", required: true });
    expect(() => noAnswer.wrap({ command: "claude", args: [], env: {} })).toThrow(/self-check failed/);

    const failedCheck = await fakeRunnerBox(true);
    failedCheck.noteChecks({ passed: 31, total: 32, failed: ["secret-not-in-env"], at: Date.now() }, () => {});
    expect(failedCheck.sandboxStatus()).toMatchObject({ state: "refusing", reason: "self-check-failed", required: true });
    expect(() => failedCheck.wrap({ command: "claude", args: [], env: {} })).toThrow(/self-check failed/);
  });

  it("keeps the sandbox available when only warn-only checks fail", async () => {
    const warned = await fakeRunnerBox(true);
    warned.noteChecks({ passed: 32, total: 33, failed: ["nested-userns-blocked"], at: Date.now() }, () => {});
    expect(warned.sandboxStatus()).toMatchObject({ state: "on", reason: null, required: true, checks: { passed: 32, total: 33, failed: ["nested-userns-blocked"], warned: ["nested-userns-blocked"] } });
    expect(warned.wrap({ command: "claude", args: [], env: {} })).not.toBeNull();
  });
});

describe("runBoxSelfCheck subprocess environment on Linux", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it.skipIf(process.platform === "win32")("passes ELECTRON_RUN_AS_NODE=1 to the probe under Electron (both socat and Node bridge) while preserving fail-closed behavior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-selfcheck-electron-"));
    dirs.push(dir);
    const root = join(dir, "work");
    const modeFile = join(dir, "probe-mode.txt");
    const requireFile = join(dir, "require-run-as-node.txt");
    const fakeBwrap = join(dir, "fake-bwrap.sh");
    const fakeProbe = join(dir, "fake-probe.mjs");
    mkdirSync(root, { recursive: true });
    writeFileSync(modeFile, "pass");
    writeFileSync(requireFile, "1");

    writeFileSync(fakeProbe, [
      "import { readFileSync } from 'node:fs';",
      `const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();`,
      "if (mode === 'badjson') { process.exit(1); }",
      "if (mode === 'fail') { console.log(JSON.stringify({ results: [{ id: 'secret-not-in-env', ok: false, detail: 'leaked' }] })); process.exit(0); }",
      "console.log(JSON.stringify({ results: [{ id: 'engine-runs', ok: true, detail: 'ok' }] }));",
    ].join("\n"));

    // Fake bwrap reads fixture control files (because wrapped.env filters unlisted env vars) and asserts Electron RunAsNode contract.
    writeFileSync(fakeBwrap, [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, "bwrap-argv.txt"))}`,
      `printf '%s\\n' "\${ELECTRON_RUN_AS_NODE:-<unset>}" >> ${JSON.stringify(join(dir, "bwrap-env.txt"))}`,
      `req=$(cat ${JSON.stringify(requireFile)})`,
      'if [ "$req" = "1" ] && [ "$ELECTRON_RUN_AS_NODE" != "1" ]; then',
      "  exit 1",
      "fi",
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeProbe)}`,
    ].join("\n"));
    chmodSync(fakeBwrap, 0o755);

    await stubElectronVersion("43.8.13", async () => {
      const withSocat = await runBoxSelfCheck({
        bwrap: fakeBwrap,
        bridge: { socat: "/usr/bin/socat", bridgeScript: "/app/box-bridge.js", node: process.execPath },
        probeScript: fakeProbe,
        root,
        denyEnv: new Set(),
        publicTarget: null,
        broker: false,
        codeRoots: [dir],
      });
      expect(withSocat.error).toBeUndefined();
      expect(withSocat.passed).toBe(1);

      const withNodeBridge = await runBoxSelfCheck({
        bwrap: fakeBwrap,
        bridge: { socat: null, bridgeScript: "/app/box-bridge.js", node: process.execPath },
        probeScript: fakeProbe,
        root,
        denyEnv: new Set(),
        publicTarget: null,
        broker: false,
        codeRoots: [dir],
      });
      expect(withNodeBridge.error).toBeUndefined();
      expect(withNodeBridge.passed).toBe(1);

      const argvLines = readFileSync(join(dir, "bwrap-argv.txt"), "utf8").trim().split("\n");
      expect(argvLines[1]).not.toContain("--clear-run-as-node");

      writeFileSync(modeFile, "fail");
      const mandatoryFail = await runBoxSelfCheck({
        bwrap: fakeBwrap,
        bridge: { socat: "/usr/bin/socat", bridgeScript: "/app/box-bridge.js", node: process.execPath },
        probeScript: fakeProbe,
        root,
        denyEnv: new Set(),
        publicTarget: null,
        broker: false,
        codeRoots: [dir],
      });
      expect(mandatoryFail.failed).toEqual(["secret-not-in-env"]);
      expect(mandatoryFail.passed).toBe(0);

      writeFileSync(modeFile, "badjson");
      const badJson = await runBoxSelfCheck({
        bwrap: fakeBwrap,
        bridge: { socat: "/usr/bin/socat", bridgeScript: "/app/box-bridge.js", node: process.execPath },
        probeScript: fakeProbe,
        root,
        denyEnv: new Set(),
        publicTarget: null,
        broker: false,
        codeRoots: [dir],
      });
      expect(badJson.passed).toBe(0);
      expect(badJson.total).toBe(0);
      expect(badJson.error).toBeTruthy();
    });

    writeFileSync(modeFile, "pass");
    await stubElectronVersion(undefined, async () => {
      const missingFlagRejected = await runBoxSelfCheck({
        bwrap: fakeBwrap,
        bridge: { socat: "/usr/bin/socat", bridgeScript: "/app/box-bridge.js", node: process.execPath },
        probeScript: fakeProbe,
        root,
        denyEnv: new Set(),
        publicTarget: null,
        broker: false,
        codeRoots: [dir],
      });
      expect(missingFlagRejected.passed).toBe(0);
      expect(missingFlagRejected.total).toBe(0);
      expect(missingFlagRejected.error).toBeTruthy();

      writeFileSync(requireFile, "0");
      const plainNode = await runBoxSelfCheck({
        bwrap: fakeBwrap,
        bridge: { socat: "/usr/bin/socat", bridgeScript: "/app/box-bridge.js", node: process.execPath },
        probeScript: fakeProbe,
        root,
        denyEnv: new Set(),
        publicTarget: null,
        broker: false,
        codeRoots: [dir],
      });
      expect(plainNode.error).toBeUndefined();
      expect(plainNode.passed).toBe(1);
      const envLines = readFileSync(join(dir, "bwrap-env.txt"), "utf8").trim().split("\n");
      expect(envLines.at(-1)).toBe("<unset>");
    });
  });
});
