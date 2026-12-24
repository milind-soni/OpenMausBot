// MausBot network connector: runs inside a team's own network and carries its Team Cloud's bots to the sites listed in
// its config, and only those. It dials out to the Cloud, so nothing in the network is opened to the internet.
//   First run:  node network-connector.mjs --cloud https://<your cloud> --code <one-time code from Team admin>
//   After that: node network-connector.mjs            (reads network-connector.json beside it)
// Needs Node 22 or newer and nothing else. Run it as a service to keep it up (systemd, or a Windows service wrapper).
// Security: it connects only to a site in its own `allow` list, which the team's IT can narrow at any time; the Cloud
// can ask for anything, so its word is never taken.
import { lookup } from "node:dns/promises";
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createLinkMux, LINK_ASLEEP, MAX_STREAMS, STREAM_WINDOW } from "../electron/device-link-protocol.mjs";
import { formatNetworkSite, networkHost, parseNetworkSite, siteMatches } from "../shared/network-sites.ts";

const VERSION = "1";
const LINK_REMOVED = 4003;
/** This program's own code for a link whose Cloud left too much unread (see MAX_UNSENT). */
const LINK_UNREAD = 1008;
const CONNECT_MS = 10_000, PING_MS = 20_000, SILENT_MS = 60_000, ASLEEP_MS = 150_000, BACKOFF_MAX_MS = 60_000;
/** Links this program ended itself whose connection is not closed yet: past this many it stops instead of dialling. */
export const MAX_LINGERING = 3;
/** What may wait to go to a Cloud that isn't reading it, past which the program stops rather than hold more: bytes, plus
 * MESSAGE_COST for each message (a short answer costs the runtime far more than its bytes). Honest traffic stays below
 * it: each stream's bytes wait for the Cloud's room, so at most a window per stream is unsent. */
export const MAX_UNSENT = MAX_STREAMS * STREAM_WINDOW + 8 * 1024 * 1024;
export const MESSAGE_COST = 512;

/** Counts what waits unsent on one link: `fits(buffered, size)` is whether a message of `size` bytes may be sent now,
 * given the WebSocket's `bufferedAmount`, and counts it if so. */
export function unsentMeter(limit = MAX_UNSENT) {
  let sent = 0, head = 0;
  const ends = [];
  return (buffered, size) => {
    const flushed = sent - buffered;
    while (head < ends.length && ends[head] <= flushed) head++;
    if (head > 1024 && head * 2 > ends.length) { ends.splice(0, head); head = 0; }
    if (buffered + size + (ends.length - head + 1) * MESSAGE_COST > limit) return false;
    sent += size;
    ends.push(sent);
    return true;
  };
}

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);
/** Text the Cloud sent (a host, a name, an error), safe to print: control and non-ASCII characters escaped, and never
 * longer than `max` (a name's length unless said) once escaped. */
export const shown = (text, max = 253) => String(text).slice(0, max).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).slice(0, max);
const stop = (line) => { console.error(line); process.exit(1); };

/** Where `target` may be connected under the config's `allow` list: the host as matched for a listed name or address (an
 * address only ever in its plain dotted-quad form), the checked address for a name inside a listed range, or null. A host
 * written like a number in any other form is refused before anything is looked up: resolvers read those differently. */
export async function allowed(allow, target, resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address)) {
  const wanted = networkHost(target.host);
  if (!wanted) return null;
  const sites = allow.map(parseNetworkSite).filter(Boolean);
  if (sites.some((site) => siteMatches(site, { host: wanted.host, port: target.port }))) return wanted.host;
  const ranges = sites.filter((site) => site.host.includes("/") && site.port === target.port);
  if (!ranges.length || wanted.address) return null;
  const addresses = await resolve(wanted.host).catch(() => []);
  return addresses.length > 0 && addresses.every((address) => ranges.some((site) => siteMatches(site, { host: address, port: target.port }))) ? addresses[0] : null;
}

/** Connects one stream the Cloud opened, if the config allows it. */
export async function acceptTarget(allow, target, connectTo = connect, resolve = undefined) {
  const host = typeof target.host === "string" ? target.host : "", port = Number(target.port);
  if (target.chrome || !host || !Number.isInteger(port) || port < 1 || port > 65_535) return { refused: "unsupported" };
  const to = await allowed(allow, { host, port }, resolve);
  if (!to) { log(`refused ${shown(host)}:${port}: not in this connector's allow list`); return { refused: "not-allowed" }; }
  return new Promise((done) => {
    const socket = connectTo({ host: to, port, allowHalfOpen: true });
    const timer = setTimeout(() => { socket.destroy(); done({ failed: "timeout" }); }, CONNECT_MS);
    socket.once("connect", () => { clearTimeout(timer); log(`open ${shown(host)}:${port}`); done({ socket }); });
    socket.once("error", (error) => { clearTimeout(timer); log(`failed ${shown(host)}:${port}: ${error.code ?? error.message}`); done({ failed: error.code === "ECONNREFUSED" ? "refused" : "unreachable" }); });
  });
}

async function enrol(cloud, code) {
  // Never followed elsewhere: a redirect would carry the code to wherever it points.
  const response = await fetch(`${cloud}/api/network-connectors/enrol`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }), redirect: "manual" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) stop(body.error !== undefined ? shown(body.error, 500) : `The Cloud answered ${response.status}.`);
  return body;
}

/** Writes the config with its secret: to a new file only its owner can read, which then takes the old one's place, so
 * the secret is never in a file with wider permissions, even for a moment. */
export function saveConfig(file, config) {
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
  try {
    rmSync(temp, { force: true });
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    stop(`Could not save ${file}: ${error.code ?? error.message}`);
  }
}

let lingering = 0;
/** Links this program ended itself (silence, unread answers) whose connection has not closed yet. */
export const lingeringLinks = () => lingering;

/** One link to the Cloud until it ends; resolves with its close code. */
export function link(config, { silentMs = SILENT_MS, pingMs = PING_MS } = {}) {
  return new Promise((done) => {
    const url = `${config.cloud.replace(/^http/, "ws")}/api/network-connectors/${config.id}/link`;
    const ws = new WebSocket(url, { headers: { "x-omb-connector-secret": config.secret } });
    ws.binaryType = "arraybuffer";
    let heard = Date.now(), opened = false, over = false, closed = false, counted = false;
    const fits = unsentMeter();
    const end = (code) => {
      if (over) return;
      over = true;
      // Ended here before its connection closed: the runtime's WebSocket has no way to drop one whose close the Cloud
      // never reads, so it is counted until it does close, and main() stops rather than keep piling them up.
      if (!closed) { counted = true; lingering += 1; }
      clearInterval(timer);
      mux.close();
      done({ code, opened });
    };
    const send = (frame) => {
      if (over || ws.readyState !== WebSocket.OPEN) return;
      // A Cloud that keeps asking and never reads the answers: the link ends instead of holding them all here.
      if (!fits(ws.bufferedAmount, typeof frame === "string" ? Buffer.byteLength(frame) : frame.length)) { ws.close(); end(LINK_UNREAD); return; }
      ws.send(frame);
    };
    const mux = createLinkMux({ send, accept: (target) => acceptTarget(config.allow, target) });
    const timer = setInterval(() => {
      if (Date.now() - heard > silentMs) { ws.close(); end(1006); return; }
      send(JSON.stringify({ t: "ping" }));
    }, pingMs);
    ws.onopen = () => {
      opened = true;
      log(`connected to ${config.cloud} as "${shown(config.name)}"`);
      send(JSON.stringify({ t: "about", reaches: config.allow, version: VERSION }));
    };
    ws.onmessage = (event) => {
      if (over) return;
      heard = Date.now();
      if (typeof event.data === "string") { if (!/^\{"t":"(?:hello|pong)"/.test(event.data)) mux.receive(event.data); return; }
      mux.receive(Buffer.from(event.data));
    };
    ws.onerror = () => {};
    ws.onclose = (event) => {
      closed = true;
      if (counted) { counted = false; lingering -= 1; }
      end(event.code);
    };
  });
}

/** After a link that never opened: whether the Cloud says this connector's secret is no longer good. */
async function refused(config) {
  const answer = await fetch(`${config.cloud}/api/network-connectors/${config.id}/link`, { headers: { "x-omb-connector-secret": config.secret }, redirect: "manual" }).catch(() => null);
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
    saveConfig(file, config);
    log(`enrolled as "${shown(config.name)}"; saved ${file}. Edit its "allow" list to narrow what this connector reaches.`);
  }
  if (!config?.id || !config.secret) stop("Not enrolled yet: run with --cloud and --code from Team admin.");
  config.allow = (config.allow ?? []).map((raw) => parseNetworkSite(String(raw))).filter(Boolean).map(formatNetworkSite);
  if (!config.allow.length) stop(`"allow" in ${file} lists no site this connector may reach.`);
  log(`reaches: ${config.allow.join(", ")}`);
  for (let wait = 2_000; ;) {
    const ended = await link(config);
    if (ended.code === LINK_REMOVED) stop("An admin removed this connector. Ask for a new code to connect again.");
    // The runtime's WebSocket cannot drop a connection whose close the Cloud never reads, so dialling again would keep
    // each one (and what waits in it) open here: the program stops instead, and its service manager starts it afresh.
    if (ended.code === LINK_UNREAD) stop("The Cloud kept asking without reading this connector's answers, so it stopped rather than hold them. Start it again to reconnect.");
    if (!ended.opened && await refused(config)) stop("The Cloud refused this connector: it was removed, or its secret changed. Ask an admin for a new code.");
    if (lingeringLinks() > MAX_LINGERING) stop("Earlier links to the Cloud never finished closing, so it stopped rather than keep them all open. Start it again to reconnect.");
    if (ended.code === LINK_ASLEEP) { log("the Cloud is asleep; trying again in a few minutes"); await new Promise((resolve) => setTimeout(resolve, ASLEEP_MS)); wait = 2_000; continue; }
    if (ended.opened) wait = 2_000;
    log(`link ended (${ended.code}); trying again in ${Math.round(wait / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, BACKOFF_MAX_MS);
  }
}

const runDirectly = () => { try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? ""); } catch { return false; } };
if (runDirectly()) void main();
