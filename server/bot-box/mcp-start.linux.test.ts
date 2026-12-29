// The real box, where it can run (Linux with an unprivileged bubblewrap): a configured server whose long inline program
// is started from a file. Elsewhere the suite says so and skips.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { INLINE_ARGS_MAX, directStart } from "../mcp-inline-start.ts";
import { BotBox } from "./box.ts";
import { detectBox } from "./detect.ts";

const ENV = { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`, OMB_BOT_BOX: "1" };
const detection = detectBox({ env: ENV });

const PROGRAM = `
const fs = require("node:fs"), os = require("node:os");
const read = (path) => { try { return fs.readFileSync(path, "utf8"); } catch (error) { return error.code; } };
const lines = fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name)).map((pid) => read("/proc/" + pid + "/cmdline").length);
console.log(JSON.stringify({ args: process.argv.length, own: read(process.argv[2]), other: read(process.argv[2].replace("bot-1", "bot-2")), longest: Math.max(...lines), tmp: os.tmpdir(),
  left: fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("omb-mcp-start-")).flatMap((name) => fs.readdirSync(os.tmpdir() + "/" + name)) }));
`;

describe.skipIf(detection.box !== "bwrap")(`a long inline program in the box (${detection.box === "bwrap" ? "bubblewrap works here" : `skipped: ${detection.reason}`})`, () => {
  const root = mkdtempSync(join(tmpdir(), "omb-start-real-"));
  const home = join(root, "home"), dataDir = join(home, ".openmausbot");
  const own = join(dataDir, "workspaces", "bot-1", "notes.txt"), other = join(dataDir, "workspaces", "bot-2", "notes.txt");
  const box = new BotBox();
  beforeAll(async () => {
    for (const file of [own, other]) { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, "a bot's notes"); }
    expect((await box.start({ dataDir, home, port: 1, env: ENV, denyEnv: new Set(), log: () => {} })).box).toBe("bwrap");
  });
  afterAll(async () => { await box.stop(); rmSync(root, { recursive: true, force: true }); });

  it("runs from a file in the box's own /tmp, with the paths among its arguments shown as before", async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("omb-mcp-start-"));
    const server = { command: process.execPath, args: ["-e", PROGRAM, "/", own, `/${"x".repeat(INLINE_ARGS_MAX)}`], env: {} };
    const start = directStart(server);
    expect(start).not.toBe(server);
    const wrapped = box.wrap({ command: start.command, args: start.args, env: { ...ENV, HOME: home, ...start.env }, configured: true, configuredArgs: server.args })!;
    const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(wrapped.command, wrapped.args, { env: wrapped.env, stdio: ["ignore", "pipe", "pipe", ...wrapped.extraFds] });
      for (const fd of wrapped.extraFds) try { closeSync(fd); } catch {}
      let text = "";
      child.stdout?.on("data", (chunk) => { text += chunk; });
      child.stderr?.on("data", (chunk) => { text += chunk; });
      child.once("close", (ended) => { wrapped.release(); resolve({ code: ended, out: text }); });
    });
    expect(code, out).toBe(0);
    const seen = JSON.parse(out);
    expect(seen).toMatchObject({ args: 4, own: "a bot's notes", left: [] });
    expect(seen.other).not.toBe("a bot's notes");
    expect(seen.longest).toBeLessThan(INLINE_ARGS_MAX);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("omb-mcp-start-"))).toEqual(before);
  }, 60_000);
});
