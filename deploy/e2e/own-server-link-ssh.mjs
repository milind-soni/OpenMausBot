#!/usr/bin/env node
// This computer links a server of the person's own over a real SSH tunnel, end to end, against a throwaway Linux
// container running sshd: the app's own ssh client and tunnels (electron/ssh-client.mjs, electron/ssh-tunnels.mjs) and
// main's link wiring (electron/bot-link-main.mjs, electron/own-server-links.mjs) between this computer's server and a
// real `openmausbot serve`. The server runs on this machine (scripts/testing/own-home-fixture.ts) and is reached from
// the container's own loopback through a reverse forward, so the app's tunnel goes through the container's sshd as it
// would to a server's. A key made here under a throwaway HOME; nothing else on this machine is read. Needs Docker.
//
//   OMB_SSH_LINK_E2E=1 node deploy/e2e/own-server-link-ssh.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { placeKey } from "../../electron/bot-link-address.mjs";
import { createBotLinkMain } from "../../electron/bot-link-main.mjs";
import { freeLoopbackPort } from "../../electron/server-install-main.mjs";
import { createSshClient } from "../../electron/ssh-client.mjs";
import { createSshTunnels } from "../../electron/ssh-tunnels.mjs";
import { launchOwnHomeFixture } from "../../scripts/testing/own-home-fixture.ts";
import { startBox } from "./ssh-box.mjs";

if (process.env.OMB_SSH_LINK_E2E !== "1") {
  console.log("Set OMB_SSH_LINK_E2E=1 to run this against a throwaway Docker container.");
  process.exit(0);
}
const IDENTITY = "/.well-known/openmausbot/environment";
const REMOTE = 18787;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, label, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await what())) { assert.ok(Date.now() < end, `timed out: ${label}`); await sleep(200); }
}
const home = mkdtempSync(join(tmpdir(), "omb-ssh-link-e2e-"));
let box = null, fx = null, tunnels = null, reverse = null, main = null;

try {
  box = await startBox(home);
  fx = await launchOwnHomeFixture();
  const file = join(fx.desktopDataDir, "config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), features: { allPlaces: true, placesWorkTogether: true } }));
  await fx.relaunch({ kill: false });
  const server = await fx.addServer("Box");
  const serverPort = Number(new URL(server.base).port);
  const serverId = (await (await fetch(`${server.base}${IDENTITY}`)).json()).environmentId;
  const key = `s${placeKey(serverId)}`;

  // The server, on the container's own loopback, as if it ran there.
  reverse = spawn("ssh", ["-F", join(home, ".ssh", "config"), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ExitOnForwardFailure=yes", "-N", "-T",
    "-R", `127.0.0.1:${REMOTE}:127.0.0.1:${serverPort}`, "--", "e2e-box"], { stdio: ["ignore", "ignore", "inherit"] });
  await until(() => { try { return /openmausbot/.test(box.asMaus(`curl -s http://127.0.0.1:${REMOTE}/api/health || true`)); } catch { return false; } }, "the server answers inside the container");

  const local = await freeLoopbackPort();
  const entry = { id: "box", kind: "remote", name: "Box", origin: `http://127.0.0.1:${local}`, ssh: { target: "e2e-box", localPort: local, remotePort: REMOTE } };
  const the = { switch: true };
  const sent = [];
  const windowFetch = async (url, init = {}) => {
    const at = new URL(String(url)), signedIn = init.credentials !== "omit" && at.origin === entry.origin;
    sent.push([init.method ?? "GET", at.pathname, signedIn]);
    return fetch(url, { ...init, headers: { ...init.headers, ...(signedIn ? { authorization: `Bearer ${server.token}` } : {}) } });
  };
  const client = createSshClient({ dir: join(home, "app-data", "ssh-servers"), home });
  tunnels = createSshTunnels({ client, log: (line) => console.log(`  ${line}`), onChange: (view) => main?.tunnels(view) });
  main = createBotLinkMain({
    wanted: () => false, switchedOff: () => !the.switch, chosen: () => the.switch,
    localRequest: (route, init = {}) => fetch(`${fx.desktopBase}${route}`, { ...init, headers: { ...init.headers, "x-openmausbot-desktop-owner": fx.ownerCapability } }),
    fetch: windowFetch, cloud: () => ({ origin: null, account: null, asleep: false, signedOut: true }), cloudName: () => "My Cloud", watchMs: 3_600_000, log: (line) => console.log(`  ${line}`),
    servers: {
      own: () => ({ places: () => [{ key, kind: "own-server", name: "Box", environmentId: serverId, state: "ready" }], place: (asked) => (asked === key ? { id: "box", origin: entry.origin, name: "Box", environmentId: serverId, state: "ready" } : null) }),
      environments: () => [entry], tunnels: () => tunnels.view(), lentAs: () => null,
    },
  });
  const links = async () => (await fx.local("GET", "/api/bot-link")).body.links ?? [];

  console.log("1. the tunnel comes up, and the server is linked through it");
  tunnels.ensure("box", entry.ssh);
  assert.equal(await tunnels.ready("box", 60_000), true, "the tunnel is up");
  await main.look();
  assert.deepEqual(sent.slice(0, 2), [["GET", IDENTITY, false], ["POST", "/api/bot-link/pair", true]]);
  assert.partialDeepStrictEqual(await links(), [{ kind: "server", via: "tunnel", environmentId: serverId, held: false }]);
  await until(async () => (await links())[0]?.online === true, "linked");
  await until(async () => ((await fx.local("GET", "/api/bot-link/bots")).body.bots ?? []).some((bot) => bot.home.kind === "server"), "the server's bots arrive");
  const there = await (await fetch(`${server.base}/api/bot-link`)).json();
  assert.partialDeepStrictEqual(there.links, [{ role: "acceptor", kind: "computer" }]);

  console.log("2. the tunnel's ssh dies: the link holds at once, and asks again once the tunnel is back and the server said who it is");
  const held = [];
  const watching = setInterval(() => { void links().then((now) => held.push(now[0]?.held === true)).catch(() => {}); }, 100);
  spawn("pkill", ["-f", `127.0.0.1:${local}:127.0.0.1:${REMOTE}`]);
  await until(() => held.includes(true), "held");
  await until(async () => tunnels.view().box?.state === "up", "the tunnel is back");
  await until(async () => (await links())[0]?.held === false && (await links())[0]?.online === true, "asked again");
  clearInterval(watching);

  console.log("3. the switch off: the link ends here, and the server is told over the person's own sign-in");
  const ending = sent.length;
  the.switch = false;
  await main.look();
  assert.deepEqual(await links(), []);
  assert.deepEqual(sent.slice(ending), [["GET", IDENTITY, false], ["DELETE", "/api/bot-link/pair", true]]);
  await until(async () => (await (await fetch(`${server.base}/api/bot-link`)).json()).on === false, "the server ended its side");
  console.log("ok");
} finally {
  main?.close();
  tunnels?.stopAll();
  reverse?.kill("SIGTERM");
  await fx?.close().catch(() => {});
  box?.stop();
  rmSync(home, { recursive: true, force: true });
}
