import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { processBudget } from "../process-room.ts";
import { spawnCli } from "../procs.ts";
import { StdioServerStops, type StdioServerCommand } from "./mcp-stdio-stop.ts";

const DEAF = `process.on("SIGTERM", () => note("signal")); process.stdin.on("end", () => { note("end of input"); process.exit(0); });`;
const saves = (ms: number) => `process.on("SIGTERM", () => setTimeout(() => { note("saved"); process.exit(0); }, ${ms}));
  process.stdin.on("end", () => { note("end of input"); process.exit(0); });`;

function alive(pid: number): boolean {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return state !== "" && !state.startsWith("Z");
}

describe.skipIf(process.platform === "win32")("stopping a stdio tool server", () => {
  let directory: string;
  let forced: ReturnType<typeof vi.spyOn>;
  let runs = 0;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "omb-stdio-stop-"));
    forced = vi.spyOn(processBudget, "noteForceKilled");
  });
  afterEach(() => {
    forced.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  });

  const server = (name: string, body: string, env: Record<string, string> = {}): StdioServerCommand => {
    const script = join(directory, `${name}.mjs`);
    writeFileSync(script, `import { writeFileSync } from "node:fs"; import { spawn } from "node:child_process";
      const note = (line) => writeFileSync(process.env.OUT, line + "\\n", { flag: "a" });
      ${body}
      process.stdin.resume(); setInterval(() => {}, 60_000); process.stdout.write("ready");`);
    return { command: process.execPath, args: [script], env };
  };
  const start = async (command: StdioServerCommand) => {
    const out = join(directory, `out-${runs += 1}`);
    const child = spawnCli(command.command, command.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...command.env, OUT: out } });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    return { child, did: () => existsSync(out) ? readFileSync(out, "utf8").trim().split("\n") : [] };
  };
  /** One run of the server and its stop: what it did on its way out, and whether it had to be killed. */
  const stopOnce = async (stops: StdioServerStops, command: StdioServerCommand) => {
    const { child, did } = await start(command);
    const before = forced.mock.calls.length;
    expect(await stops.stop(child, command)).toBe(true);
    return { did: did(), killed: forced.mock.calls.length > before };
  };

  const waitedOut = { did: ["signal"], killed: true };
  const endOfInput = { did: ["signal", "end of input"], killed: false };

  it("closes the input of a server that sat out two stops in a row, and of no other", async () => {
    const stops = new StdioServerStops(300);
    const deaf = server("deaf", DEAF);
    expect(await stopOnce(stops, deaf)).toEqual(waitedOut);
    expect(await stopOnce(stops, deaf)).toEqual(waitedOut);
    expect(await stopOnce(stops, deaf)).toEqual(endOfInput);
    expect(await stopOnce(stops, deaf)).toEqual(endOfInput);
    expect(await stopOnce(stops, { ...deaf, env: { CHANGED: "1" } })).toEqual(waitedOut);
  });

  it("counts stops that ran side by side once", async () => {
    const stops = new StdioServerStops(300);
    const deaf = server("deaf", DEAF);
    expect(await Promise.all([stopOnce(stops, deaf), stopOnce(stops, deaf)])).toEqual([waitedOut, waitedOut]);
    expect(await stopOnce(stops, deaf)).toEqual(waitedOut);
    expect(await stopOnce(stops, deaf)).toEqual(endOfInput);
  });

  it("starts over when a server leaves on the signal", async () => {
    const stops = new StdioServerStops(1_500, 1_000);
    const sometimes = server("sometimes", DEAF);
    const obeys = () => server("sometimes", saves(0));
    expect(await stopOnce(stops, sometimes)).toEqual(waitedOut);
    expect(await stopOnce(stops, obeys())).toEqual({ did: ["saved"], killed: false });
    server("sometimes", DEAF);
    expect(await stopOnce(stops, sometimes)).toEqual(waitedOut);
    expect(await stopOnce(stops, sometimes)).toEqual(waitedOut);
    expect(await stopOnce(stops, obeys()), "a remembered one that leaves before its input is closed").toEqual({ did: ["saved"], killed: false });
    server("sometimes", DEAF);
    expect(await stopOnce(stops, sometimes)).toEqual(waitedOut);
  });

  it("starts over when a server leaves on the signal while another stop of it still waits", async () => {
    const stops = new StdioServerStops(1_500);
    const deaf = server("either", DEAF);
    expect(await stopOnce(stops, deaf)).toEqual(waitedOut);
    const waiting = await start(deaf);
    const waited = stops.stop(waiting.child, deaf);
    expect(await stopOnce(stops, server("either", saves(0)))).toEqual({ did: ["saved"], killed: false });
    expect(await waited).toBe(true);
    expect(waiting.did()).toEqual(["signal"]);
    server("either", DEAF);
    expect(await stopOnce(stops, deaf)).toEqual(waitedOut);
    expect(await stopOnce(stops, deaf)).toEqual(waitedOut);
    expect(await stopOnce(stops, deaf)).toEqual(endOfInput);
  });

  it("keeps a save of 1.5 s on the signal at every stop, of a server that also exits at end of input", async () => {
    const stops = new StdioServerStops();
    const slow = server("slow", saves(1_500));
    for (let stop = 1; stop <= 4; stop += 1) expect(await stopOnce(stops, slow), `stop ${stop}`).toEqual({ did: ["saved"], killed: false });
  });

  it("keeps the saves of a server that once took longer than the whole grace", async () => {
    const stops = new StdioServerStops(1_500);
    for (const [ms, kept] of [[300, true], [10_000, false], [300, true], [10_000, false], [300, true], [300, true]] as const) {
      expect(await stopOnce(stops, server("busy", saves(ms)))).toEqual({ did: kept ? ["saved"] : [], killed: !kept });
    }
  });

  it("ends a helper in its own group that a remembered server started after the signal", async () => {
    const stops = new StdioServerStops(300);
    const pid = join(directory, "helper");
    const withHelper = server("helper", `process.on("SIGTERM", () => {
        const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { detached: true, stdio: "ignore" });
        writeFileSync(${JSON.stringify(pid)}, String(helper.pid));
        note("signal");
      }); process.stdin.on("end", () => { note("end of input"); process.exit(0); });`);
    await stopOnce(stops, withHelper);
    await stopOnce(stops, withHelper);
    expect((await stopOnce(stops, withHelper)).did).toEqual(["signal", "end of input"]);
    expect(alive(Number(readFileSync(pid, "utf8")))).toBe(false);
  });
});
