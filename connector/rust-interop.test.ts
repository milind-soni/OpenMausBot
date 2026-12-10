// End-to-end interop test: runs the compiled Rust `omb-connector` binary against the real Node Team Cloud
// (`NetworkConnectorStore`, `NetworkLinks`, `createNetworkConnectorRoutes`, and `openBoxEgressGate`).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createServer as createTcpServer, connect as connectUnix, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { openBoxEgressGate, type BoxEgressGate } from "../server/bot-box/egress-gate.ts";
import { networkConnectorScript } from "../server/network-connector-script.ts";
import { NetworkConnectorStore, NetworkLinks } from "../server/network-connectors.ts";
import { createNetworkConnectorRoutes } from "../server/routes/network-connectors.ts";
import { createUpgrades } from "../server/routes/upgrades.ts";

const CONNECTOR_DIR = fileURLToPath(new URL(".", import.meta.url));
const BIN_NAME = process.platform === "win32" ? "omb-connector.exe" : "omb-connector";
const RUST_BIN = process.env.CONNECTOR_BIN
  || [join(CONNECTOR_DIR, "rust", "target", "release", BIN_NAME), join(CONNECTOR_DIR, "rust", "target", "debug", BIN_NAME)].find((p) => existsSync(p))
  || "";

const dirs: string[] = [];
const temp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };

let cloud: Server, inside: Server, echo: ReturnType<typeof createTcpServer>, gate: BoxEgressGate;
let store: NetworkConnectorStore, links: NetworkLinks, origin = "", insidePort = 0, echoPort = 0;
let program: ChildProcess | null = null, output = "";

function runRust(args: string[], cwd: string): ChildProcess {
  const child = spawn(RUST_BIN, args, { cwd, env: { PATH: process.env.PATH ?? "" } });
  child.stdout?.on("data", (chunk) => { output += chunk; });
  child.stderr?.on("data", (chunk) => { output += chunk; });
  return child;
}

function viaGate(url: string): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const req = httpRequest({ socketPath: gate.socketPath, path: url, method: "GET", headers: { host: new URL(url).host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", fail);
    req.end();
  });
}

function tunnel(target: string, payload: string): Promise<{ status: string; echoed: string }> {
  return new Promise((done, fail) => {
    const socket = connectUnix(gate.socketPath);
    let seen = "", status = "";
    socket.on("data", (chunk) => {
      seen += chunk.toString("utf8");
      if (!status && seen.includes("\r\n\r\n")) {
        status = seen.split("\r\n")[0]!;
        seen = seen.slice(seen.indexOf("\r\n\r\n") + 4);
        if (!status.includes(" 200 ")) { socket.destroy(); done({ status, echoed: "" }); return; }
        socket.write(payload);
      }
      if (status && seen.length >= payload.length) { socket.destroy(); done({ status, echoed: seen }); }
    });
    socket.on("error", fail);
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  });
}

beforeAll(async () => {
  if (!RUST_BIN) return;
  inside = createHttpServer((req, res) => res.end(`rust-inside: ${req.method} ${req.url}`));
  await new Promise<void>((resolve) => inside.listen(0, "127.0.0.1", resolve));
  insidePort = (inside.address() as AddressInfo).port;
  echo = createTcpServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  echoPort = (echo.address() as AddressInfo).port;

  store = new NetworkConnectorStore(join(temp("omb-rust-conn-cloud-"), "network-connectors.json"));
  links = new NetworkLinks({ connectors: () => store.list(), waitMs: 1_500 });
  const upgrades = createUpgrades();
  const routes = createNetworkConnectorRoutes({
    on: () => true, store, links, upgrades, script: () => networkConnectorScript(), origin: () => origin, power: () => null, actor: () => "owner@acme.test",
  });
  const handle = async (req: Parameters<typeof routes.before>[0]["req"], res: Parameters<typeof routes.before>[0]["res"]) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (!(await routes.before({ req, res, path, method: req.method ?? "GET" }))) res.writeHead(404).end();
  };
  cloud = createHttpServer((req, res) => void handle(req, res));
  upgrades.attach(cloud, handle);
  await new Promise<void>((resolve) => cloud.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;

  gate = await openBoxEgressGate({
    socketPath: process.platform === "win32" ? `\\\\.\\pipe\\omb-rust-gate-${process.pid}-${Date.now()}` : join(temp("omb-rust-gate-"), "egress.sock"),
    resolve: async () => [],
    upstream: (target) => links.route(target),
  });
});

afterAll(async () => {
  program?.kill();
  if (!RUST_BIN) return;
  await gate?.close();
  links?.close();
  await new Promise((resolve) => cloud?.close(resolve));
  await new Promise((resolve) => inside?.close(resolve));
  await new Promise((resolve) => echo?.close(resolve));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

it.skipIf(!RUST_BIN)("Rust omb-connector enrols, tunnels HTTP + CONNECT, enforces local allow narrowing, and stops when removed", async () => {
  const office = temp("omb-rust-office-");
  const configFile = join(office, "network-connector.json");
  const { connector, code } = store.create("Rust office", [`localhost:${insidePort}`, `localhost:${echoPort}`], "owner@acme.test");

  program = runRust(["--config", configFile, "--cloud", origin, "--code", code], office);
  await expect.poll(() => links.status(connector.id).online, { timeout: 15_000, interval: 100 }).toBe(true)
    .catch((cause) => { throw new Error(`omb-connector output:\n${output}`, { cause }); });

  const saved = JSON.parse(readFileSync(configFile, "utf8"));
  expect(saved).toMatchObject({ cloud: origin, id: connector.id, name: "Rust office", allow: [`localhost:${insidePort}`, `localhost:${echoPort}`] });
  await expect.poll(() => links.status(connector.id).reaches, { timeout: 5_000 }).toEqual(saved.allow);

  expect(await viaGate(`http://localhost:${insidePort}/api/status?ok=1`)).toEqual({ status: 200, body: "rust-inside: GET /api/status?ok=1" });
  expect(await tunnel(`localhost:${echoPort}`, "hello via rust omb-connector")).toEqual({ status: "HTTP/1.1 200 Connection Established", echoed: "hello via rust omb-connector" });
  // Several windows, in full-size (4 + 64 KiB) frames both ways, come back whole and in order.
  const big = Array.from({ length: 1024 * 1024 / 8 }, (_, i) => String(i % 10_000_000).padStart(8, "0")).join("");
  const bigEcho = await tunnel(`localhost:${echoPort}`, big);
  expect(bigEcho.echoed.length).toBe(big.length);
  expect(bigEcho.echoed === big, "1 MiB echoed intact").toBe(true);

  // Narrow local allow list on disk, restart connector without --code, and verify narrowed target is refused.
  program.kill();
  await new Promise<void>((resolve) => program!.once("exit", () => resolve()));
  writeFileSync(configFile, `${JSON.stringify({ ...saved, allow: [`localhost:${insidePort}`] }, null, 2)}\n`);

  program = runRust(["--config", configFile], office);
  await expect.poll(() => links.status(connector.id).online, { timeout: 15_000, interval: 100 }).toBe(true);
  await expect.poll(() => links.status(connector.id).reaches, { timeout: 5_000 }).toEqual([`localhost:${insidePort}`]);

  expect(await viaGate(`http://localhost:${insidePort}/still-allowed`)).toEqual({ status: 200, body: "rust-inside: GET /still-allowed" });
  const refused = await tunnel(`localhost:${echoPort}`, "should fail");
  expect(refused.status).not.toContain(" 200 ");

  // Admin deletes connector -> Cloud sends close 4003 -> Rust connector exits non-zero.
  const exitCode = new Promise<number | null>((resolve) => program!.once("exit", (c) => resolve(c)));
  store.remove(connector.id);
  links.drop(connector.id);
  expect(await exitCode).toBe(1);
}, 30_000);

// glibc reads a leading zero as octal, so `127.0.010.1` is 127.0.8.1 there, outside the listed 127.0.10.0/24. Only Linux
// answers on every 127/8 address. The link is asked directly, as a Cloud that passed the raw host on would ask it.
it.skipIf(!RUST_BIN || process.platform !== "linux")("Rust omb-connector never carries a leading-zero address to the address glibc reads it as", async () => {
  let hits = 0;
  const outside = createTcpServer((socket) => { hits++; socket.destroy(); });
  await new Promise<void>((resolve) => outside.listen(0, "127.0.8.1", resolve));
  const port = (outside.address() as AddressInfo).port;
  try {
    const office = temp("omb-rust-octal-");
    const configFile = join(office, "network-connector.json");
    const { connector, code } = store.create("Octal office", [`127.0.10.0/24:${port}`], "owner@acme.test");
    output = "";
    program = runRust(["--config", configFile, "--cloud", origin, "--code", code], office);
    await expect.poll(() => links.status(connector.id).online, { timeout: 15_000, interval: 100 }).toBe(true)
      .catch((cause) => { throw new Error(`omb-connector output:\n${output}`, { cause }); });
    for (const host of ["127.0.010.1", "127.0.010.1.", "0x7f.0.010.1"]) {
      expect(await links.route({ host: "127.0.10.1", port })!.open({ host, port }), host).toEqual({ refused: "not-allowed" });
    }
    expect(output).toContain("refused 127.0.010.1:");
    expect(hits, "nothing reached 127.0.8.1").toBe(0);
  } finally {
    program?.kill();
    await new Promise((resolve) => outside.close(resolve));
  }
}, 30_000);
