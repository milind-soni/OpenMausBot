// This computer links a server of the person's own, end to end: this computer's server as the desktop app starts it and
// a real `openmausbot serve` (scripts/testing/own-home-fixture.ts), with main's own link wiring between them
// (electron/bot-link-main.mjs, electron/own-server-links.mjs) behind `features.placesWorkTogether`. The server is reached
// through a stand-in for its SSH tunnel: a TCP forwarder on this machine's loopback that the test drops and brings back,
// with something else listening on that port while it is down. Disposable homes; no network.
import { readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createTcpServer, connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { placeKey } from "../electron/bot-link-address.mjs";
import { createBotLinkMain } from "../electron/bot-link-main.mjs";
import { launchOwnHomeFixture, type OwnHomeFixture, type OwnServer } from "../scripts/testing/own-home-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

const IDENTITY = "/.well-known/openmausbot/environment";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: () => Promise<boolean> | boolean, label: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await sleep(100);
  }
}

/** A stand-in for `ssh -N -L port:127.0.0.1:<server>`: every connection to `port` goes on to the server's port. */
function forwarder(port: number, to: number) {
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    const out = connect(to, "127.0.0.1");
    sockets.add(socket); sockets.add(out);
    socket.pipe(out).pipe(socket);
    const gone = () => { socket.destroy(); out.destroy(); sockets.delete(socket); sockets.delete(out); };
    socket.on("error", gone); out.on("error", gone); socket.on("close", gone); out.on("close", gone);
  });
  return {
    open: () => new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve()); }),
    /** The tunnel drops: the port is free and every connection through it is cut. */
    drop: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

let fx: OwnHomeFixture, box: OwnServer, boxId: string, tunnelPort: number;
const tunnelOrigin = () => `http://127.0.0.1:${tunnelPort}`;

beforeAll(async () => {
  fx = await launchOwnHomeFixture();
  // The flags, on in this computer's own config, as its owner would set them; read when its server starts.
  const file = join(fx.desktopDataDir, "config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), features: { allPlaces: true, placesWorkTogether: true } }));
  await fx.relaunch({ kill: false });
  box = await fx.addServer("Box");
  boxId = ((await (await fetch(`${box.base}${IDENTITY}`)).json()) as { environmentId: string }).environmentId;
  tunnelPort = await freePortBlock([0]);
}, hostTimeout(120_000));
afterAll(async () => { await fx?.close(); });

it("links a server of the person's own through its tunnel, holds the link while the tunnel is down, and ends it over the person's own sign-in", async () => {
  const boxPort = Number(new URL(box.base).port);
  const tunnel = forwarder(tunnelPort, boxPort);
  const entry = { id: "box", kind: "remote", name: "Box", origin: tunnelOrigin(), ssh: { target: "box", localPort: tunnelPort, remotePort: boxPort } };
  const the = { switch: true, tunnels: { box: { state: "connecting" } } as Record<string, { state: string }> };
  /** What main sent each server, in order, and whether this window's sign-in went with it. */
  const sent: Array<{ origin: string; method: string; path: string; signedIn: boolean }> = [];
  const windowFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const at = new URL(String(url));
    const signedIn = init.credentials !== "omit" && (at.origin === tunnelOrigin() || at.origin === box.base);
    sent.push({ origin: at.origin, method: init.method ?? "GET", path: at.pathname, signedIn });
    return fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(signedIn ? { authorization: `Bearer ${box.token}` } : {}) } });
  }) as typeof fetch;
  const key = `s${placeKey(boxId)}`;
  const main = createBotLinkMain({
    wanted: () => false, switchedOff: () => !the.switch, chosen: () => the.switch,
    localRequest: (route, init = {}) => fetch(`${fx.desktopBase}${route}`, { ...init, headers: { ...(init.headers as Record<string, string>), "x-openmausbot-desktop-owner": fx.ownerCapability } }),
    fetch: windowFetch,
    cloud: () => ({ origin: null, account: null, asleep: false, signedOut: true }),
    cloudName: () => "My Cloud",
    watchMs: 3_600_000,
    servers: {
      // The one list, as own-places.mjs gives it once the server proved it is the person's alone.
      own: () => ({ places: () => [{ key, kind: "own-server", name: "Box", environmentId: boxId, state: "ready" }], place: (asked: string) => (asked === key ? { id: "box", origin: tunnelOrigin(), name: "Box", environmentId: boxId, state: "ready" } : null) }),
      environments: () => [entry],
      tunnels: () => the.tunnels,
      lentAs: () => null,
    },
  });
  const links = async () => ((await fx.local("GET", "/api/bot-link")).body.links ?? []) as Array<Record<string, any>>;
  const boxLink = async () => (await fetch(`${box.base}/api/bot-link`)).json() as Promise<Record<string, any>>;
  try {
    // The tunnel is not up yet: nothing goes to its port.
    await main.look();
    expect(sent).toEqual([]);

    await tunnel.open();
    the.tunnels = { box: { state: "up" } };
    main.tunnels(the.tunnels);
    await main.look();
    // Asked who it is with no sign-in, then paired over the person's own.
    expect(sent.map(({ method, path, signedIn }) => [method, path, signedIn])).toEqual([["GET", IDENTITY, false], ["POST", "/api/bot-link/pair", true]]);
    expect(await links()).toMatchObject([{ key: key.slice(1), role: "dialer", kind: "server", environmentId: boxId, origin: tunnelOrigin(), via: "tunnel", held: false }]);
    // The server took it as a computer's link, which is what this is.
    const there = await boxLink();
    expect(there.links).toMatchObject([{ role: "acceptor", kind: "computer", name: "Work laptop" }]);
    // The server's bots reach this computer over the link.
    await until(async () => ((await fx.local("GET", "/api/bot-link/bots")).body.bots ?? []).some((bot: { home: { kind: string } }) => bot.home.kind === "server"), "the server's bots arrive");
    await until(async () => (await links())[0]?.online === true, "linked");

    // The tunnel drops, and something else takes its port: the link holds at once and sends that port nothing.
    await tunnel.drop();
    the.tunnels = { box: { state: "down" } };
    main.tunnels(the.tunnels);
    const squatted: IncomingMessage[] = [];
    const squatter: Server = createHttpServer((req, res) => { squatted.push(req); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ environmentId: boxId })); });
    await until(() => new Promise<boolean>((resolve) => { squatter.once("error", () => resolve(false)); squatter.listen(tunnelPort, "127.0.0.1", () => resolve(true)); }), "the port is taken");
    await until(async () => (await links())[0]?.held === true, "held");
    const before = sent.length;
    await main.look();
    await sleep(3_000);
    expect(squatted.map((req) => `${req.method} ${req.url}`)).toEqual([]);
    expect(sent.slice(before)).toEqual([]);
    await new Promise<void>((resolve) => squatter.close(() => resolve()));

    // Back up: main reads, with no sign-in, that the server linked answers there, and only then does the link ask again.
    await tunnel.open();
    the.tunnels = { box: { state: "up" } };
    main.tunnels(the.tunnels);
    await until(async () => (await links())[0]?.held === false && (await links())[0]?.online === true, "asked again");
    expect(sent.slice(before).map(({ path, signedIn }) => [path, signedIn])).toEqual([[IDENTITY, false]]);

    // The switch off: the link ends here, and the server is told over the person's own sign-in once it said who it is.
    const ending = sent.length;
    the.switch = false;
    await main.look();
    expect(await links()).toEqual([]);
    expect(sent.slice(ending).map(({ method, path, signedIn }) => [method, path, signedIn])).toEqual([["GET", IDENTITY, false], ["DELETE", "/api/bot-link/pair", true]]);
    await until(async () => (await boxLink()).on === false, "the server ended its side");
  } finally {
    main.close();
    await tunnel.drop().catch(() => {});
  }
}, hostTimeout(120_000));

it("a pairing that does not say what kind of place asks is refused by the server", async () => {
  const response = await fetch(`${box.base}/api/bot-link/pair`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${box.token}`, origin: box.base },
    body: JSON.stringify({ computer: { id: "someone-environment", name: "Someone" }, name: "Box" }) });
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: string }).error).toContain("kind");
}, hostTimeout(30_000));
