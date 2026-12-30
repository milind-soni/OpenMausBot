// Which requests Chromium sends through the system proxy is Chromium's own decision, so this asks a real Electron.
import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";

const electron = createRequire(import.meta.url)("electron");
const fixture = fileURLToPath(new URL("./fixtures/system-proxy.cjs", import.meta.url));
const xvfb = process.platform === "linux" && !process.env.DISPLAY ? spawnSync("which", ["xvfb-run"], { encoding: "utf8" }).stdout.trim() : "";
// Only on Linux does Chromium take the system proxy from the environment, where a test can set it.
const canRun = process.platform === "linux" && Boolean(process.env.DISPLAY || xvfb);

async function serve(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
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
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, DISPLAY: process.env.DISPLAY, http_proxy: proxy, https_proxy: proxy };
  const [command, args] = xvfb ? [xvfb, ["-a", electron]] : [electron, []];

  const { stdout } = await promisify(execFile)(command, [...args, "--no-sandbox", fixture, loopback], { env, timeout: 60_000 });

  expect(JSON.parse(stdout.trim().split("\n").at(-1))).toEqual({
    remote: "no cookie", again: "no cookie", cookiesKept: 0,
    loopback: "direct", redirect: "refused", stalledBody: "gave up",
  });
  expect(proxied.filter((url) => url.includes("127.0.0.1"))).toEqual([]);
  expect(proxied.filter((url) => url.includes("cloud.example.test"))).toHaveLength(2);
}, 90_000);
