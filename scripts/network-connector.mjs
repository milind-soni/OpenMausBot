// MausBot network connector: runs inside a team's own network and carries its Team Cloud's bots to the sites listed in
// its config, and only those. It dials out to the Cloud, so nothing in the network is opened to the internet.
//   First run:  node network-connector.mjs --cloud https://<your cloud> --code <one-time code from Team admin>
//   After that: node network-connector.mjs            (reads network-connector.json beside it)
// Needs Node 22 or newer and nothing else. Run it as a service to keep it up (systemd, or a Windows service wrapper).
// Security: it connects only to a site in its own `allow` list, which the team's IT can narrow at any time; the Cloud
// can ask for anything, so its word is never taken.
import { lookup } from "node:dns/promises";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { connect, isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createLinkMux, LINK_ASLEEP } from "../electron/device-link-protocol.mjs";
import { formatNetworkSite, parseNetworkSite, siteMatches } from "../shared/network-sites.ts";

const VERSION = "1";
const LINK_REMOVED = 4003;
const CONNECT_MS = 10_000, PING_MS = 20_000, SILENT_MS = 60_000, ASLEEP_MS = 150_000, BACKOFF_MAX_MS = 60_000;

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
const stop = (line) => { console.error(line); process.exit(1); };

/** Where `target` may be connected under the config's `allow` list: its own host for a listed name or address, the
 * checked address for a name inside a listed range, or null. */
export async function allowed(allow, target, resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address)) {
  const sites = allow.map(parseNetworkSite).filter(Boolean);
  if (sites.some((site) => siteMatches(site, target))) return target.host;
  const ranges = sites.filter((site) => site.host.includes("/") && site.port === target.port);
  if (!ranges.length || isIP(target.host)) return null;
  const addresses = await resolve(target.host).catch(() => []);
  return addresses.length > 0 && addresses.every((address) => ranges.some((site) => siteMatches(site, { host: address, port: target.port }))) ? addresses[0] : null;
}

/** Connects one stream the Cloud opened, if the config allows it. */
export async function acceptTarget(allow, target, connectTo = connect) {
  const host = typeof target.host === "string" ? target.host : "", port = Number(target.port);
  if (target.chrome || !host || !Number.isInteger(port) || port < 1 || port > 65_535) return { refused: "unsupported" };
  const to = await allowed(allow, { host, port });
  if (!to) { log(`refused ${host}:${port}: not in this connector's allow list`); return { refused: "not-allowed" }; }
  return new Promise((done) => {
    const socket = connectTo({ host: to, port });
    const timer = setTimeout(() => { socket.destroy(); done({ failed: "timeout" }); }, CONNECT_MS);
    socket.once("connect", () => { clearTimeout(timer); log(`open ${host}:${port}`); done({ socket }); });
    socket.once("error", (error) => { clearTimeout(timer); log(`failed ${host}:${port}: ${error.code ?? error.message}`); done({ failed: error.code === "ECONNREFUSED" ? "refused" : "unreachable" }); });
  });
}

async function enrol(cloud, code) {
  const response = await fetch(`${cloud}/api/network-connectors/enrol`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) stop(body.error ?? `The Cloud answered ${response.status}.`);
  return body;
}

/** One link to the Cloud until it ends; resolves with its close code. */
function link(config) {
  return new Promise((done) => {
    const url = `${config.cloud.replace(/^http/, "ws")}/api/network-connectors/${config.id}/link`;
    const ws = new WebSocket(url, { headers: { "x-omb-connector-secret": config.secret } });
    ws.binaryType = "arraybuffer";
    let heard = Date.now(), opened = false;
    const mux = createLinkMux({ send: (frame) => { if (ws.readyState === WebSocket.OPEN) ws.send(frame); }, accept: (target) => acceptTarget(config.allow, target) });
    const timer = setInterval(() => {
      if (Date.now() - heard > SILENT_MS) { ws.close(); return; }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ping" }));
    }, PING_MS);
    ws.onopen = () => {
      opened = true;
      log(`connected to ${config.cloud} as "${config.name}"`);
      ws.send(JSON.stringify({ t: "about", reaches: config.allow, version: VERSION }));
    };
    ws.onmessage = (event) => {
      heard = Date.now();
      if (typeof event.data === "string") { if (!/^\{"t":"(?:hello|pong)"/.test(event.data)) mux.receive(event.data); return; }
      mux.receive(Buffer.from(event.data));
    };
    ws.onerror = () => {};
    ws.onclose = (event) => { clearInterval(timer); mux.close(); done({ code: event.code, opened }); };
  });
}

/** After a link that never opened: whether the Cloud says this connector's secret is no longer good. */
async function refused(config) {
  const answer = await fetch(`${config.cloud}/api/network-connectors/${config.id}/link`, { headers: { "x-omb-connector-secret": config.secret } }).catch(() => null);
  return answer?.status === 401;
}

export async function main(argv = process.argv.slice(2)) {
  if (Number(process.versions.node.split(".")[0]) < 22) stop("This connector needs Node 22 or newer.");
  const { values } = parseArgs({ args: argv, options: { cloud: { type: "string" }, code: { type: "string" }, config: { type: "string" } } });
  const file = values.config ?? join(dirname(fileURLToPath(import.meta.url)), "network-connector.json");
  let config = null;
  try { config = JSON.parse(readFileSync(file, "utf8")); } catch {}
  if (values.code) {
    const cloud = (values.cloud ?? config?.cloud ?? "").replace(/\/+$/, "");
    if (!cloud.startsWith("https://") && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(cloud)) stop("Give your Cloud's https address: --cloud https://…");
    const enrolled = await enrol(cloud, values.code);
    config = { cloud, id: enrolled.id, secret: enrolled.secret, name: enrolled.name, allow: enrolled.sites };
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    log(`enrolled as "${config.name}"; saved ${file}. Edit its "allow" list to narrow what this connector reaches.`);
  }
  if (!config?.id || !config.secret) stop("Not enrolled yet: run with --cloud and --code from Team admin.");
  config.allow = (config.allow ?? []).map((raw) => parseNetworkSite(String(raw))).filter(Boolean).map(formatNetworkSite);
  if (!config.allow.length) stop(`"allow" in ${file} lists no site this connector may reach.`);
  log(`reaches: ${config.allow.join(", ")}`);
  for (let wait = 2_000; ;) {
    const ended = await link(config);
    if (ended.code === LINK_REMOVED) stop("An admin removed this connector. Ask for a new code to connect again.");
    if (!ended.opened && await refused(config)) stop("The Cloud refused this connector: it was removed, or its secret changed. Ask an admin for a new code.");
    if (ended.code === LINK_ASLEEP) { log("the Cloud is asleep; trying again in a few minutes"); await new Promise((resolve) => setTimeout(resolve, ASLEEP_MS)); wait = 2_000; continue; }
    if (ended.opened) wait = 2_000;
    log(`link ended (${ended.code}); trying again in ${Math.round(wait / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, BACKOFF_MAX_MS);
  }
}

const runDirectly = () => { try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? ""); } catch { return false; } };
if (runDirectly()) void main();
