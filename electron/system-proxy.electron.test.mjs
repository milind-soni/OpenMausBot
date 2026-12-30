// Which requests Chromium sends through the system proxy is Chromium's own decision, so this asks a real Electron.
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createRequire } from "node:module";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, expect, it, onTestFinished } from "vitest";
import { makeTestTls } from "../server/testing/test-tls.ts";

const electron = createRequire(import.meta.url)("electron");
const fixture = fileURLToPath(new URL("./fixtures/system-proxy.cjs", import.meta.url));
const refusedFixture = fileURLToPath(new URL("./fixtures/system-proxy-refused.cjs", import.meta.url));
const xvfb = process.platform === "linux" && !process.env.DISPLAY ? spawnSync("which", ["xvfb-run"], { encoding: "utf8" }).stdout.trim() : "";
// Only on Linux does Chromium take the system proxy from the environment, where a test can set it.
const canRun = process.platform === "linux" && Boolean(process.env.DISPLAY || xvfb);

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.closeAllConnections?.(); server.close(); });
  return server.address().port;
}

const serve = async (handler) => `http://127.0.0.1:${await listen(createServer(handler))}`;

async function runElectron(script, args, env) {
  const [command, before] = xvfb ? [xvfb, ["-a", electron]] : [electron, []];
  const { PATH, HOME, DISPLAY, XAUTHORITY } = process.env;
  const { stdout } = await promisify(execFile)(command, [...before, "--no-sandbox", script, ...args], { env: { PATH, HOME, DISPLAY, XAUTHORITY, ...env }, timeout: 60_000 });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

it.runIf(canRun)("sign-in requests use the system proxy, this computer's own do not, and nothing is kept between them", async () => {
  const proxied = [];
  const proxy = await serve((request, response) => {
    proxied.push(request.url);
    response.writeHead(200, { "set-cookie": "session=1; Path=/", "cache-control": "max-age=60" }).end(request.headers.cookie ?? "no cookie");
  });
  const loopback = await serve((request, response) => {
    if (request.url === "/redirect") return response.writeHead(302, { location: "/plain" }).end();
    if (request.url === "/stalled") return response.writeHead(200, { "content-type": "application/json" }).write("{");
    return response.end("direct");
  });

  expect(await runElectron(fixture, [loopback], { http_proxy: proxy, https_proxy: proxy })).toEqual({
    remote: "no cookie", again: "no cookie", cookiesKept: 0,
    loopback: "direct", redirect: "refused", stalledBody: "gave up",
  });
  expect(proxied.filter((url) => url.includes("127.0.0.1"))).toEqual([]);
  expect(proxied.filter((url) => url.includes("cloud.example.test"))).toHaveLength(2);
}, 90_000);

const proxyThat = async (act, scheme = "http") => `${scheme}://127.0.0.1:${await listen(createTcpServer((socket) => { socket.on("error", () => {}); socket.once("data", () => act(socket)); }))}`;
const answers = (status, header = "") => (socket) => socket.end(`HTTP/1.1 ${status} X\r\n${header}Content-Length: 0\r\n\r\n`);
const OPEN = "HTTP/1.1 200 OK\r\n\r\n";

const scratch = mkdtempSync(join(tmpdir(), "omb-system-proxy-"));
const tls = canRun ? makeTestTls(scratch) : undefined;
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

it.runIf(canRun && tls)("a request goes directly only when the proxy itself refused, and reaches the service once", async () => {
  const received = [];
  let proxyRefuses = false;
  const service = await listen(createTlsServer(tls, async (request, response) => {
    const url = new URL(request.url, "https://service.test");
    let body = "";
    for await (const chunk of request) body += chunk;
    if (url.pathname !== "/kept") received.push({ name: decodeURIComponent(url.search.slice(1)), body, cookie: request.headers.cookie, authorization: request.headers.authorization });
    if (url.pathname === "/silent") return;
    if (url.pathname === "/closes" && received.at(-1).name !== received.at(-2)?.name) { proxyRefuses = true; request.socket.destroy(); return; }
    const status = Number(/^\/status-(\d+)$/.exec(url.pathname)?.[1] ?? 200);
    response.writeHead(status, status === 302 ? { location: "/send-code" } : {}).end("{}");
  }));
  const tunnel = (socket) => { const up = connect(service, "127.0.0.1", () => { socket.write(OPEN); up.pipe(socket).pipe(up); }); up.on("error", () => socket.destroy()); socket.on("close", () => up.destroy()); };
  const basic = answers(407, 'Proxy-Authenticate: Basic realm="office"\r\n');
  const open = await proxyThat(tunnel);
  const refused = {
    "asks for a password": [await proxyThat(basic), "ERR_TUNNEL_CONNECTION_FAILED"],
    "forbids the address": [await proxyThat(answers(403)), "ERR_TUNNEL_CONNECTION_FAILED"],
    "asks for a Windows sign-in": [await proxyThat(answers(407, "Proxy-Authenticate: Negotiate\r\n")), "ERR_PROXY_AUTH_UNSUPPORTED"],
    "is not there": ["http://127.0.0.1:1", "ERR_PROXY_CONNECTION_FAILED"],
    "SOCKS that wants a password": [await proxyThat((socket) => socket.end(Buffer.from([5, 0xff])), "socks5"), "ERR_SOCKS_CONNECTION_FAILED"],
  };
  // Node trusts the service's certificate here and Chromium does not, so a request sent around the proxy would succeed.
  const unsafe = {
    "untrusted certificate": [open, "net::ERR_CERT_AUTHORITY_INVALID"],
    "plain HTTP inside the tunnel": [await proxyThat((socket) => { socket.write(OPEN); socket.once("data", () => answers(302, "Location: http://service.test/\r\n")(socket)); }), "net::ERR_SSL_PROTOCOL_ERROR"],
  };
  const statuses = [401, 403, 429, 500, 503];
  const trusted = `https://127.0.0.1:${service}`;
  const cases = [
    ...Object.entries(refused).map(([name, [proxyRules]]) => ({ name, proxyRules, service: trusted })),
    ...Object.entries(unsafe).map(([name, [proxyRules]]) => ({ name, proxyRules, service: `https://localhost:${service}` })),
    ...[...statuses, 302, 407].map((status) => ({ name: `service says ${status}`, proxyRules: open, service: trusted, path: `/status-${status}` })),
    { name: "service is silent", proxyRules: open, service: trusted, path: "/silent" },
    { name: "refused after the service got it", proxyRules: await proxyThat((socket) => (proxyRefuses ? basic : tunnel)(socket)), service: trusted, path: "/closes", kept: true },
  ];

  const results = await runElectron(refusedFixture, [JSON.stringify(cases)], { NODE_EXTRA_CA_CERTS: tls.certPath });
  const times = (name) => received.filter((request) => request.name === name).length;

  for (const [name, [, error]] of Object.entries(refused)) {
    expect({ name, ...results[name], times: times(name) }).toEqual({ name, outcome: 200, times: 1, warned: [`[network] the system proxy refused a request (${error}); without the proxy: answered`] });
  }
  for (const [name, [, error]] of Object.entries(unsafe)) expect({ name, ...results[name], times: times(name) }).toEqual({ name, outcome: error, warned: [], times: 0 });
  for (const status of statuses) expect({ status, ...results[`service says ${status}`], times: times(`service says ${status}`) }).toEqual({ status, outcome: status, warned: [], times: 1 });
  expect({ ...results["service says 302"], times: times("service says 302") }).toEqual({ outcome: expect.any(String), warned: [], times: 1 });
  expect({ ...results["service says 407"], times: times("service says 407") }).toEqual({ outcome: "net::ERR_UNEXPECTED_PROXY_AUTH", warned: [], times: 1 });
  expect({ ...results["service is silent"], times: times("service is silent") }).toEqual({ outcome: "TimeoutError", warned: [], times: 1 });
  expect(results["refused after the service got it"]).toEqual({
    outcome: "net::ERR_TUNNEL_CONNECTION_FAILED", next: 200,
    warned: ["not tried", "answered"].map((outcome) => `[network] the system proxy refused a request (ERR_TUNNEL_CONNECTION_FAILED); without the proxy: ${outcome}`),
  });
  expect(times("refused after the service got it")).toBe(2);
  for (const request of received) expect(request).toEqual({ name: request.name, body: '{"email":"person@example.test"}', cookie: undefined, authorization: "Bearer token-secret" });
}, 90_000);
