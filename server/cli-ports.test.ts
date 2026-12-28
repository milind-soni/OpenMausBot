import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DESKTOP_PORTS } from "../electron/desktop-ports.mjs";
import { atRunningServer, onFreePort } from "./cli-ports.ts";
import { parseArgs } from "./cli.ts";
import { DISCOVERY_PORTS, listenUrlPath } from "./listen-url.ts";
import { freePortBlock } from "./testing/ports.ts";

const nobody = async () => false;
const held: Server[] = [];
const folders: string[] = [];

async function hold(port: number): Promise<void> {
  const server = createServer();
  held.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
}

function folderServedAt(port: number, pid = process.pid): string {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-cli-ports-"));
  folders.push(dataDir);
  writeFileSync(listenUrlPath(dataDir), JSON.stringify({ url: `http://127.0.0.1:${port}`, pid }));
  return dataDir;
}

afterEach(async () => {
  for (const server of held.splice(0)) await new Promise((closed) => server.close(closed));
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("the port a start from a terminal uses", () => {
  it("moves past a program on the usual port, and past a free port whose webhook port is taken", async () => {
    const base = await freePortBlock([0, 1, 2, 3, 4, 5]);
    await hold(base);
    await hold(base + 3);
    const log = vi.fn();
    const started = await onFreePort({ port: base, label: "desk" }, { atTerminal: true, ports: [base, base + 2, base + 4], answers: nobody, log });
    expect(started).toEqual({ port: base + 4, label: "desk" });
    expect(log.mock.calls).toEqual([[`Another program uses port ${base}, so MausBot starts on ${base + 4}.`]]);
  });

  it("stays where it was asked to", async () => {
    const base = await freePortBlock([0, 1, 2, 3]);
    const rest = { atTerminal: true, ports: [base, base + 2], answers: nobody, log: vi.fn() };
    const usual = { port: base }, chosen = { port: base, portChosen: true };
    expect(await onFreePort(usual, rest)).toBe(usual);
    await hold(base);
    expect(await onFreePort(chosen, rest)).toBe(chosen);
    expect(await onFreePort(usual, { ...rest, atTerminal: false })).toBe(usual);
    expect(await onFreePort(usual, { ...rest, answers: async (port) => port === base })).toBe(usual);
    await hold(base + 2);
    expect(await onFreePort(usual, rest)).toBe(usual);
    expect(rest.log).not.toHaveBeenCalled();
  });

  it("counts as chosen when --port, OMB_PORT or OMB_WEBHOOK_PORT names it", () => {
    expect(parseArgs(["serve"], {})).not.toHaveProperty("portChosen");
    expect(parseArgs(["serve", "--port", "8799"], {})).toMatchObject({ port: 8799, portChosen: true });
    expect(parseArgs([], { OMB_PORT: "9001" })).toMatchObject({ port: 9001, portChosen: true });
    expect(parseArgs(["serve"], { OMB_WEBHOOK_PORT: "9002" })).toMatchObject({ port: 8799, portChosen: true });
  });
});

describe("the port the other commands talk to", () => {
  it("is looked for on the desktop app's ports", () => {
    expect(DISCOVERY_PORTS).toEqual(DESKTOP_PORTS);
  });

  it("is the one this folder's server answers on", async () => {
    const answers = vi.fn(async (port: number) => port === 18_799);
    const options = { port: 8799, dataDir: folderServedAt(18_799) };
    expect(await atRunningServer(options, answers)).toEqual({ ...options, port: 18_799 });
  });

  it("is the usual or named one otherwise", async () => {
    const named = { port: 9001, portChosen: true, dataDir: folderServedAt(18_799) };
    expect(await atRunningServer(named, async () => true)).toBe(named);
    const silent = { port: 8799, dataDir: folderServedAt(18_799) };
    expect(await atRunningServer(silent, nobody)).toBe(silent);
    const ended = { port: 8799, dataDir: folderServedAt(18_799, 2 ** 30) };
    expect(await atRunningServer(ended, async () => true)).toBe(ended);
    const none = { port: 8799, dataDir: tmpdir() };
    expect(await atRunningServer(none, async () => true)).toBe(none);
  });
});
