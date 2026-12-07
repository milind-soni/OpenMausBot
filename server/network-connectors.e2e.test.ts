// The network connector end to end: the program the Cloud serves, run as its own process, enrols with a one-time code and
// carries a bot's HTTP request and a CONNECT tunnel from the box's real network gate to a server "inside the network".
// The gate never looks a routed name up itself, a listed site is refused rather than sent out while the connector is
// away, the connector's own list narrows what it reaches, and an admin removing it stops the program.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createServer as createTcpServer, connect as connectUnix, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { openBoxEgressGate, type BoxEgressGate } from "./bot-box/egress-gate.ts";
import { networkConnectorScript } from "./network-connector-script.ts";
import { NetworkConnectorStore, NetworkLinks } from "./network-connectors.ts";
import { createNetworkConnectorRoutes } from "./routes/network-connectors.ts";
import { createUpgrades } from "./routes/upgrades.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const dirs: string[] = [];
const temp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };
let cloud: Server, inside: Server, echo: ReturnType<typeof createTcpServer>, gate: BoxEgressGate;
let store: NetworkConnectorStore, links: NetworkLinks, origin = "", insidePort = 0, echoPort = 0, otherPort = 0;
const resolved: string[] = [];
let program: ChildProcess | null = null, output = "";

function run(args: string[], cwd: string): ChildProcess {
  const child = spawn(process.execPath, [join(cwd, "network-connector.mjs"), ...args], { cwd, env: { PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  return child;
}

/** A bot's plain HTTP request through the gate, as curl sends it with HTTP_PROXY set. */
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

/** A CONNECT tunnel through the gate, as curl opens one for https: its answer line, and the echo of what was sent. */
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
  inside = createHttpServer((req, res) => res.end(`inside: ${req.method} ${req.url}`));
  await new Promise<void>((resolve) => inside.listen(0, "127.0.0.1", resolve));
  insidePort = (inside.address() as AddressInfo).port;
  echo = createTcpServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  echoPort = (echo.address() as AddressInfo).port;
  otherPort = insidePort === 65_000 ? 65_001 : 65_000;

  store = new NetworkConnectorStore(join(temp("omb-net-cloud-"), "network-connectors.json"));
  links = new NetworkLinks({ connectors: () => store.list(), waitMs: 1_500 });
  const upgrades = createUpgrades();
  const routes = createNetworkConnectorRoutes({ on: () => true, store, links, upgrades, script: () => networkConnectorScript(), origin: () => origin, power: () => null, actor: () => "owner@acme.test" });
  const handle = async (req: Parameters<typeof routes.before>[0]["req"], res: Parameters<typeof routes.before>[0]["res"]) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (!(await routes.before({ req, res, path, method: req.method ?? "GET" }))) res.writeHead(404).end();
  };
  cloud = createHttpServer((req, res) => void handle(req, res));
  upgrades.attach(cloud, handle);
  await new Promise<void>((resolve) => cloud.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;

  gate = await openBoxEgressGate({
    socketPath: process.platform === "win32" ? `\\\\.\\pipe\\omb-net-gate-${process.pid}-${Date.now()}` : join(temp("omb-net-gate-"), "egress.sock"),
    resolve: async (host) => { resolved.push(host); return host === "other.test" ? [{ address: "10.9.9.9", family: 4 }] : []; },
    upstream: (target) => links.route(target),
  });
}, hostTimeout(60_000));

afterAll(async () => {
  program?.kill();
  await gate?.close();
  links?.close();
  await new Promise((resolve) => cloud?.close(resolve));
  await new Promise((resolve) => inside?.close(resolve));
  await new Promise((resolve) => echo?.close(resolve));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

it("enrols once, carries a bot's HTTP and CONNECT to listed sites inside the network, and never looks those names up here", async () => {
  const office = temp("omb-net-office-");
  writeFileSync(join(office, "network-connector.mjs"), await networkConnectorScript());
  const { connector, code } = store.create("Head office", [`localhost:${insidePort}`, `localhost:${echoPort}`, `localhost:${otherPort}`], "owner@acme.test");
  program = run(["--cloud", origin, "--code", code], office);
  await expect.poll(() => links.status(connector.id).online, { timeout: 20_000, interval: 100 }).toBe(true).catch((cause) => { throw new Error(`program said: ${output}`, { cause }); });
  const saved = JSON.parse(readFileSync(join(office, "network-connector.json"), "utf8"));
  expect(saved).toMatchObject({ cloud: origin, id: connector.id, name: "Head office", allow: [`localhost:${insidePort}`, `localhost:${echoPort}`, `localhost:${otherPort}`] });
  expect(saved.secret).toMatch(/^[\w-]{43}$/);
  expect(store.enrol(code), "a code works once").toBeNull();
  await expect.poll(() => links.status(connector.id).reaches, { timeout: 5_000 }).toEqual(saved.allow);

  expect(await viaGate(`http://localhost:${insidePort}/api/hardware?limit=1`)).toEqual({ status: 200, body: "inside: GET /api/hardware?limit=1" });
  expect(await tunnel(`localhost:${echoPort}`, "hello through the office")).toEqual({ status: "HTTP/1.1 200 Connection Established", echoed: "hello through the office" });
  // Several windows, in full-size frames both ways, come back whole and in order.
  const big = Array.from({ length: 1024 * 1024 / 8 }, (_, i) => String(i % 10_000_000).padStart(8, "0")).join("");
  const bigEcho = await tunnel(`localhost:${echoPort}`, big);
  expect(bigEcho.echoed.length).toBe(big.length);
  expect(bigEcho.echoed === big, "1 MiB echoed intact").toBe(true);
  expect(resolved, "a routed name is never resolved on the Cloud").toEqual([]);

  // Nothing listens on the third site inside: the connector says so.
  expect((await viaGate(`http://localhost:${otherPort}/`)).status).toBe(502);
  // A site nobody listed still meets the Cloud's own rule: a private address is refused.
  expect((await viaGate("http://other.test/")).status).toBe(403);
  expect(resolved).toEqual(["other.test"]);
  expect(output).toMatch(new RegExp(`open localhost:${insidePort}`));
}, hostTimeout(60_000));

it("reaches only what the connector's own list allows, whatever the admin listed", async () => {
  const office = JSON.parse(readFileSync(join(dirs.find((dir) => dir.includes("omb-net-office-"))!, "network-connector.json"), "utf8"));
  const dir = dirs.find((one) => one.includes("omb-net-office-"))!;
  program!.kill();
  await expect.poll(() => links.status(office.id).online, { timeout: 10_000 }).toBe(false);
  writeFileSync(join(dir, "network-connector.json"), JSON.stringify({ ...office, allow: [`localhost:${insidePort}`] }));
  program = run([], dir);
  await expect.poll(() => links.status(office.id).online, { timeout: 20_000, interval: 100 }).toBe(true);
  expect((await viaGate(`http://localhost:${insidePort}/still`)).status).toBe(200);
  const narrowed = await tunnel(`localhost:${echoPort}`, "x");
  expect(narrowed.status).toMatch(/^HTTP\/1\.1 403 /);
  expect(output).toMatch(new RegExp(`refused localhost:${echoPort}: not in this connector's allow list`));
}, hostTimeout(60_000));

it("refuses a listed site while its connector is away instead of sending it out, and stops the program once an admin removes it", async () => {
  const id = store.list()[0]!.id;
  program!.kill();
  await expect.poll(() => links.status(id).online, { timeout: 10_000 }).toBe(false);
  const before = resolved.length;
  const away = await viaGate(`http://localhost:${insidePort}/`);
  expect(away.status).toBe(503);
  expect(away.body).toContain('The "Head office" network connector is offline');
  expect(resolved.length, "never resolved here as a fallback").toBe(before);

  const dir = dirs.find((one) => one.includes("omb-net-office-"))!;
  program = run([], dir);
  await expect.poll(() => links.status(id).online, { timeout: 20_000, interval: 100 }).toBe(true);
  const exited = new Promise<number | null>((resolve) => program!.once("exit", resolve));
  links.drop(id);
  store.remove(id);
  expect(await exited).toBe(1);
  expect(output).toContain("An admin removed this connector");
  // Its secret no longer opens a link, and a fresh program run says so.
  output = "";
  const again = run([], dir);
  expect(await new Promise((resolve) => again.once("exit", resolve))).toBe(1);
  expect(output).toContain("The Cloud refused this connector");
}, hostTimeout(60_000));

// glibc reads a leading zero as octal, so `127.0.010.1` is 127.0.8.1 there, outside the listed 127.0.10.0/24. Only Linux
// answers on every 127/8 address. The gate reads the host the way a URL does, so this asks the link directly: what a
// Cloud that passed the raw host on would send, and the connector must still refuse it.
it.runIf(process.platform === "linux")("never carries a leading-zero address to the address glibc reads it as, through the gate or straight down the link", async () => {
  let hits = 0;
  const outside = createTcpServer((socket) => { hits++; socket.destroy(); });
  await new Promise<void>((resolve) => outside.listen(0, "127.0.8.1", resolve));
  const port = (outside.address() as AddressInfo).port;
  try {
    const office = temp("omb-net-octal-");
    writeFileSync(join(office, "network-connector.mjs"), await networkConnectorScript());
    const { connector, code } = store.create("Octal office", [`127.0.10.0/24:${port}`], "owner@acme.test");
    output = "";
    program = run(["--cloud", origin, "--code", code], office);
    await expect.poll(() => links.status(connector.id).online, { timeout: 20_000, interval: 100 }).toBe(true).catch((cause) => { throw new Error(`program said: ${output}`, { cause }); });

    for (const host of ["127.0.010.1", "127.0.010.1.", "0x7f.0.010.1"]) {
      expect((await tunnel(`${host}:${port}`, "x")).status, host).not.toMatch(/ 200 /);
      const opened = await links.route({ host: "127.0.10.1", port })!.open({ host, port });
      expect(opened, host).toEqual({ refused: "not-allowed" });
    }
    expect(output).toContain("refused 127.0.010.1:");
    expect(hits, "nothing reached 127.0.8.1").toBe(0);
  } finally {
    program?.kill();
    await new Promise((resolve) => outside.close(resolve));
  }
}, hostTimeout(60_000));
