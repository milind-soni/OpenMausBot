import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const line = (version: string) => `MausBot needs Node.js 24 or newer, but this computer has Node.js ${version}. Install the new version from https://nodejs.org, then run the same command again.\n`;

/** The command on a Node.js that calls itself `version`, and that has no node:sqlite when `sqlite` is false. */
function openmausbot(args: string[], { version = process.versions.node, sqlite = true, input = "" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "omb-old-node-"));
  onTestFinished(() => removeTempDir(home));
  const older = `Object.defineProperty(process, "versions", { value: { ...process.versions, node: ${JSON.stringify(version)} } })`;
  const { status, stdout, stderr } = spawnSync(process.execPath, [
    "--experimental-strip-types", "--no-warnings", ...(sqlite ? [] : ["--no-experimental-sqlite"]), "--import", `data:text/javascript,${encodeURIComponent(older)}`,
    join(ROOT, "server", "openmausbot.ts"), ...args,
  ], { encoding: "utf8", input, timeout: 30_000, env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"), OPENMAUSBOT_URL: "http://127.0.0.1:1" } });
  return { status, stdout, stderr, home };
}

const NODE_22 = { version: "22.23.2" };
const NODE_20 = { version: "20.20.2", sqlite: false };

describe("on a Node.js older than the declared one", () => {
  it.each([NODE_22, NODE_20])("mcp answers an AI app, with only the protocol on stdout: %o", (node) => {
    const { status, stdout } = openmausbot(["mcp"], { ...node, input: `${JSON.stringify(INITIALIZE)}\n` });
    expect(stdout.trimEnd().split("\n").map((text) => JSON.parse(text))).toMatchObject([{ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "openmausbot-mcp" } } }]);
    expect(status).toBe(0);
  });

  it.each([["--version"], ["--help"], ["serve", "--help"], ["bots", "--help"], ["completion", "bash"]])("a command that loads there runs: %s %s", (...args) => {
    expect(openmausbot(args, NODE_22)).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([["serve", "--no-pair"], ["start"], []])("what starts the server says which Node.js it needs: %s %s", (...args) => {
    expect(openmausbot(args, NODE_22)).toMatchObject({ status: 1, stdout: "", stderr: line("22.23.2") });
  });

  it.skipIf(process.platform === "win32")("service install says it too and writes no service, while service uninstall still answers", () => {
    const install = openmausbot(["service", "install"], NODE_22);
    expect(install).toMatchObject({ status: 1, stdout: "", stderr: line("22.23.2") });
    expect(existsSync(join(install.home, "data"))).toBe(false);
    expect(openmausbot(["service", "uninstall"], NODE_22)).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([["--version"], ["pair"], ["serve"]])("a command that cannot load there says which Node.js it needs: %s", (...args) => {
    expect(openmausbot(args, NODE_20)).toMatchObject({ status: 1, stdout: "", stderr: line("20.20.2") });
  });

  it("doctor --data, which loads its part later, says it as its own error", () => {
    expect(openmausbot(["doctor", "--data"], NODE_20)).toMatchObject({ status: 1, stdout: "", stderr: `error: ${line("20.20.2")}` });
  });
});

it("a missing module on the declared Node.js is reported as it is", () => {
  expect(openmausbot(["--version"], { sqlite: false })).toMatchObject({ status: 1, stderr: "No such built-in module: node:sqlite\n" });
});
