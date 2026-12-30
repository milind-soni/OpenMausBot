import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { readBody, json } from "./harness/http.ts";
import { takesAsked } from "./host/computer-call-gate.ts";
import { createComputerJournalRoutes } from "./routes/computer-journal.ts";
import { createBurgerDesk } from "./skill-burger/desk.ts";
import { CONTAINER, CUA_DRIVER_VERSION, CUA_EXECUTABLE, CUA_SOCKET } from "./container-computer.ts";
import { omittedFromErrorNote } from "./mcp-error-result.ts";

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

// The fake Docker executable below is a POSIX shell script. The production
// bridge remains portable; only this byte-for-byte process fixture is gated.
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("Local VM Cua MCP bridge", () => {
  it.each(["ready", "version", "schema", "takeover"])("validates the live driver before acting (%s)", async (mode) => {
    const bin = await mkdtemp(join(tmpdir(), "openmausbot-verify-"));
    temporary.push(bin);
    const marker = join(bin, "acted");
    await writeFile(join(bin, "docker"), `#!/usr/bin/env node
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.env.MANIFEST, "utf8"));
if (process.env.MODE === "version") data.initialize.serverInfo.version = "wrong";
if (process.env.MODE === "schema") data.list.tools[0].inputSchema = {};
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "tools/call") fs.appendFileSync(process.env.MARKER, "call");
  if (id != null) console.log(JSON.stringify({ jsonrpc: "2.0", id,
    result: method === "initialize" ? data.initialize : method === "tools/list" ? data.list : { content: [] } }));
});\n`, { mode: 0o700 });
    let checks = 0;
    const control = createServer((_req, res) => {
      checks++;
      res.end(JSON.stringify({ held: false, helpOpen: false, takeSequence: mode === "takeover" ? checks : 0 }));
    });
    try {
      await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
      const address = control.address();
      if (!address || typeof address === "string") throw new Error("No control endpoint");
      const child = spawn(process.execPath, [
        fileURLToPath(new URL("./container-mcp.ts", import.meta.url)), "docker", CONTAINER, CUA_SOCKET,
      ], { env: { ...process.env, OMB_EXTRA_PATH: bin, MODE: mode, MARKER: marker, OMB_VM_DISCOVERY: CUA_DRIVER_VERSION,
        MANIFEST: fileURLToPath(new URL("./local-vm-discovery.json", import.meta.url)),
        OMB_CONTROL_URL: "http://127.0.0.1:" + address.port, OMB_CONTROL_TOKEN: "fixture" } });
      const lines: string[] = [];
      child.stdout.on("data", (chunk) => lines.push(String(chunk)));
      const closed = new Promise((resolve, reject) => {
        child.once("close", resolve);
        child.once("error", reject);
      });
      child.stdout.on("data", () => { if (lines.join("").includes('"id":3')) child.stdin.end(); });
      child.stdin.write([
        { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
        { method: "notifications/initialized" },
        { id: 2, method: "tools/list" },
        { id: 3, method: "tools/call", params: { name: "list_windows", arguments: {} } },
      ].map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n") + "\n");
      expect(await closed).toBe(0);
      expect(existsSync(marker)).toBe(mode === "ready");
      const response = JSON.parse(lines.join("").trim().split("\n").at(-1)!);
      expect(response.id).toBe(3);
      expect(Boolean(response.result.isError)).toBe(mode !== "ready");
      expect(checks).toBe(mode === "version" || mode === "schema" ? 1 : 2);
    } finally {
      control.close();
    }
  });
  it("records each call once, in its own turn, when one hangs into the next turn, and none that was stopped", async () => {
    const bin = await mkdtemp(join(tmpdir(), "openmausbot-turns-"));
    temporary.push(bin);
    await writeFile(join(bin, "docker"), `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, params } = JSON.parse(line);
  if (id != null && params?.name !== "hang") console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }));
});
`, { mode: 0o700 });
    const desk = createBurgerDesk({ enabled: () => true });
    let checked = 0;
    let stopped = false;
    let turn = { botId: "b", threadId: "t", generation: "g1", kind: "computer", turnStartedAt: Date.now() };
    const begin = async (generation: string) => {
      turn = { ...turn, generation, turnStartedAt: Date.now() };
      await expect.poll(() => Date.now()).toBeGreaterThan(turn.turnStartedAt);
    };
    const app = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const capability = turn;
      if (req.method === "POST") {
        const route = createComputerJournalRoutes({ capability, desk, enabled: () => false, record: () => {}, readBody: () => readBody(req) });
        void route({ req, res, url, path: url.pathname, method: "POST", json } as never);
        return;
      }
      if (url.searchParams.has("running")) return json(res, 200, { standing: stopped ? "ended" : "on" });
      checked++;
      if (takesAsked(url.searchParams)[0] === undefined) desk.gateChecked(capability);
      json(res, 200, { held: false, helpOpen: false, takeSequence: 0, turn: capability.turnStartedAt });
    });
    await new Promise<void>((settle) => app.listen(0, "127.0.0.1", settle));
    const { port } = app.address() as { port: number };
    const child = spawn(process.execPath, [fileURLToPath(new URL("./container-mcp.ts", import.meta.url)), "docker", CONTAINER, CUA_SOCKET], {
      env: { ...process.env, OMB_EXTRA_PATH: bin, OMB_COMPUTER_JOURNAL: "desk", OMB_CONTROL_URL: `http://127.0.0.1:${port}/control`, OMB_CONTROL_TOKEN: "fixture" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    try {
      const answered = new Set<number>();
      createInterface({ input: child.stdout }).on("line", (line) => answered.add(JSON.parse(line).id));
      const act = (id: number, name: string) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }) + "\n");
      const finished = () => {
        desk.settled("t", "ask", new Set([turn.generation]));
        const kept = desk.snapshot("t")!;
        return { complete: kept.complete, calls: kept.calls.map((call) => call.tool) };
      };
      act(1, "look");
      await expect.poll(() => answered.has(1), { timeout: 15_000 }).toBe(true);
      act(2, "hang");
      await expect.poll(() => checked).toBe(2);
      expect(finished()).toEqual({ complete: false, calls: ["look"] });

      await begin("g2");
      act(3, "press");
      act(4, "look");
      await expect.poll(() => [2, 3, 4].every((id) => answered.has(id)), { timeout: 15_000 }).toBe(true);
      expect(finished()).toEqual({ complete: true, calls: ["press", "look"] });

      await begin("g3");
      act(5, "press");
      await expect.poll(() => answered.has(5), { timeout: 15_000 }).toBe(true);
      expect(finished()).toEqual({ complete: true, calls: ["press"] });

      await begin("g4");
      act(6, "look");
      await expect.poll(() => answered.has(6), { timeout: 15_000 }).toBe(true);
      stopped = true;
      act(7, "hang");
      await expect.poll(() => answered.has(7), { timeout: 15_000 }).toBe(true);
      expect(finished()).toEqual({ complete: false, calls: ["look"] });
    } finally {
      child.kill();
      app.close();
    }
  });
  it("lists the pinned driver without spawning the stopped runtime", async () => {
    const bin = await mkdtemp(join(tmpdir(), "openmausbot-cold-"));
    temporary.push(bin);
    const marker = join(bin, "started");
    await writeFile(join(bin, "docker"), '#!/bin/sh\ntouch "$MARKER"\nexit 1\n', { mode: 0o700 });
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./container-mcp.ts", import.meta.url)), "docker", CONTAINER, CUA_SOCKET,
    ], { env: { ...process.env, OMB_EXTRA_PATH: bin, MARKER: marker, OMB_VM_DISCOVERY: CUA_DRIVER_VERSION,
      OMB_CONTROL_URL: "http://127.0.0.1:9", OMB_CONTROL_TOKEN: "fixture" } });
    const lines: string[] = [];
    child.stdout.on("data", (chunk) => lines.push(String(chunk)));
    const closed = new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    child.stdout.on("data", () => { if (lines.join("").includes('"id":3')) child.stdin.end(); });
    child.stdin.write([
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "list_windows", arguments: {} } },
    ].map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n") + "\n");
    expect(await closed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const [init, list, blocked] = lines.join("").trim().split("\n").map((line) => JSON.parse(line));
    expect(init.result.serverInfo.version).toBe(CUA_DRIVER_VERSION);
    expect(list.result.tools.some((tool: {name: string}) => tool.name === "list_windows")).toBe(true);
    expect(blocked.result.isError).toBe(true);
  });

  it("passes MCP bytes unchanged to cua-driver mcp over the container runtime", async () => {
    const bin = await mkdtemp(join(tmpdir(), "openmausbot-container-mcp-"));
    temporary.push(bin);
    const fakeDocker = join(bin, "docker");
    await writeFile(
      fakeDocker,
      "#!/bin/sh\nprintf 'ARGS:%s\\n' \"$*\" >&2\ncat\n",
      { mode: 0o700 },
    );
    await chmod(fakeDocker, 0o700);

    const input = '{"jsonrpc":"2.0","id":1,"result":{"roots":[]}}\n';
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./container-mcp.ts", import.meta.url)), "docker", CONTAINER, CUA_SOCKET],
        {
          env: { ...process.env, OMB_EXTRA_PATH: bin, NODE_NO_WARNINGS: "1" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(input);
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe(input);
    expect(result.stderr).toContain(
      `ARGS:exec -i -u cua -e HOME=/home/cua -e DISPLAY=:1 -e CUA_DRIVER_INSTALL_CHANNEL=python_package ` +
        `-e CUA_DRIVER_RS_TELEMETRY_ENABLED=false -e CUA_DRIVER_RS_UPDATE_CHECK=false ${CONTAINER} ` +
        `${CUA_EXECUTABLE} mcp --socket ${CUA_SOCKET}`,
    );
  });

  it("answers ping locally so the bundled cua-driver is not invoked", async () => {
    const bin = await mkdtemp(join(tmpdir(), "openmausbot-container-mcp-ping-"));
    temporary.push(bin);
    const fakeDocker = join(bin, "docker");
    await writeFile(
      fakeDocker,
      `#!/bin/sh\n` +
        `printf 'ARGS:%s\\n' "$*" >&2\n` +
        `while IFS= read -r line; do\n` +
        `  case "$line" in\n` +
        `    *'"method":"ping"'* ) printf 'PING-RECEIVED:%s\\n' "$line" >&2 ;;\n` +
        `    *'"method":"tools/list"'* ) printf '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\\n' ;;\n` +
        `  esac\n` +
        `done\n`,
      { mode: 0o700 },
    );
    await chmod(fakeDocker, 0o700);

    const input =
      '{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}\n' +
      '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\n';

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./container-mcp.ts", import.meta.url)), "docker", CONTAINER, CUA_SOCKET],
        {
          env: { ...process.env, OMB_EXTRA_PATH: bin, NODE_NO_WARNINGS: "1" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(input);
    });

    expect(result.code, result.stderr).toBe(0);
    const lines = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(lines).toEqual([
      { jsonrpc: "2.0", id: 2, result: {} },
      { jsonrpc: "2.0", id: 1, result: { tools: [] } },
    ]);
    expect(result.stderr).not.toContain("PING-RECEIVED");
    expect(result.stderr).toContain(
      `ARGS:exec -i -u cua -e HOME=/home/cua -e DISPLAY=:1 -e CUA_DRIVER_INSTALL_CHANNEL=python_package ` +
        `-e CUA_DRIVER_RS_TELEMETRY_ENABLED=false -e CUA_DRIVER_RS_UPDATE_CHECK=false ${CONTAINER} ` +
        `${CUA_EXECUTABLE} mcp --socket ${CUA_SOCKET}`,
    );
  });
  it("explains unconfirmed accessibility input without changing other tool results", async () => {
    const bin = await mkdtemp(join(tmpdir(), "openmausbot-container-mcp-input-"));
    temporary.push(bin);
    const receipts = [
      ["Typed 14 character(s) (via targeted AT-SPI).", "unverifiable", "accessibility"],
      ["Set value of element [42] to 'VM funcionando' (path=ax); but the element reads back ''.", "suspected_noop", "accessibility"],
      ["Clicked element [43] (pid 245).", "unverifiable", "accessibility"],
      ["Typed 14 character(s) as real key events (delivery_mode=foreground, focus_after=target); not verified — confirm with a screenshot.", "unverifiable", "global_input"],
    ].map(([text, effect, route], id) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: { effect, route } } }));
    const script = ["#!/bin/sh", ...receipts.map((receipt) => `IFS= read -r line && printf '%s\\n' '${JSON.stringify(receipt).replaceAll("'", "'\\''")}'`), ""].join("\n");
    await writeFile(join(bin, "docker"), script, { mode: 0o700 });
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./container-mcp.ts", import.meta.url)), "docker", CONTAINER, CUA_SOCKET],
      { env: { ...process.env, OMB_EXTRA_PATH: bin, NODE_NO_WARNINGS: "1" }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const calls = ["type_text", "set_value", "click", "type_text"].map((name, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const closed = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
    child.stdout.on("data", () => { if (stdout.trim().split("\n").length === calls.length) child.stdin.end(); });
    child.stdin.write(calls.join("\n") + "\n");
    expect(await closed, stderr).toBe(0);
    const results = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(results).toHaveLength(4);
    for (const [index, receipt] of receipts.slice(0, 2).entries()) {
      expect(results[index]).toEqual({
        ...receipt,
        result: { ...receipt.result, content: [{ type: "text", text: expect.stringMatching(/could not confirm.*type_text.*foreground.*clipboard_write/s) }] },
      });
      expect(results[index].result.content[0].text.startsWith(receipt.result.content[0]!.text), "keeps the driver's own line").toBe(true);
    }
    expect(results.slice(2)).toEqual(receipts.slice(2));
  });

  it("never hands an engine an error result that carries a screenshot", async () => {
    const bin = await mkdtemp(join(tmpdir(), "openmausbot-container-mcp-error-"));
    temporary.push(bin);
    const fakeDocker = join(bin, "docker");
    // cua-driver 0.37.0 answers a refused action with its error text plus a screenshot; success keeps its screenshot.
    await writeFile(
      fakeDocker,
      `#!/bin/sh\n` +
        `while IFS= read -r line; do\n` +
        `  case "$line" in\n` +
        `    *'"id":1'* ) printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"refused"},{"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"}],"isError":true}}' ;;\n` +
        `    *'"id":2'* ) printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"image","data":"iVBORw0KGgo=","mimeType":"image/png"}]}}' ;;\n` +
        `  esac\n` +
        `done\n`,
      { mode: 0o700 },
    );
    await chmod(fakeDocker, 0o700);

    const input =
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"click","arguments":{}}}\n' +
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_desktop_state","arguments":{}}}\n';
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./container-mcp.ts", import.meta.url)), "docker", CONTAINER, CUA_SOCKET],
        {
          env: { ...process.env, OMB_EXTRA_PATH: bin, NODE_NO_WARNINGS: "1" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdout.on("data", () => { if (stdout.trim().split("\n").length === 2) child.stdin.end(); });
      child.stdin.write(input);
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "refused" }, { type: "text", text: omittedFromErrorNote(1) }], isError: true },
      },
      { jsonrpc: "2.0", id: 2, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } },
    ]);
  });
});
