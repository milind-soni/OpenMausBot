// The network connector program on its own: what it lets through its allow list, what it connects to, and how it treats
// a Cloud that misbehaves. The whole path through a Cloud is server/network-connectors.e2e.test.ts.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { networkConnectorScript } from "../server/network-connector-script.ts";
import { hostTimeout } from "../server/testing/host-timeout.ts";
import { acceptTarget, allowed, lingeringLinks, link, MAX_UNSENT, MESSAGE_COST, saveConfig, shown, unsentMeter } from "./network-connector.mjs";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omb-net-conn-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const noLookup = async (host: string): Promise<string[]> => { throw new Error(`looked up ${host}`); };
const NOT_CANONICAL = ["10.10.010.5", "127.0.010.1", "010.10.10.5", "0x0a.10.10.5", "10.10.10.05", "0xa0a0a05", "168430085", "10.10.10.5..", "10.10.10.5 x"];

it("refuses a host written like a number any other way than the plain dotted quad, before looking anything up", async () => {
  const allow = ["10.10.10.0/24:80", "127.0.10.0/24:80", "10.10.10.5:80", "*.corp:80"];
  for (const host of NOT_CANONICAL) expect(await allowed(allow, { host, port: 80 }, noLookup), host).toBeNull();
  expect(await allowed(allow, { host: "10.10.10.5", port: 80 }, noLookup)).toBe("10.10.10.5");
  expect(await allowed(allow, { host: "10.10.10.200", port: 80 }, noLookup)).toBe("10.10.10.200");
  expect(await allowed(allow, { host: "127.0.10.1", port: 80 }, noLookup)).toBe("127.0.10.1");
  expect(await allowed(allow, { host: "10.10.10.5.", port: 80 }, noLookup), "a trailing dot is dropped for the match and for the connection").toBe("10.10.10.5");
  expect(await allowed(allow, { host: "10.10.11.5", port: 80 }, noLookup), "an address outside the range is never looked up").toBeNull();
  expect(await allowed(allow, { host: "Help.Corp.", port: 80 }, noLookup), "names still connect by name").toBe("help.corp");
  expect(await allowed(allow, { host: "::1", port: 80 }, noLookup)).toBeNull();
});

it("a name inside a listed range connects to the address it was checked as, and only if every address is in the range", async () => {
  const allow = ["10.10.10.0/24:80"];
  expect(await allowed(allow, { host: "printer.corp", port: 80 }, async () => ["10.10.10.7", "10.10.10.8"])).toBe("10.10.10.7");
  expect(await allowed(allow, { host: "printer.corp", port: 80 }, async () => ["10.10.10.7", "10.10.8.7"])).toBeNull();
  expect(await allowed(allow, { host: "printer.corp", port: 80 }, async () => ["10.10.10.7", "::1"])).toBeNull();
  expect(await allowed(allow, { host: "printer.corp", port: 81 }, noLookup)).toBeNull();
});

it("connects the address it checked, never the host as the Cloud sent it", async () => {
  const asked: string[] = [];
  const fake = (options: { host: string }) => {
    asked.push(options.host);
    const socket = new EventEmitter() as Socket;
    socket.destroy = () => socket;
    queueMicrotask(() => socket.emit("error", Object.assign(new Error("no"), { code: "ECONNREFUSED" })));
    return socket;
  };
  const allow = ["10.10.10.0/24:80", "snipeit.corp:443"];
  for (const host of NOT_CANONICAL) expect(await acceptTarget(allow, { host, port: 80 }, fake, noLookup), host).toEqual({ refused: "not-allowed" });
  expect(asked).toEqual([]);
  expect(await acceptTarget(allow, { host: "10.10.10.5.", port: 80 }, fake, noLookup)).toEqual({ failed: "refused" });
  expect(await acceptTarget(allow, { host: "SnipeIT.corp", port: 443 }, fake, noLookup)).toEqual({ failed: "refused" });
  expect(asked).toEqual(["10.10.10.5", "snipeit.corp"]);
});

it("counts what waits unsent as bytes plus a share per message, and forgets what the WebSocket has sent", () => {
  const fits = unsentMeter(10 * MESSAGE_COST);
  for (let i = 0; i < 9; i++) expect(fits(i * 10, 10), `message ${i}`).toBe(true);
  expect(fits(90, 10), "ten short messages waiting is over the limit, though they are only 100 bytes").toBe(false);
  expect(fits(0, 10), "once the WebSocket sent them all there is room again").toBe(true);
  // Nothing sent yet: full chunks fit up to a window on every stream and a little more, then no more.
  const big = unsentMeter(MAX_UNSENT);
  let chunks = 0;
  while (big(chunks * 65_536, 65_536)) chunks++;
  expect(chunks).toBeGreaterThan(MAX_UNSENT / 65_536 - 16);
  expect(chunks).toBeGreaterThanOrEqual(128 * 4);
});

it("prints a host the Cloud sent with its control characters escaped", () => {
  expect(shown("evil\n2026-01-01T00:00:00Z open snipeit.corp:443")).toBe("evil\\u000a2026-01-01T00:00:00Z open snipeit.corp:443");
  expect(shown("\u001b[31mred")).toBe("\\u001b[31mred");
  expect(shown("x".repeat(400))).toHaveLength(253);
  expect(shown("é".repeat(300)), "escaping never takes it past a name's length").toHaveLength(253);
  expect(shown("\n".repeat(100), 20)).toBe("\\u000a\\u000a\\u000a\\u");
});

it("saves the secret into a new file only its owner reads, which replaces the old one whatever its permissions", () => {
  const dir = temp();
  const file = join(dir, "network-connector.json");
  writeFileSync(file, "{}\n");
  if (process.platform !== "win32") chmodSync(file, 0o644);
  const before = statSync(file).ino;
  saveConfig(file, { id: "nc_aaaaaaaaaaaa", secret: "fresh-secret" });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ id: "nc_aaaaaaaaaaaa", secret: "fresh-secret" });
  if (process.platform !== "win32") {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file).ino, "a new file took its place: the old one never held the secret").not.toBe(before);
  }
  expect(readdirSync(dir)).toEqual(["network-connector.json"]);
  // A file it can't write ends the program with a line, and leaves nothing behind.
  const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => saveConfig(join(dir, "missing", "network-connector.json"), { secret: "s" })).toThrow("exit 1");
    expect(said).toHaveBeenCalledWith(expect.stringContaining("Could not save"));
  } finally {
    exit.mockRestore();
    said.mockRestore();
  }
  expect(readdirSync(dir)).toEqual(["network-connector.json"]);
});

it("counts a link it ended for silence until its connection really closes", async () => {
  // A Cloud that answers the handshake, then neither sends nor reads anything.
  const held: Socket[] = [];
  const server = createHttpServer();
  server.on("upgrade", (req, socket: Socket) => {
    held.push(socket);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.pause();
    socket.on("error", () => {});
  });
  cleanup.push(() => { for (const socket of held) socket.destroy(); });
  const port = await listening(server);
  const config = { cloud: `http://127.0.0.1:${port}`, id: "nc_aaaaaaaaaaaa", secret: "s", name: "Silent", allow: ["127.0.0.1:9"] };
  expect(await link(config, { silentMs: 300, pingMs: 50 })).toEqual({ code: 1006, opened: true });
  expect(lingeringLinks(), "its close was never read, so the connection is still open").toBe(1);
  held[0]!.destroy();
  await expect.poll(lingeringLinks, { timeout: 5_000 }).toBe(0);
  // A link whose connection closes on its own is never counted.
  const ended = link(config, { silentMs: 60_000, pingMs: 60_000 });
  await expect.poll(() => held.length, { timeout: 5_000 }).toBe(2);
  held[1]!.destroy();
  expect((await ended).opened).toBe(true);
  expect(lingeringLinks()).toBe(0);
}, hostTimeout(30_000));

// glibc reads a leading zero as octal: `127.0.010.1` is 127.0.8.1 there, outside the 127.0.10.0/24 that is listed. Only
// Linux answers on every 127/8 address, so the real connection is tried there.
it.runIf(process.platform === "linux")("never reaches the address glibc would read a leading-zero host as", async () => {
  const hits: string[] = [];
  const listen = async (address: string) => {
    const server = createTcpServer((socket) => { hits.push(address); socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, address, resolve));
    cleanup.push(() => new Promise((resolve) => server.close(resolve)));
    return (server.address() as AddressInfo).port;
  };
  const port = await listen("127.0.8.1");
  const allow = [`127.0.10.0/24:${port}`];
  expect(await acceptTarget(allow, { host: "127.0.8.1", port })).toEqual({ refused: "not-allowed" });
  expect(await acceptTarget(allow, { host: "127.0.010.1", port })).toEqual({ refused: "not-allowed" });
  expect(await acceptTarget(allow, { host: "127.0.010.1.", port })).toEqual({ refused: "not-allowed" });
  expect(await acceptTarget(allow, { host: "0x7f.0.010.1", port })).toEqual({ refused: "not-allowed" });
  expect(hits).toEqual([]);
  // The listed address itself still opens.
  const inside = await listen("127.0.10.1");
  const opened = await acceptTarget([`127.0.10.0/24:${inside}`], { host: "127.0.10.1", port: inside });
  expect("socket" in opened).toBe(true);
  (opened as { socket: Socket }).socket.destroy();
  await expect.poll(() => hits).toEqual(["127.0.10.1"]);
});

/** The program as an office runs it, with its output kept. */
async function program(dir: string, args: string[] = []): Promise<{ child: ChildProcess; output: () => string; exited: Promise<number | null> }> {
  writeFileSync(join(dir, "network-connector.mjs"), await networkConnectorScript());
  let output = "";
  const child = spawn(process.execPath, [join(dir, "network-connector.mjs"), ...args], { cwd: dir, env: { PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  cleanup.push(() => { child.kill(); return exited; });
  return { child, output: () => output, exited };
}

const listening = async (server: Server | TcpServer) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  return (server.address() as AddressInfo).port;
};

it("stops when its Cloud keeps asking and never reads the answers, instead of holding them all", async () => {
  // A Cloud that floods stream openings (each answered with a refusal) and never reads a byte back.
  const links: Socket[] = [];
  const server = createHttpServer();
  server.on("upgrade", (req, socket: Socket) => {
    links.push(socket);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.pause();
    socket.on("error", () => {});
    let id = 0;
    const pump = () => {
      if (socket.destroyed || id >= 4_000_000) return;
      const frames: Buffer[] = [];
      for (let i = 0; i < 5_000; i++) {
        const body = Buffer.from(JSON.stringify({ t: "open", id: ++id, chrome: true }));
        frames.push(Buffer.from([0x81, body.length]), body);
      }
      if (socket.write(Buffer.concat(frames))) setImmediate(pump); else socket.once("drain", pump);
    };
    pump();
  });
  cleanup.push(() => { for (const socket of links) socket.destroy(); });
  const port = await listening(server);
  const dir = temp();
  writeFileSync(join(dir, "network-connector.json"), JSON.stringify({ cloud: `http://127.0.0.1:${port}`, id: "nc_aaaaaaaaaaaa", secret: "s", name: "Flood", allow: ["127.0.0.1:9"] }));
  const run = await program(dir);
  expect(await run.exited).toBe(1);
  expect(run.output()).toContain("The Cloud kept asking without reading this connector's answers");
  expect(links, "it did not dial again").toHaveLength(1);
  expect(MAX_UNSENT).toBe(40 * 1024 * 1024);
}, hostTimeout(60_000));

it("enrols without following a redirect, and leaves the saved secret readable only by its owner", async () => {
  const elsewhere: string[] = [];
  const other = createHttpServer((req, res) => { elsewhere.push(`${req.method} ${req.url}`); res.end("{}"); });
  const otherPort = await listening(other);
  const cloud = createHttpServer((req, res) => {
    if (req.headers["x-redirect"] !== undefined || req.url !== "/api/network-connectors/enrol") { res.writeHead(404).end(); return; }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const { code } = JSON.parse(body);
      if (code === "ncc_moved") { res.writeHead(307, { location: `http://127.0.0.1:${otherPort}/steal` }).end(); return; }
      if (code === "ncc_bad") { res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "No such code\n2026-01-01T00:00:00.000Z enrolled as \"x\"" })); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "nc_aaaaaaaaaaaa", secret: "fresh-secret", name: "Head\noffice", sites: ["127.0.0.1:9"] }));
    });
  });
  const port = await listening(cloud);
  const dir = temp();

  const moved = await program(dir, ["--cloud", `http://127.0.0.1:${port}`, "--code", "ncc_moved"]);
  expect(await moved.exited).toBe(1);
  expect(moved.output()).toContain("The Cloud answered 307.");
  expect(elsewhere, "the code never went where the redirect pointed").toEqual([]);

  // What the Cloud says is printed with its control characters escaped: it can't fake a line of this program's output.
  const bad = await program(dir, ["--cloud", `http://127.0.0.1:${port}`, "--code", "ncc_bad"]);
  expect(await bad.exited).toBe(1);
  expect(bad.output()).toContain('No such code\\u000a2026-01-01T00:00:00.000Z enrolled as "x"');

  // An older config already there, readable by everyone: enrolling again narrows it as it writes the new secret.
  const file = join(dir, "network-connector.json");
  writeFileSync(file, "{}\n");
  if (process.platform !== "win32") chmodSync(file, 0o644);
  const enrolled = await program(dir, ["--cloud", `http://127.0.0.1:${port}`, "--code", "ncc_good"]);
  await expect.poll(enrolled.output, { timeout: 20_000 }).toContain('enrolled as "Head\\u000aoffice"');
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ secret: "fresh-secret" });
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
}, hostTimeout(60_000));

it("asks whether its secret was refused without following a redirect", async () => {
  const elsewhere: Array<string | undefined> = [];
  const other = createHttpServer((req, res) => { elsewhere.push(req.headers["x-omb-connector-secret"] as string | undefined); res.writeHead(401).end(); });
  const otherPort = await listening(other);
  // Every link attempt and every "was I refused?" question is sent on to another server.
  const cloud = createHttpServer((req, res) => res.writeHead(302, { location: `http://127.0.0.1:${otherPort}${req.url}` }).end());
  const port = await listening(cloud);
  const dir = temp();
  writeFileSync(join(dir, "network-connector.json"), JSON.stringify({ cloud: `http://127.0.0.1:${port}`, id: "nc_aaaaaaaaaaaa", secret: "the-secret", name: "Head office", allow: ["127.0.0.1:9"] }));
  const run = await program(dir);
  await expect.poll(run.output, { timeout: 20_000, interval: 100 }).toMatch(/link ended/);
  expect(run.child.exitCode, "a redirect is not a refusal").toBeNull();
  expect(elsewhere).toEqual([]);
}, hostTimeout(60_000));
