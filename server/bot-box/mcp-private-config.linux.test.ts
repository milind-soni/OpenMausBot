// The real box, where it can run (Linux with an unprivileged bubblewrap): the gate of a tool with very long arguments reads
// its configuration from the server's file. Elsewhere the suite says so and skips.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { gateServer } from "../mcp-gate-config.ts";
import { movePrivateConfigs } from "../mcp-private-config.ts";
import { LONG_ARGS_SIZE, listedTools, longArgsTool } from "../testing/long-args-tool.ts";
import { BotBox } from "./box.ts";
import { detectBox } from "./detect.ts";

const ENV = { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`, OMB_BOT_BOX: "1" };
const detection = detectBox({ env: ENV });

describe.skipIf(detection.box !== "bwrap")(`a tool with very long arguments in the box (${detection.box === "bwrap" ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  const root = mkdtempSync(join(tmpdir(), "omb-private-real-"));
  const home = join(root, "home"), dataDir = join(home, ".openmausbot"), box = new BotBox();
  beforeAll(async () => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    expect((await box.start({ dataDir, home, port: 1, env: ENV, denyEnv: new Set(), log: () => {} })).box).toBe("bwrap");
  });
  afterAll(async () => { await box.stop(); rmSync(root, { recursive: true, force: true }); });

  it("lists its tools behind a tool selection, and its file goes when the box ends", async () => {
    const configEnvName = `OMB_GATE_CONFIG_${"a".repeat(64)}`;
    const mount = gateServer({ name: "long", server: longArgsTool(), threadId: "t", budget: 0, toolScope: { deny: ["mcp:other:write"] }, nodeEnv: { ELECTRON_RUN_AS_NODE: "1" }, configEnvName })!;
    const env = { ...ENV, HOME: home, ...mount.env }, moved = movePrivateConfigs(env);
    expect(moved.files).toHaveLength(1);
    const boxed = (ro: readonly string[]) => {
      const wrapped = box.wrap({ command: mount.command, args: mount.args, env, ro })!;
      const child = moved.heldBy(() => spawn(wrapped.command, wrapped.args, { env: wrapped.env, stdio: ["pipe", "pipe", "pipe", ...wrapped.extraFds] }));
      for (const fd of wrapped.extraFds) try { closeSync(fd); } catch {}
      child.once("exit", () => wrapped.release());
      child.stdin!.on("error", () => {});
      return child;
    };
    // Only what the box is given is there to read.
    await expect(listedTools(boxed([]))).rejects.toThrow("invalid private configuration");
    const child = boxed(moved.files);
    expect(await listedTools(child)).toMatchObject([{ name: "probe", description: `size ${LONG_ARGS_SIZE}` }]);
    child.kill("SIGKILL");
    await vi.waitFor(() => expect(existsSync(moved.files[0]!)).toBe(false));
  }, 60_000);
});
